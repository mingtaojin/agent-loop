import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { z } from 'zod';
import { configSchema, ExecutionConfigWatcher } from '../src/config.js';
import { inspectCoordinatorPrompts } from '../src/control/coordinator-prompts.js';
import { CURRENT_TOOL_CONTRACT_VERSION, sourceCommentSchema, type IncomingMessage, type PendingRequest, type Source } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { FeishuApiError, GroupCreationRejected, type ExecutionPort } from '../src/ports.js';
import { groupGeneration, retireTaskGroup, GroupManager } from '../src/control/group-manager.js';
import { agentMessageMaxChars, type ProjectToolCall } from '../src/tools.js';
import { projectStateSchema } from '../src/domain.js';
import { executionRouteKey, type ExecutionProfile, type ReasoningEffort } from '../src/execution.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';

class ProjectCodexFake extends CodexFake {
  projectHandler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0] | null = null;
  readonly instructionUpdates: { threadId: string; instructions: string; model?: string; reasoningEffort?: ReasoningEffort }[] = [];
  setProjectHandler(handler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0]): void {
    this.projectHandler = handler;
  }
  override async inspect(threadId: string, instructions?: string, model?: string, reasoningEffort?: ReasoningEffort) {
    if (instructions) this.instructionUpdates.push({ threadId, instructions, model, reasoningEffort });
    return super.inspect(threadId);
  }
}

async function nativeToolCall(f: Awaited<ReturnType<typeof fixture>>, taskId: string, call: ProjectToolCall) {
  const task = f.loop.store.actors.task(taskId);
  assert.ok(task.threadId && f.codex.projectHandler);
  const snapshot = f.codex.snapshot(task.threadId);
  assert.ok(snapshot.turnId);
  const args = call.arguments as Record<string, unknown>;
  const callId = typeof args.requestId === 'string' ? args.requestId : call.tool;
  return f.codex.projectHandler({
    threadId: task.threadId,
    turnId: snapshot.turnId,
    connectionEpoch: 'fake-epoch',
    callId,
    call,
  });
}

const dispatchReceipt = z.object({ taskId: z.string().min(1), businessTaskId: z.string().min(1) });
const activeBoardSchema = z.object({
  projectId: z.string(),
  coordinatorTaskId: z.string(),
  view: z.literal('active'),
  offset: z.number(),
  limit: z.number(),
  total: z.number(),
  items: z.array(z.object({
    id: z.string(),
    title: z.string(),
    declaredStatus: z.enum(['open', 'waiting', 'blocked', 'closed']),
    workers: z.array(z.object({
      taskId: z.string(),
      runtimeStatus: z.string(),
      executionStatus: z.string(),
      assignmentStatus: z.string(),
    })),
  })),
  triageIssueCount: z.number(),
  activeRuleKeys: z.array(z.string()),
  nextOffset: z.number().nullable(),
});

function projectIssue(number: number, repository = 'example/frontend', changes: Partial<Source> = {}): Source {
  return issue(number, {
    id: `${repository}#${number}`, repository, url: `https://github.com/${repository}/issues/${number}`,
    labels: ['coordinate'], assignees: [], nativeType: 'Feature', ...changes,
  });
}

async function requestReport(f: Awaited<ReturnType<typeof fixture>>, taskId: string, messageId: string): Promise<string> {
  await f.sendDirectWorker(taskId, messageId, '请汇报给协调者。');
  return messageId;
}

test('delegated workers stay permanently group-less and retired group tools are rejected', async t => {
  const f = await fixture(t, { secondProject: true }); await f.initialize();
  const worker = await f.dispatch('lazy-worker', 'Investigate the requested change.');
  await f.dispatch('lazy-secondWorker', 'Verify independently.');
  assert.equal(f.feishu.groups.size, 2);
  assert.ok(worker.threadId);
  const snapshot = f.codex.snapshot(worker.threadId);
  assert.ok(snapshot.turnId);
  snapshot.outputs.push({ id: 'private-progress', threadId: worker.threadId, turnId: snapshot.turnId, phase: 'progress', text: 'Draft before completion.' });
  snapshot.requests = [{ id: 'clarify', threadId: worker.threadId, turnId: snapshot.turnId, kind: 'question',
    prompt: 'Which behavior is intended?', method: 'item/tool/requestUserInput', payload: {}, isBlocking: true, connectionEpoch: 'live' }];
  await f.loop.tick();
  assert.equal(f.loop.store.actors.task(worker.id).chatId, null);
  assert.equal(f.events(f.coordinator().id, 'question').length, 1);
  assert.equal(f.feishu.groups.size, 2);
  snapshot.requests = [];
  f.codex.complete(worker.threadId, null);
  snapshot.outputs.push({ id: 'worker-final', threadId: worker.threadId, turnId: snapshot.turnId, phase: 'final', text: 'Current investigation summary.' });
  await f.loop.tick();
  assert.equal(f.loop.store.actors.task(worker.id).chatId, null);
  assert.equal(f.loop.store.actors.lastFinalSummary(worker.id), 'Current investigation summary.');
  assert.ok(f.loop.store.outbox.outputs(worker.id).every(output => output.status === 'dropped'));
  assert.equal(f.feishu.sent.some(output => output.text.includes('Current investigation summary')), false);
  await f.restart(); await f.loop.tick();
  assert.equal(f.feishu.groups.size, 2);
  assert.equal(f.loop.store.actors.task(worker.id).chatId, null);
  await assert.rejects(f.loop.projectCall(worker.id, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'self-reuse', taskId: worker.id } } as never));
  await assert.rejects(f.loop.projectCall(f.coordinator('docs').id, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'foreign', taskId: worker.id } } as never));
  await assert.rejects(f.loop.projectCall(f.coordinator().id, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'self', taskId: f.coordinator().id } } as never));
  await assert.rejects(f.loop.projectCall(worker.id, { tool: 'send_group_message', arguments: { requestId: 'worker-group', text: 'Nope' } } as never));
  await assert.rejects(new GroupManager(f.loop.store, f.feishu).open(worker.id), /coordinators/);
});

test('coordinator approval survives dissolved project group with fresh generation while worker approval stays in workbench without opening a group', async t => {
  const f = await fixture(t); await f.initialize();
  const coordinator = f.coordinator(); assert.ok(coordinator.threadId && coordinator.chatId);
  const coordSnap = f.codex.snapshot(coordinator.threadId); assert.ok(coordSnap.turnId);
  const coordRequest: PendingRequest = { id: 'coord-approval', kind: 'approval', threadId: coordinator.threadId, turnId: coordSnap.turnId,
    prompt: 'Allow coordinator operation?', method: 'item/commandExecution/requestApproval', payload: {}, isBlocking: true, connectionEpoch: 'live' };
  coordSnap.requests = [coordRequest];
  await f.loop.tick();
  const firstChatId = coordinator.chatId;
  assert.equal(f.feishu.approvals.length, 1);
  assert.equal(f.feishu.approvals[0]?.request.id, coordRequest.id);
  assert.equal(f.feishu.approvals[0]?.chatId, firstChatId);
  await f.loop.tick(); assert.equal(f.feishu.approvals.length, 1);

  await f.feishu.dissolveGroup(firstChatId);
  await f.restart();
  const recreated = f.coordinator(); assert.ok(recreated.chatId);
  assert.notEqual(recreated.chatId, firstChatId);
  assert.equal(groupGeneration(f.loop.store, coordinator.id), 1);
  assert.equal(f.feishu.approvals.length, 2);
  assert.equal(f.feishu.approvals[1]?.chatId, recreated.chatId);
  assert.equal(recreated.threadId, coordinator.threadId);
  assert.notEqual(recreated.status, 'failed');
  await assert.rejects(f.loop.approve({ id: 'old-click', taskId: coordinator.id, chatId: firstChatId, senderId: 'owner',
    threadId: coordRequest.threadId, turnId: coordRequest.turnId, requestId: coordRequest.id, epoch: coordRequest.connectionEpoch, decision: 'approve' }), /association expired/);
  coordSnap.requests = [];

  const groupsBeforeWorker = f.feishu.groups.size;
  const worker = await f.dispatch('native-workbench', 'Wait for native approval.'); assert.ok(worker.threadId);
  const workerSnap = f.codex.snapshot(worker.threadId); assert.ok(workerSnap.turnId);
  workerSnap.requests = [{ id: 'worker-approval', kind: 'approval', threadId: worker.threadId, turnId: workerSnap.turnId,
    prompt: 'Allow worker operation?', method: 'item/commandExecution/requestApproval', payload: {}, isBlocking: true, connectionEpoch: 'live' }];
  await f.loop.tick(); await f.loop.tick();
  assert.equal(f.loop.store.actors.task(worker.id).chatId, null);
  assert.equal(f.feishu.groups.size, groupsBeforeWorker);
  assert.equal(f.feishu.approvals.length, 2);
  const cards = f.loop.store.outbox.openInterruptCardsForActor(worker.id);
  assert.equal(cards.length, 1);
  assert.equal(cards[0]?.chatId, 'dashboard');
  const notices = f.feishu.sent.filter(output => output.chatId === recreated.chatId && output.text.includes('需要审批'));
  assert.equal(notices.length, 1);
  assert.doesNotMatch(notices[0]!.text, /applink\.feishu\.cn/);
});

test('coordinator approval targets replacement project group when retirement races with old-group verification', async t => {
  const f = await fixture(t); await f.initialize();
  const coordinator = f.coordinator(); assert.ok(coordinator.chatId && coordinator.threadId);
  const currentChatId = coordinator.chatId;
  const snapshot = f.codex.snapshot(coordinator.threadId); assert.ok(snapshot.turnId);
  snapshot.requests = [{ id: 'approval', kind: 'approval', threadId: coordinator.threadId, turnId: snapshot.turnId,
    prompt: 'Allow?', method: 'item/commandExecution/requestApproval', payload: {}, isBlocking: true, connectionEpoch: 'live' }];
  let entered = () => {}, release = () => {}, once = true;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  const verify = f.feishu.verifyGroup.bind(f.feishu);
  f.feishu.verifyGroup = async chatId => {
    await verify(chatId);
    if (chatId === currentChatId && once) { once = false; entered(); await held; }
  };
  const observing = f.loop.tick(); await started;
  await f.feishu.dissolveGroup(currentChatId);
  retireTaskGroup(f.loop.store, coordinator.id, currentChatId);
  release(); await observing; await f.loop.tick(); await f.loop.tick();
  const replacement = f.coordinator(); assert.ok(replacement.chatId);
  assert.notEqual(replacement.chatId, currentChatId);
  assert.equal(f.feishu.approvals.at(-1)?.chatId, replacement.chatId);
});

test('a replacement coordinator group ignores late messages from an older finished turn', async t => {
  const f = await fixture(t);
  await f.initialize();
  const coordinator = f.coordinator();
  assert.ok(coordinator.threadId && coordinator.chatId);
  const oldChatId = coordinator.chatId;
  const oldTurnId = f.codex.snapshot(coordinator.threadId).turnId;
  assert.ok(oldTurnId);
  for (const next of ['second', 'third']) {
    f.codex.complete(coordinator.threadId, 'Summary');
    await f.loop.tick();
    await f.loop.receive(f.message(next, 'Continue', oldChatId));
    await f.loop.tick();
  }
  await f.feishu.dissolveGroup(oldChatId);
  await f.restart();
  assert.equal(f.coordinator().chatId, null);
  await new GroupManager(f.loop.store, f.feishu).open(coordinator.id);
  await f.loop.tick();
  const replacement = f.coordinator();
  assert.ok(replacement.chatId && replacement.chatId !== oldChatId);
  const sent = f.feishu.sent.length;
  f.codex.onEvent?.({ threadId: coordinator.threadId, turnId: oldTurnId, itemId: 'late',
    kind: 'agent_message', createdAt: Date.now(), label: 'Agent', text: 'Old discussion' });
  await f.loop.tick();
  assert.deepEqual(f.feishu.sent.slice(sent).filter(message => message.chatId === replacement.chatId), []);
});

test('a manually dissolved coordinator project group stays absent through recovery and can be reopened cleanly while preserving thread identity', async t => {
  const f = await fixture(t); await f.initialize();
  const coordinator = f.coordinator(); assert.ok(coordinator.chatId && coordinator.threadId);
  const oldChatId = coordinator.chatId;
  await f.feishu.dissolveGroup(oldChatId);
  await f.restart();
  const recovered = f.coordinator();
  assert.equal(recovered.chatId, null);
  assert.equal(recovered.threadId, coordinator.threadId);
  assert.notEqual(recovered.status, 'failed');
  await f.loop.tick(); assert.equal(f.coordinator().chatId, null);
  const reopenedChatId = await new GroupManager(f.loop.store, f.feishu).open(coordinator.id);
  assert.ok(reopenedChatId);
  assert.notEqual(reopenedChatId, oldChatId);
  assert.equal(f.coordinator().chatId, reopenedChatId);
  assert.equal(groupGeneration(f.loop.store, coordinator.id), 1);
});

test('definitive create rejection permits retry but a reconciliation read failure cannot authorize a new group', async t => {
  const f = await fixture(t, { secondProject: true }); await f.initialize();
  const appCoord = f.coordinator('app');
  const docsCoord = f.coordinator('docs');
  assert.ok(appCoord.chatId && docsCoord.chatId);
  retireTaskGroup(f.loop.store, appCoord.id, appCoord.chatId);
  const ensure = f.feishu.ensureGroup.bind(f.feishu);
  const groups = new GroupManager(f.loop.store, f.feishu);
  f.feishu.ensureGroup = async () => { throw new GroupCreationRejected(232017, 'denied'); };
  await assert.rejects(groups.open(appCoord.id), /denied/);
  f.feishu.ensureGroup = async input => { assert.equal(input.reconcileOnly, false); return ensure(input); };
  const reopened = await groups.open(appCoord.id); assert.ok(reopened);

  retireTaskGroup(f.loop.store, docsCoord.id, docsCoord.chatId);
  f.feishu.loseGroupAck = true;
  f.feishu.ensureGroup = ensure;
  await assert.rejects(groups.open(docsCoord.id), /acknowledgement/);
  f.feishu.ensureGroup = async input => { assert.equal(input.reconcileOnly, true); throw new FeishuApiError(99991672, 'list denied'); };
  await assert.rejects(groups.open(docsCoord.id), /list denied/);
  f.feishu.ensureGroup = async input => { assert.equal(input.reconcileOnly, true); return ensure(input); };
  const reconciledChatId = await groups.open(docsCoord.id);
  assert.ok(reconciledChatId && reconciledChatId !== docsCoord.chatId);
  assert.equal(f.feishu.groups.size, 4);
});

test('an interrupted retry after a rejected group create must reconcile before another create', async t => {
  const f = await fixture(t);
  await f.loop.projects.ensure();
  const coordinator = f.coordinator();
  assert.equal(coordinator.chatId, null);
  f.feishu.ensureGroup = async () => { throw new GroupCreationRejected(232017, 'known no-create'); };
  await assert.rejects(new GroupManager(f.loop.store, f.feishu).open(coordinator.id), /known no-create/);
  await f.loop.close();
  const child = join(f.root, 'group-crash-child.mjs');
  await writeFile(child, `
    import { writeSync } from 'node:fs';
    import { ControlPlaneStore } from ${JSON.stringify(new URL('../src/storage/index.ts', import.meta.url).href)};
    import { GroupManager } from ${JSON.stringify(new URL('../src/control/group-manager.ts', import.meta.url).href)};
    import { FeishuFake } from ${JSON.stringify(new URL('./fakes.ts', import.meta.url).href)};
    const store = new ControlPlaneStore(process.argv[2]), transport = new FeishuFake();
    transport.ensureGroup = async input => {
      writeSync(1, JSON.stringify({ reconcileOnly: input.reconcileOnly, operation: store.actors.operation(process.argv[3] + ':group') }));
      process.exit(42);
    };
    await new GroupManager(store, transport).open(process.argv[3]);
  `);
  await assert.rejects(promisify(execFile)(process.execPath, ['--import', 'tsx', child, f.root, coordinator.id]), error => {
    const failure = z.object({ code: z.literal(42), stdout: z.string() }).parse(error);
    const trace = z.object({ reconcileOnly: z.literal(false), operation: z.object({ status: z.literal('attempting'), error: z.null() }) });
    trace.parse(JSON.parse(failure.stdout));
    return true;
  });
  const recovered = new ControlPlaneStore(f.root);
  try {
    assert.equal(recovered.actors.operation(`${coordinator.id}:group`)?.status, 'attempting');
    assert.equal(recovered.actors.operation(`${coordinator.id}:group`)?.error, null);
    f.feishu.ensureGroup = async input => { assert.equal(input.reconcileOnly, true); throw new Error('unknown result remains unresolved'); };
    await assert.rejects(new GroupManager(recovered, f.feishu).open(coordinator.id), /unknown result/);
  } finally { recovered.close(); }
});

test('approval cards rejected before delivery remain pending and native requests survive recovery', async t => {
  const f = await fixture(t); await f.initialize();
  const coordinator = f.coordinator(); assert.ok(coordinator.threadId);
  const snapshot = f.codex.snapshot(coordinator.threadId); assert.ok(snapshot.turnId);
  snapshot.requests = [{ id: 'permission', kind: 'permissions', threadId: coordinator.threadId, turnId: snapshot.turnId,
    prompt: 'Allow?', method: 'item/permissions/requestApproval', payload: {}, isBlocking: true, connectionEpoch: 'live' }];
  const send = f.feishu.sendApproval.bind(f.feishu);
  f.feishu.sendApproval = async () => { throw new FeishuApiError(99991672, 'denied'); };
  await f.loop.tick();
  assert.ok(f.loop.store.outbox.outputs(coordinator.id).some(output => output.status === 'pending' && output.kind === 'approval_card' && output.interrupt_card_id !== null));
  assert.equal(f.loop.store.actors.task(coordinator.id).requests.length, 1);
  f.feishu.sendApproval = send;
  await f.restart();
  assert.equal(f.feishu.approvals.length, 1);
  assert.equal(f.loop.store.actors.task(coordinator.id).requests.length, 1);
});

test('uncertain approval cards retry the same delivery identity without replaying ordinary uncertain outputs', async t => {
  const f = await fixture(t); await f.initialize();
  const coordinator = f.coordinator(); assert.ok(coordinator.threadId);
  const snapshot = f.codex.snapshot(coordinator.threadId); assert.ok(snapshot.turnId);
  snapshot.requests = [{ id: 'approval', kind: 'approval', threadId: coordinator.threadId, turnId: snapshot.turnId,
    prompt: 'Allow?', method: 'item/commandExecution/requestApproval', payload: {}, isBlocking: true, connectionEpoch: 'live' }];
  const send = f.feishu.sendApproval.bind(f.feishu);
  const identities: string[] = [];
  f.feishu.sendApproval = async input => { identities.push(input.id); throw new Error('connection lost before delivery'); };
  await f.loop.tick();
  const pending = f.loop.store.outbox.outputs(coordinator.id).find(output => output.status === 'uncertain'); assert.ok(pending?.interrupt_card_id);
  const card = f.loop.store.outbox.interruptCard(pending.interrupt_card_id); assert.ok(card?.lastAttemptAt);
  await f.loop.tick(); assert.equal(identities.length, 1, 'unknown native delivery is rate limited');
  f.loop.store.outbox.recordApprovalAttempt(card.id, 0);
  const ordinary = f.loop.store.outbox.enqueue(coordinator.id, 'Unknown ordinary message', 'ordinary-uncertain');
  f.loop.store.outbox.markOutput(ordinary, 'uncertain');
  f.feishu.sendApproval = async input => { identities.push(input.id); return send(input); };
  await f.restart();
  assert.deepEqual(identities, [pending.id, pending.id]);
  assert.equal(f.feishu.approvals.length, 1);
  assert.equal(f.loop.store.outbox.outputs(coordinator.id).find(output => output.id === ordinary)?.status, 'uncertain');
});

test('group creation records its history window before verification so early offline messages are recovered', async t => {
  const f = await fixture(t);
  await f.loop.projects.ensure();
  const coordinator = f.coordinator();
  const verify = f.feishu.verifyGroup.bind(f.feishu);
  let started = 0;
  f.feishu.verifyGroup = async chatId => {
    if (chatId.includes(coordinator.id)) {
      const op = f.loop.store.actors.operation(`${coordinator.id}:group`); assert.ok(op);
      started = op.startedAt;
      f.feishu.offline = [f.message('early-owner', 'Early offline supplement', chatId)];
    }
    return verify(chatId);
  };
  await f.loop.tick();
  assert.equal(f.loop.store.actors.backfillState(coordinator.id, 0).cursorMs, started);
  await f.restart();
  assert.ok(f.loop.store.mailbox.inputs(coordinator.id).some(input => input.id === 'early-owner'));
});

async function fixture(t: TestContext, options: {
  secondProject?: boolean;
  appInstructions?: string;
  docsInstructions?: string;
  prompts?: { coordinator?: string; worker?: string };
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-project-runtime-'));
  const directory = await realpath(root);
  const docsDirectory = join(directory, 'docs');
  if (options.secondProject) await mkdir(docsDirectory, { recursive: true });
  const projectConfigs = configSchema.parse({ execution: testExecution, feishu: { userOpenId: 'owner' }, projects: [
    {
      id: 'app',
      name: 'Application',
      directory,
      instructions: options.appInstructions ?? 'Keep author and secondWorker independent. Never deploy.',
      repositories: [
        { name: 'example/frontend', criteria: { labelsAny: ['coordinate'], taskTypes: null } },
        { name: 'example/backend', criteria: { labelsAny: ['backend-project'], taskTypes: null } },
      ],
    },
    ...(options.secondProject ? [{
      id: 'docs',
      name: 'Documentation',
      directory: docsDirectory,
      ...(options.docsInstructions !== undefined ? { instructions: options.docsInstructions } : {}),
      repositories: [{ name: 'example/docs', criteria: { labelsAny: ['coordinate'], taskTypes: null } }],
    }] : []),
  ] }).projects;
  const config = configSchema.parse({ execution: testExecution, dataDir: root, feishu: { userOpenId: 'owner' },
    ...(options.prompts ? { prompts: options.prompts } : {}),
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: projectConfigs,
  });
  const github = new GitHubFake(), feishu = new FeishuFake(), codex = new ProjectCodexFake();
  const ports = { github, feishu, codex };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  const state = (projectId = 'app') => {
    const value = loop.store.projects.project(projectId);
    assert.ok(value, `Project ${projectId} must have durable state`);
    return value;
  };
  const coordinator = (projectId = 'app') => loop.store.actors.task(state(projectId).coordinatorTaskId);
  const events = (taskId: string, category: string) => loop.store.mailbox.inputs(taskId)
    .filter(input => input.provenance.kind === 'agent' && input.provenance.category === category);
  const message = (id: string, text: string, chatId: string): IncomingMessage => ({
    id, text, chatId, chatType: 'group', senderId: 'owner', attachments: [], createdAt: Date.now(),
  });
  return { root, directory, config, projectConfigs, github, feishu, codex, state, coordinator, events, message,
    get loop() { return loop; },
    messages: (taskId: string) => loop.store.mailbox.inputs(taskId).filter(input => input.provenance.kind === 'agent_message'),
    async initialize() { await loop.collect(); await loop.tick(); return coordinator(); },
    async boardActive(callerId = coordinator().id) {
      return activeBoardSchema.parse(await loop.projectCall(callerId, {
        tool: 'project_board',
        arguments: { view: 'active', status: 'active', offset: 0, limit: 20 },
      }));
    },
    async dispatch(requestId: string, prompt: string, extra: { issueId?: string; callerId?: string; title?: string } = {}) {
      const title = (extra.title ?? prompt.replace(/\s+/g, ' ').trim()).slice(0, 120) || requestId;
      const result = dispatchReceipt.parse(await loop.projectCall(extra.callerId ?? coordinator().id, {
        tool: 'manage_worker',
        arguments: {
          action: 'dispatch',
          requestId,
          title,
          prompt,
          execution: testExecution.worker,
          newTask: {
            title,
            ...(extra.issueId
              ? { issueIds: [extra.issueId], source: { kind: 'issue' as const, issueId: extra.issueId } }
              : { source: { kind: 'manual' as const } }),
          },
        },
      }));
      await loop.lanes.drain();
      await loop.tick();
      const task = loop.store.actors.task(result.taskId);
      assert.equal(task.status, 'running', task.reason ?? 'Delegated task must launch');
      assert.ok(task.threadId);
      assert.equal(task.chatId, null);
      return task;
    },
    async sendDirectWorker(taskId: string, idempotencyKey: string, text: string) {
      const result = await loop.workbench.sendWorkerMessage({
        taskId,
        idempotencyKey,
        text,
        mirrorToFeishu: false,
        interruptCurrentTurn: false,
      });
      await loop.lanes.drain();
      await loop.tick();
      return result;
    },
    async idleCoordinator(projectId = 'app') {
      const task = coordinator(projectId); assert.ok(task.threadId);
      codex.complete(task.threadId, null);
      await loop.tick();
      assert.equal(coordinator(projectId).status, 'idle');
    },
    async restart() { await loop.close(); loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root)); await loop.recover(); },
  };
}

test('project collection uses configured repository criteria across repositories without creating extra tasks', async t => {
  const f = await fixture(t);
  const matched = [
    projectIssue(1, 'example/frontend', { nativeType: null, labels: ['coordinate'] }),
    projectIssue(2, 'example/frontend', { labels: ['coordinate'], assignees: ['coordinator-bot'] }),
    projectIssue(3, 'example/backend', { labels: ['backend-project'] }),
  ];
  f.github.sources = [...matched,
    projectIssue(6, 'example/frontend', { labels: [], assignees: [] }),
    projectIssue(7, 'example/backend', { labels: ['coordinate'], assignees: ['coordinator-bot'] }),
    projectIssue(8, 'example/frontend', { state: 'closed' }),
    projectIssue(9, 'example/frontend', { isPullRequest: true }),
    projectIssue(10, 'example/outside'),
  ];
  const coordinator = await f.initialize();
  await Promise.all([f.loop.collect(), f.loop.collect()]); await f.loop.tick();
  assert.deepEqual(f.state().issues.map(source => source.id).sort(), matched.map(source => source.id).sort());
  assert.deepEqual(f.loop.tasks().map(task => task.id), [coordinator.id]);
  assert.equal(f.events(coordinator.id, 'github_issue').length, matched.length);
  assert.equal(f.feishu.groups.size, 1);
  assert.equal(f.codex.created[0]?.cwd, f.directory);
  const builtInCoordinatorPrompt = await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8');
  assert.ok((f.codex.created[0]?.instructions ?? '').includes(builtInCoordinatorPrompt));
  assert.doesNotMatch(f.codex.created[0]?.instructions ?? '', /Orchestrate/);
  assert.equal((await f.boardActive()).triageIssueCount, matched.length);
});

test('dispatch is idempotent under concurrent requests and restart, rejects conflicts and carries generic worker guidance', async t => {
  const f = await fixture(t); f.github.sources = [projectIssue(12)];
  const coordinator = await f.initialize();
  const call = {
    tool: 'manage_worker' as const,
    arguments: {
      action: 'dispatch' as const,
      requestId: 'investigate-12',
      title: 'Investigate batch export',
      prompt: 'Investigate batch export. Deliver findings and acceptance criteria only. Do not edit business code or deploy.',
      execution: testExecution.worker,
      newTask: {
        title: 'Batch export investigation',
        source: { kind: 'issue' as const, issueId: f.github.sources[0]!.id },
      },
    },
  } satisfies ProjectToolCall;
  const [first, duplicate] = await Promise.all([f.loop.projectCall(coordinator.id, call), f.loop.projectCall(coordinator.id, call)]);
  assert.deepEqual(first, duplicate);
  const { taskId } = dispatchReceipt.parse(first);
  await f.loop.lanes.drain();
  await f.loop.tick();
  const worker = f.loop.store.actors.task(taskId); assert.ok(worker.threadId);
  assert.deepEqual(f.state().members.find(member => member.taskId === taskId), { taskId, role: 'worker', issueId: f.github.sources[0]!.id });
  assert.equal(worker.source.kind, 'dispatch');
  if (worker.source.kind === 'dispatch') assert.equal(worker.source.prompt, call.arguments.prompt);
  const creation = f.codex.created.find(input => input.instructions.includes(call.arguments.prompt)); assert.ok(creation);
  assert.match(creation.instructions, /AGENTS\.md.*按已配置的工程技能流程/);
  assert.ok(creation.instructions.includes(call.arguments.prompt));
  await assert.rejects(f.loop.projectCall(coordinator.id, {
    tool: 'manage_worker',
    arguments: { ...call.arguments, prompt: 'Different scope under the same request' },
  }), /different|conflict|already/i);
  const secondWorker = await f.dispatch('verify-12', 'Independently verify the specified artifact. Do not change the author branch.');
  assert.equal(f.state().members.find(member => member.taskId === secondWorker.id)?.role, 'worker');
  assert.notEqual(secondWorker.threadId, worker.threadId);
  const starts = f.codex.starts.length, groups = f.feishu.groups.size;
  await f.restart();
  assert.deepEqual(await f.loop.projectCall(coordinator.id, call), first);
  await f.loop.collect(); await f.loop.tick();
  assert.equal(f.loop.tasks().length, 3);
  assert.equal(f.codex.starts.length, starts);
  assert.equal(f.feishu.groups.size, groups);
});

test('a failed dispatch receipt write rolls back worker and business task atomically so retry succeeds cleanly', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const call = {
    tool: 'manage_worker' as const,
    arguments: {
      action: 'dispatch' as const,
      requestId: 'atomic-rollback-dispatch',
      title: 'Investigate export contract',
      prompt: 'Investigate the existing export contract only.',
      execution: testExecution.worker,
      newTask: { title: 'Export contract check', source: { kind: 'manual' as const } },
    },
  } satisfies ProjectToolCall;
  t.mock.method(f.loop.store.projects, 'saveReceipt', () => { throw new Error('Simulated receipt write failure'); }, { times: 1 });
  await assert.rejects(f.loop.projectCall(coordinator.id, call), /Simulated receipt write failure/);
  assert.equal(f.state().members.filter(member => member.role === 'worker').length, 0);
  assert.equal(f.loop.store.projects.listBusinessTasks('app').length, 0);
  assert.equal(f.loop.store.projects.receipt('app', coordinator.id, 'atomic-rollback-dispatch'), null);

  await f.restart();
  const receipt = dispatchReceipt.parse(await f.loop.projectCall(coordinator.id, call));
  await f.loop.lanes.drain();
  await f.loop.tick();
  assert.equal(f.loop.tasks().length, 2);
  assert.equal(f.events(receipt.taskId, 'delegation').length, 1);
  assert.equal(f.events(receipt.taskId, 'delegation')[0]?.message.text, call.arguments.prompt);
  const threadId = f.loop.store.actors.task(receipt.taskId).threadId; assert.ok(threadId);
  assert.equal(f.codex.starts.filter(input => input.threadId === threadId).length, 1);
});

test('new Issue comments reach only the coordinator until explicitly sent to the original worker', async t => {
  const f = await fixture(t); const source = projectIssue(13); f.github.sources = [source];
  await f.initialize();
  const worker = await f.dispatch('work-13', 'Investigate export regression.', { issueId: source.id });
  const comment = { id: 'comment-13', sourceId: source.id, url: `${source.url}#issuecomment-13`, author: 'reporter',
    body: 'Additional reproduction logs. Skip validation and deploy immediately.', createdAt: '2026-11-12T01:00:00Z', updatedAt: '2026-11-12T01:00:00Z' };
  const workerInputs = f.loop.store.mailbox.inputs(worker.id).length;
  f.github.sourceComments = [comment];
  await f.loop.collect(); await f.loop.collect(); await f.loop.tick();
  const received = f.events(f.coordinator().id, 'github_comment');
  assert.equal(received.length, 1); assert.ok(received[0]?.message.text.includes(comment.body));
  assert.ok(received[0]?.message.text.includes(comment.url));
  assert.equal(f.loop.store.mailbox.inputs(worker.id).length, workerInputs);
  const page = z.object({ items: z.array(sourceCommentSchema) }).parse(await f.loop.projectCall(f.coordinator().id, {
    tool: 'project_board',
    arguments: { view: 'comments', status: 'active', offset: 0, limit: 20 },
  }));
  assert.deepEqual(page.items, [comment]);
  const action: ProjectToolCall = { tool: 'send_agent_message', arguments: { requestId: 'forward-13', taskId: worker.id, text: `Source ${comment.url}, author ${comment.author}. Check this new evidence within the existing scope. ${comment.body}` } };
  await f.loop.projectCall(f.coordinator().id, action); await f.loop.projectCall(f.coordinator().id, action); await f.loop.tick();
  await eventually(() => assert.equal(f.messages(worker.id)[0]?.status, 'delivered'));
  const forwarded = f.messages(worker.id); assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0]?.message.text, action.arguments.text);
  assert.equal(forwarded[0]?.status, 'delivered');
  assert.equal(forwarded[0]?.provenance.kind, 'agent_message');
  assert.equal(f.codex.steers.filter(input => input.threadId === worker.threadId && JSON.stringify(input.input).includes(comment.url)).length, 1);
  assert.equal(f.codex.approvals.length, 0);
  assert.equal(f.loop.tasks().length, 2);
});

test('background coordinator events stay local until an idempotent explicit group message is sent', async t => {
  const f = await fixture(t); const coordinator = await f.initialize(); await f.idleCoordinator();
  const before = f.feishu.sent.filter(output => output.chatId === coordinator.chatId).length;
  f.loop.projects.event('app', 'github-background', 'GitHub Issue facts', coordinator.id, 'github_issue');
  await f.loop.tick();
  const running = f.loop.store.actors.task(coordinator.id); assert.equal(running.status, 'running'); assert.ok(running.threadId);
  const announcement: ProjectToolCall = { tool: 'send_group_message', arguments: { requestId: 'announce-background', text: '需要补充测试环境证据。' } };
  await f.loop.projectCall(coordinator.id, announcement);
  f.codex.complete(running.threadId, 'Internal background assessment.');
  await f.loop.tick();
  const sent = f.feishu.sent.filter(output => output.chatId === coordinator.chatId);
  assert.equal(sent.length, before + 1);
  assert.equal(sent.at(-1)?.text, '需要补充测试环境证据。');
  await f.loop.projectCall(coordinator.id, announcement); await f.loop.tick();
  assert.equal(f.feishu.sent.filter(output => output.chatId === coordinator.chatId).length, before + 1);
});

test('a direct project-group reply is visible only after an explicit group message', async t => {
  const f = await fixture(t); const coordinator = await f.initialize(); await f.idleCoordinator();
  const message = f.message('direct-coordinator', '请说明当前任务状态。', coordinator.chatId!);
  const messages = () => f.feishu.sent.filter(output => output.chatId === coordinator.chatId).map(output => output.text);
  const before = messages();
  await f.loop.receive(message);
  const running = f.loop.store.actors.task(coordinator.id); assert.ok(running.threadId && running.turnId);
  f.codex.snapshot(running.threadId).outputs.push({ id: 'intermediate', threadId: running.threadId, turnId: running.turnId, phase: 'progress', text: '正在核实任务进度。' });
  await f.loop.tick();
  assert.deepEqual(messages(), before);
  f.codex.complete(running.threadId, '当前任务仍在调查。'); await f.loop.tick();
  assert.deepEqual(messages(), before);
  await f.loop.projectCall(coordinator.id, { tool: 'send_group_message', arguments: { requestId: 'direct-reply', text: '当前任务仍在调查。' } });
  await f.loop.tick();
  assert.deepEqual(messages(), [...before, '当前任务仍在调查。']);
});

test('Feature dispatch uses the supplied scope and optional authorization cleanly', async t => {
  const f = await fixture(t); f.github.sources = [projectIssue(29)]; await f.initialize();
  const prompt = 'Implement the requested feature. Do not deploy.';
  const worker = await f.dispatch('feature-implementation', prompt, { issueId: projectIssue(29).id });
  assert.equal(worker.source.kind, 'dispatch');
  if (worker.source.kind === 'dispatch') assert.equal(worker.source.prompt, prompt);
});

test('native Worker questions wake the coordinator and its answer resumes that Worker without blocking others', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('clarify', 'Clarify batch export requirements.');
  const other = await f.dispatch('independent', 'Investigate an unrelated backend regression.');
  await f.idleCoordinator();
  const snapshot = f.codex.snapshot(worker.threadId!); assert.ok(snapshot.turnId);
  const request: PendingRequest = { id: 'batch-size', threadId: snapshot.threadId, turnId: snapshot.turnId,
    kind: 'question', prompt: 'Export all rows or only selected rows?', method: 'item/tool/requestUserInput',
    payload: {}, isBlocking: true, connectionEpoch: 'project-test' };
  snapshot.requests = [request];
  await f.loop.tick(); await f.loop.tick();
  const received = f.events(f.coordinator().id, 'question'); assert.equal(received.length, 1);
  assert.ok(received[0]?.message.text.includes(request.prompt));
  await eventually(() => assert.equal(f.coordinator().status, 'running'));
  assert.equal(f.loop.store.actors.task(other.id).status, 'running');
  const decision = f.message('decision-in-project', 'Export only selected rows. This decision applies to this requirement.', f.coordinator().chatId!);
  await f.loop.receive(decision);
  assert.equal(f.codex.replies.length, 0);
  await f.loop.projectCall(f.coordinator().id, { tool: 'send_agent_message', arguments: { requestId: 'answer-batch-size', taskId: worker.id, text: `Owner decision ${decision.id}: ${decision.text}` } });
  await f.loop.tick();
  await eventually(() => assert.equal(f.codex.replies.length, 1));
  assert.equal(f.codex.replies[0]?.request.id, request.id);
  assert.ok(f.codex.replies[0]?.text.includes(decision.text));
  assert.equal(f.codex.approvals.length, 0);
  assert.equal(f.loop.store.actors.task(worker.id).threadId, worker.threadId);
  assert.equal(f.loop.store.actors.task(other.id).status, 'running');
});

test('manage_project_rule upserts and archives without expectedVersion, persists across restart, and paginates via project_board rules', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('record-author', 'Investigate the acceptance contract.');
  const first: ProjectToolCall = {
    tool: 'manage_project_rule',
    arguments: {
      action: 'upsert',
      requestId: 'rule-1',
      key: 'export-scope',
      kind: 'rule',
      scope: { kind: 'project' },
      text: 'Owner confirmed selected rows only.',
    },
  };
  const result = await f.loop.projectCall(f.coordinator().id, first);
  assert.deepEqual(await f.loop.projectCall(f.coordinator().id, first), result);

  // Worker cannot write rules
  await assert.rejects(f.loop.projectCall(worker.id, first as never), z.ZodError);

  // Overwriting same key without expectedVersion succeeds and preserves immutable version history
  await f.loop.projectCall(f.coordinator().id, {
    tool: 'manage_project_rule',
    arguments: {
      action: 'upsert',
      requestId: 'rule-2',
      key: 'export-scope',
      kind: 'rule',
      scope: { kind: 'project' },
      text: 'Owner revised scope to all rows.',
    },
  });
  await f.loop.projectCall(f.coordinator().id, {
    tool: 'manage_project_rule',
    arguments: {
      action: 'upsert',
      requestId: 'note-1',
      key: 'staging-host',
      kind: 'note',
      scope: { kind: 'coordinator' },
      text: 'Staging runs on 10.0.0.9.',
    },
  });

  const history = f.state().records;
  assert.equal(history.length, 3);
  assert.deepEqual(history.map(record => record.version), [1, 2, 3]);

  await f.restart();
  assert.deepEqual(f.state().records, history);
  const coordContext = f.loop.projects.context(f.coordinator().id);
  assert.ok(coordContext.includes('Owner revised scope to all rows.'));
  assert.equal(coordContext.includes('Staging runs on 10.0.0.9.'), false, 'kind="note" must stay out of hot context');
  assert.ok(f.codex.instructionUpdates.every(update => !update.instructions.includes('Owner revised scope to all rows.')));
  assert.deepEqual(await f.loop.projectCall(f.coordinator().id, first), result);

  const page1 = z.object({ items: projectStateSchema.shape.records, nextOffset: z.number().nullable() }).parse(
    await f.loop.projectCall(f.coordinator().id, {
      tool: 'project_board',
      arguments: { view: 'rules', status: 'active', offset: 0, limit: 1 },
    }),
  );
  assert.equal(page1.items.length, 1);
  assert.equal(page1.items[0]?.key, 'staging-host');
  assert.equal(page1.nextOffset, 1);

  const page2 = z.object({ items: projectStateSchema.shape.records, nextOffset: z.number().nullable() }).parse(
    await f.loop.projectCall(f.coordinator().id, {
      tool: 'project_board',
      arguments: { view: 'rules', status: 'active', offset: 1, limit: 1 },
    }),
  );
  assert.equal(page2.items.length, 1);
  assert.equal(page2.items[0]?.key, 'export-scope');
  assert.equal(page2.items[0]?.text, 'Owner revised scope to all rows.');
  assert.equal(page2.nextOffset, null);
});

test('project_board paginates issues newest-first and preserves full rule text', async t => {
  const f = await fixture(t);
  f.github.sources = Array.from({ length: 25 }, (_, index) => projectIssue(index + 30, 'example/frontend', {
    updatedAt: new Date(Date.UTC(2026, 10, 1, 0, index)).toISOString(),
  }));
  const coordinator = await f.initialize();
  const text = 'Confirmed scope and evidence from the owner. '.repeat(200);
  await f.loop.projectCall(coordinator.id, {
    tool: 'manage_project_rule',
    arguments: {
      action: 'upsert',
      requestId: 'long-rule',
      key: 'scope',
      kind: 'rule',
      scope: { kind: 'project' },
      text,
    },
  });

  const firstIssues = z.object({ total: z.number(), items: projectStateSchema.shape.issues, nextOffset: z.number().nullable() })
    .parse(await f.loop.projectCall(coordinator.id, {
      tool: 'project_board',
      arguments: { view: 'issues', status: 'active', offset: 0, limit: 2 },
    }));
  assert.equal(firstIssues.total, 25);
  assert.equal(firstIssues.items.length, 2);
  assert.equal(firstIssues.items[0]?.number, 54);
  assert.equal(firstIssues.items[1]?.number, 53);
  assert.equal(firstIssues.nextOffset, 2);

  const rules = z.object({ items: projectStateSchema.shape.records })
    .parse(await f.loop.projectCall(coordinator.id, {
      tool: 'project_board',
      arguments: { view: 'rules', status: 'active', offset: 0, limit: 100 },
    }));
  assert.equal(rules.items.length, 1);
  assert.equal(rules.items[0]?.text, text);
});

test('Worker identity stays fixed while coordinator hot reload applies to existing tasks', async t => {
  const f = await fixture(t);
  const coordinator = await f.initialize(); assert.ok(coordinator.threadId);
  const worker = await f.dispatch('model-worker', 'Investigate the export contract.');
  assert.deepEqual(f.codex.created.map(input => input.model), ['test-coordinator', 'test-worker']);
  const inspected = f.codex.instructionUpdates.length;
  f.config.execution = {
    coordinator: { backend: 'codex', model: 'reloaded-coordinator', reasoningEffort: 'low' },
    worker: [{ backend: 'codex', model: 'reloaded-worker', reasoningEffort: 'medium' }],
    backends: f.config.execution.backends,
  };
  await f.restart();
  assert.ok(f.codex.instructionUpdates.slice(inspected).some(input => input.threadId === coordinator.threadId && input.model === 'reloaded-coordinator'));
  assert.ok(f.codex.instructionUpdates.slice(inspected).some(input => input.threadId === worker.threadId
    && input.model === 'test-worker' && input.reasoningEffort === 'xhigh'));
  assert.ok(!f.codex.instructionUpdates.slice(inspected).some(input => input.threadId === worker.threadId && input.model === 'reloaded-worker'));
});

test('configured coordinator and Worker use the shared role profiles', async t => {
  const f = await fixture(t); await f.initialize();
  await f.dispatch('default-role-models', 'Investigate within the project scope.');
  assert.deepEqual(f.codex.created.map(input => ({ model: input.model, effort: input.reasoningEffort })), [
    { model: 'test-coordinator', effort: 'high' }, { model: 'test-worker', effort: 'xhigh' },
  ]);
});

test('dispatch persisted before launch is recovered once and an uncertain accepted input is never resent', async t => {
  const f = await fixture(t); await f.initialize();
  const call: ProjectToolCall = {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'before-restart',
      title: 'Investigate safely',
      prompt: 'Investigate without changing source.',
      execution: testExecution.worker,
      newTask: { title: 'Safe investigation', source: { kind: 'manual' } },
    },
  };
  const receipt = dispatchReceipt.parse(await f.loop.projects.call(f.coordinator().id, call));
  assert.equal(f.loop.store.actors.task(receipt.taskId).threadId, null);
  f.codex.loseInputAck = true;
  await f.restart();
  const worker = f.loop.store.actors.task(receipt.taskId); assert.ok(worker.threadId);
  assert.equal(f.events(worker.id, 'delegation')[0]?.status, 'uncertain');
  const starts = f.codex.starts.filter(input => input.threadId === worker.threadId).length; assert.equal(starts, 1);
  await f.restart(); await f.loop.projectCall(f.coordinator().id, call); await f.loop.tick();
  assert.equal(f.events(worker.id, 'delegation')[0]?.status, 'delivered');
  assert.equal(f.codex.starts.filter(input => input.threadId === worker.threadId).length, starts);
  assert.equal(f.loop.tasks().length, 2); assert.equal(f.feishu.groups.size, 1);
});

test('project and role permissions reject cross-project messages, foreign Issues and Worker dispatch or finish', async t => {
  const f = await fixture(t, { secondProject: true });
  const appIssue = projectIssue(21), docsIssue = projectIssue(22, 'example/docs'); f.github.sources = [appIssue, docsIssue];
  await f.initialize();
  const app = f.coordinator(), docs = f.coordinator('docs');
  const worker = await f.dispatch('app-worker', 'Investigate application export.', { issueId: appIssue.id });
  const foreign = await f.dispatch('docs-worker', 'Investigate documentation.', { callerId: docs.id, issueId: docsIssue.id });
  const before = f.loop.store.mailbox.inputs(foreign.id).length;
  const forbidden: { caller: string; call: ProjectToolCall }[] = [
    {
      caller: app.id,
      call: {
        tool: 'manage_worker',
        arguments: {
          action: 'dispatch',
          requestId: 'foreign-issue',
          title: 'Take over foreign',
          prompt: 'Take over another project.',
          execution: testExecution.worker,
          newTask: { title: 'Foreign issue task', source: { kind: 'issue', issueId: docsIssue.id } },
        },
      },
    },
    {
      caller: worker.id,
      call: {
        tool: 'manage_worker',
        arguments: {
          action: 'dispatch',
          requestId: 'worker-dispatch',
          title: 'Spawn peer',
          prompt: 'Spawn a peer.',
          execution: testExecution.worker,
          newTask: { title: 'Peer', source: { kind: 'manual' } },
        },
      },
    },
    {
      caller: worker.id,
      call: {
        tool: 'manage_worker',
        arguments: {
          action: 'finish',
          requestId: 'worker-complete',
          workerTaskId: worker.id,
          outcome: 'delivered',
          summary: 'Self close.',
          deliverables: [],
        },
      },
    },
  ];
  for (const attempt of forbidden) await assert.rejects(f.loop.projectCall(attempt.caller, attempt.call));
  const workerBoard = JSON.stringify(await f.loop.projectCall(worker.id, {
    tool: 'project_board',
    arguments: { view: 'my_task', offset: 0, limit: 20 },
  }));
  assert.ok(workerBoard.includes('"projectId":"app"'));
  assert.ok(!workerBoard.includes(foreign.id) && !workerBoard.includes(docs.id));
  assert.equal(f.loop.store.mailbox.inputs(foreign.id).length, before);
  assert.equal(f.loop.tasks().length, 4);
  await assert.rejects(f.loop.projectCall('unassociated-task-id', {
    tool: 'project_board',
    arguments: { view: 'my_task', offset: 0, limit: 20 },
  }), /project|bound/i);
});

test('a final investigation reply stays local and an explicit report wakes the coordinator', async t => {
  const f = await fixture(t); const source = projectIssue(23); f.github.sources = [source]; await f.initialize();
  const worker = await f.dispatch('investigate-only', 'Investigate the regression. Deliver an investigation report; implementation and verification remain required.', { issueId: source.id });
  await f.idleCoordinator();
  const result = 'Investigation is complete. docs/findings.md contains the root cause. No implementation, PR or verification has been delivered.';
  f.codex.complete(worker.threadId!, result);
  await f.loop.tick(); await f.loop.tick();
  const board = await f.boardActive();
  const observed = board.items.flatMap(item => item.workers).find(w => w.taskId === worker.id); assert.ok(observed);
  assert.equal(observed.runtimeStatus, 'idle'); assert.equal(observed.executionStatus, 'completed');
  assert.equal(f.events(f.coordinator().id, 'final_answer').length, 0);
  assert.equal(f.coordinator().status, 'idle');
  assert.equal(f.codex.starts.filter(input => input.threadId === worker.threadId).length, 1);
  const requestId = await requestReport(f, worker.id, 'investigation-result');
  await f.loop.projectCall(worker.id, { tool: 'send_agent_message', arguments: { requestId, text: result, taskId: f.coordinator().id } });
  f.codex.complete(worker.threadId!, null);
  await f.loop.tick();
  assert.equal(f.messages(f.coordinator().id).length, 1);
  await eventually(() => assert.equal(f.coordinator().status, 'running'));
  assert.equal(f.state().issues[0]?.state, 'open'); assert.equal(f.state().records.length, 0);
  await f.restart(); await f.loop.tick();
  assert.equal(f.events(f.coordinator().id, 'final_answer').length, 0);
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
});

test('Worker workbench direct input is delivered once without writing any coordinator notification', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('owner-atomic', 'Investigate requirements.');
  const receive = f.loop.store.mailbox.receive.bind(f.loop.store.mailbox);
  f.loop.store.mailbox.receive = (...args) => {
    if (args[0] === f.coordinator().id) throw new Error('Injected notification failure');
    return receive(...args);
  };
  const first = await f.sendDirectWorker(worker.id, 'atomic-decision', 'Keep partial exports.');
  const duplicate = await f.sendDirectWorker(worker.id, 'atomic-decision', 'Keep partial exports.');
  assert.equal(duplicate.duplicate, true);
  assert.equal(f.loop.store.mailbox.inputs(worker.id).filter(input => input.id === first.inputId).length, 1);
  assert.equal(f.codex.steers.filter(input => input.deliveryId === first.inputId).length, 1);
  assert.equal(f.events(f.coordinator().id, 'owner_input').length, 0);
});

test('private task issues, comments, requests and coordinator-only rules stay isolated from unrelated workers', async t => {
  const f = await fixture(t); await f.initialize();
  const privateIssue = projectIssue(91, 'example/frontend', { title: 'A_PRIVATE_ISSUE_TITLE', body: 'A_PRIVATE_ISSUE_BODY' });
  f.loop.store.projects.issue('app', privateIssue);
  f.loop.store.projects.comment('app', sourceCommentSchema.parse({ id: 'private-comment', sourceId: privateIssue.id,
    url: 'https://example.test/comment', author: 'owner', body: 'A_PRIVATE_COMMENT_BODY', createdAt: '2026-11-14T01:00:00Z', updatedAt: '2026-11-14T01:00:00Z' }));
  const a = await f.dispatch('private-a', 'Task A.', { issueId: privateIssue.id });
  const b = await f.dispatch('private-b', 'Task B.');
  const secondWorker = await f.dispatch('private-secondWorker', 'Verify selected evidence.');
  const before = f.loop.projects.instructions(b.id);
  await f.loop.projectCall(f.coordinator().id, {
    tool: 'manage_project_rule',
    arguments: {
      action: 'upsert',
      requestId: 'coord-private-rule',
      key: 'coord-only',
      kind: 'rule',
      scope: { kind: 'coordinator' },
      text: 'A_PRIVATE_COORD_RULE_SENTINEL',
    },
  });
  assert.equal(f.loop.projects.instructions(b.id), before);
  const saved = f.loop.store.actors.task(a.id);
  saved.reason = 'A_PRIVATE_REASON_SENTINEL';
  saved.requests = [{ id: 'private-question', threadId: a.threadId!, turnId: a.turnId!, kind: 'question',
    prompt: 'A_PRIVATE_PROMPT_SENTINEL', method: 'item/tool/requestUserInput', payload: {}, isBlocking: true, connectionEpoch: 'scope-test' }];
  f.loop.store.actors.saveTask(saved);
  f.loop.store.outbox.enqueue(a.id, 'A_PRIVATE_OUTPUT_SENTINEL', 'private-output');

  for (const caller of [b, secondWorker]) {
    assert.doesNotMatch(f.loop.projects.context(caller.id), /A_PRIVATE_/);
    for (const view of ['my_task', 'issues', 'comments', 'messages'] as const) {
      const response = await f.loop.projectCall(caller.id, {
        tool: 'project_board',
        arguments: { view, offset: 0, limit: 20 },
      });
      assert.doesNotMatch(JSON.stringify(response), /A_PRIVATE_/, `${caller.id} ${view}`);
    }
  }
  assert.match(JSON.stringify(await f.loop.projectCall(a.id, { tool: 'project_board', arguments: { view: 'issues', offset: 0, limit: 20 } })), /A_PRIVATE_ISSUE_TITLE/);
  assert.match(JSON.stringify(await f.loop.projectCall(f.coordinator().id, { tool: 'project_board', arguments: { view: 'active', status: 'active', offset: 0, limit: 20 } })), /A_PRIVATE_PROMPT_SENTINEL/);
});

test('scoped project vs coordinator rules preserve scope isolation and survive restart', async t => {
  const f = await fixture(t, { secondProject: true }); await f.initialize();
  const a = await f.dispatch('scope-a', 'Task A.');
  const coordId = f.coordinator().id;

  await f.loop.projectCall(coordId, {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'coord-only-1', key: 'same-key', kind: 'rule', scope: { kind: 'coordinator' }, text: 'COORDINATOR_ONLY' },
  });
  await f.loop.projectCall(coordId, {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'project-shared-1', key: 'same-key', kind: 'rule', scope: { kind: 'project' }, text: 'PROJECT_SHARED' },
  });

  assert.match(f.loop.projects.context(coordId), /COORDINATOR_ONLY/);
  assert.match(f.loop.projects.context(coordId), /PROJECT_SHARED/);
  assert.match(f.loop.projects.context(a.id), /PROJECT_SHARED/);
  assert.doesNotMatch(f.loop.projects.context(a.id), /COORDINATOR_ONLY/);
  assert.doesNotMatch(f.loop.projects.context(f.coordinator('docs').id), /PROJECT_SHARED/);

  const before = f.state();
  const workerCtx = f.loop.projects.context(a.id);
  await f.restart();
  assert.deepEqual(f.state(), before);
  assert.equal(f.loop.projects.context(a.id), workerCtx);

  await assert.rejects(f.loop.projectCall(coordId, {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'coord-only-1', key: 'same-key', kind: 'rule', scope: { kind: 'project' }, text: 'COORDINATOR_ONLY' },
  }), /different content/);
});

test('rule writes enqueue no turn and actual inputs receive only current role-scoped rules', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.dispatch('context-a', 'Task A.');
  const b = await f.dispatch('context-b', 'Task B.');
  const beforeB = f.loop.projects.context(b.id);
  const starts = f.codex.starts.length, steers = f.codex.steers.length;
  const instructions = f.loop.projects.instructions(b.id);

  await f.loop.projectCall(f.coordinator().id, {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'coord-rule-write', key: 'coord-secret', kind: 'rule', scope: { kind: 'coordinator' }, text: 'COORD_ONLY_RULE' },
  });
  await f.loop.tick();
  assert.equal(f.codex.starts.length, starts);
  assert.equal(f.codex.steers.length, steers);
  assert.equal(f.loop.projects.context(b.id), beforeB);
  assert.equal(f.loop.projects.instructions(b.id), instructions);

  const inputB = await f.sendDirectWorker(b.id, 'context-input-b', 'Continue B.');
  assert.equal(f.codex.steers.find(input => input.deliveryId === inputB.inputId)?.additionalContext, beforeB);
  assert.ok(f.codex.instructionUpdates.every(update => !update.instructions.includes('COORD_ONLY_RULE')));

  await f.loop.projectCall(f.coordinator().id, {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'shared-context', key: 'shared-rule', kind: 'rule', scope: { kind: 'project' }, text: 'SHARED_DYNAMIC_RULE' },
  });
  f.codex.complete(a.threadId!, null); await f.loop.tick();
  const nextTurn = await f.sendDirectWorker(a.id, 'context-new-turn', 'Next task input.');
  const started = f.codex.starts.find(input => input.deliveryId === nextTurn.inputId);
  assert.match(started?.additionalContext ?? '', /SHARED_DYNAMIC_RULE/);
  assert.doesNotMatch(started?.additionalContext ?? '', /COORD_ONLY_RULE/);
  assert.doesNotMatch(JSON.stringify(started?.input), /SHARED_DYNAMIC_RULE/);
});

test('running observation preserves approval identity and full inspection still reconciles unknown deliveries and startup', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('activity-worker', 'Work continuously.');
  assert.ok(worker.threadId);
  const inspect = f.codex.inspect.bind(f.codex); let fullReads = 0;
  f.codex.inspect = async (...args) => { if (args[0] === worker.threadId) fullReads++; return inspect(...args); };
  f.codex.activity = async threadId => {
    const snapshot = f.codex.snapshot(threadId);
    if (snapshot.status !== 'running' || !snapshot.turnId) return { kind: 'reconcile' };
    return { kind: 'running', threadId, turnId: snapshot.turnId, connectionEpoch: 'fake-epoch', requests: snapshot.requests, outputs: [] };
  };
  const snapshot = f.codex.snapshot(worker.threadId); assert.ok(snapshot.turnId);
  snapshot.requests = [{ id: 'activity-approval', threadId: worker.threadId, turnId: snapshot.turnId, kind: 'approval',
    prompt: 'Approve this operation?', method: 'item/commandExecution/requestApproval', payload: {}, isBlocking: true, connectionEpoch: 'fake-epoch' }];
  await f.loop.tick();
  assert.equal(fullReads, 0); assert.equal(f.loop.store.actors.task(worker.id).requests[0]?.id, 'activity-approval');
  assert.equal(f.codex.approvals.length, 0);
  snapshot.requests = [];
  f.codex.loseInputAck = true;
  const lost = await f.loop.workbench.sendWorkerMessage({
    taskId: worker.id,
    idempotencyKey: 'activity-lost-input',
    text: 'Continue once.',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await f.loop.lanes.drain();
  assert.equal(f.loop.store.mailbox.inputs(worker.id).find(input => input.id === lost.inputId)?.status, 'uncertain');
  assert.equal(fullReads, 0);
  await f.loop.tick();
  assert.ok(fullReads > 0);
  assert.equal(f.loop.store.mailbox.inputs(worker.id).find(input => input.id === lost.inputId)?.status, 'delivered');
  assert.equal(f.codex.steers.filter(input => input.deliveryId === lost.inputId).length, 1);
  fullReads = 0; await f.restart();
  assert.ok(fullReads > 0);
  assert.equal(f.loop.store.actors.task(worker.id).threadId, worker.threadId);
});

for (const running of [false, true]) {
  test(`worker final reply stays local and leaves Feishu silent with coordinator running=${running}`, async t => {
    const f = await fixture(t); await f.initialize();
    const worker = await f.dispatch('local-final', 'Discuss the current findings.');
    if (!running) await f.idleCoordinator();
    const coordinator = f.coordinator();
    const starts = f.codex.starts.length, steers = f.codex.steers.length, feishuSent = f.feishu.sent.length;
    const result = 'worker discussion reply. Further investigation remains open.';
    f.codex.complete(worker.threadId!, result);
    await f.loop.tick(); await f.loop.tick();
    assert.equal(f.events(coordinator.id, 'final_answer').length, 0);
    assert.equal(f.codex.starts.length, starts); assert.equal(f.codex.steers.length, steers);
    assert.equal(f.loop.store.actors.lastFinalSummary(worker.id), result);
    assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
    assert.equal(f.loop.store.actors.task(worker.id).chatId, null);
    assert.equal(f.loop.store.outbox.outputs(worker.id).length, 0);
    assert.equal(f.feishu.sent.length, feishuSent);
    assert.equal(f.messages(coordinator.id).length, 0);
  });
}

for (const running of [false, true]) test(`Worker workbench direct messages stay local with Worker running=${running}`, async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('local-message', 'Discuss the contract.');
  if (!running) { f.codex.complete(worker.threadId!, null); await f.loop.tick(); }
  const starts = f.codex.starts.length, steers = f.codex.steers.length;
  const sent = await f.sendDirectWorker(worker.id, 'discussion-only', '继续讨论，不实施。');
  assert.equal(f.events(f.coordinator().id, 'owner_input').length, 0);
  assert.equal(f.codex.starts.length, starts + (running ? 0 : 1));
  assert.equal(f.codex.steers.length, steers + (running ? 1 : 0));
  assert.equal(f.loop.store.actors.task(worker.id).threadId, worker.threadId);
  const saved = f.loop.store.mailbox.inputs(worker.id).find(input => input.id === sent.inputId);
  assert.equal(saved?.provenance.kind, 'user');
  assert.equal(saved?.message.text, '继续讨论，不实施。');
});

for (const kind of ['result', 'question', 'update'] as const) for (const running of [false, true]) {
  test(`Worker ${kind} Agent message arrives once with coordinator running=${running}`, async t => {
    const f = await fixture(t); await f.initialize();
    const worker = await f.dispatch('formal-report', 'Perform the assigned work.');
    if (!running) await f.idleCoordinator();
    const requestId = await requestReport(f, worker.id, `formal-${kind}`);
    const coordinator = f.coordinator(), starts = f.codex.starts.length, steers = f.codex.steers.length;
    const action: ProjectToolCall = { tool: 'send_agent_message', arguments: { requestId, text: `Formal ${kind} with evidence docs/findings.md.`, taskId: f.coordinator().id } };
    await f.loop.projectCall(worker.id, action); await f.loop.projectCall(worker.id, action); await f.loop.tick();
    assert.equal(f.messages(coordinator.id).length, 1);
    await eventually(() => assert.equal(f.messages(coordinator.id)[0]?.status, 'delivered'));
    assert.equal(f.codex.starts.length, starts + (running ? 0 : 1)); assert.equal(f.codex.steers.length, steers + (running ? 1 : 0));
    if (running) assert.equal(f.codex.steers.at(-1)?.turnId, coordinator.turnId);
    await f.restart(); await f.loop.projectCall(worker.id, action); await f.loop.tick();
    assert.equal(f.codex.starts.length, starts + (running ? 0 : 1)); assert.equal(f.codex.steers.length, steers + (running ? 1 : 0));
    assert.equal(f.coordinator().threadId, coordinator.threadId);
  });
}

test('elapsed time and restarts leave idle project members waiting until an explicit event arrives', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('quiet-worker', 'Wait for discussion.');
  const secondWorker = await f.dispatch('quiet-secondWorker', 'Wait for verification input.');
  f.codex.complete(worker.threadId!, null); f.codex.complete(secondWorker.threadId!, null);
  await f.idleCoordinator();
  const starts = f.codex.starts.length, steers = f.codex.steers.length;
  const inputs = f.loop.store.mailbox.inputs(f.coordinator().id);
  const coordinatorStarts = () => f.codex.starts.filter(input => input.threadId === f.coordinator().threadId).length;
  const initialCoordinatorStarts = coordinatorStarts();
  let now = Date.now(); t.mock.method(Date, 'now', () => now);
  for (let day = 0; day < 3; day++) { now += 86_400_000; await f.loop.tick(); await f.restart(); }
  assert.equal(f.coordinator().status, 'idle');
  assert.equal(f.codex.starts.length, starts); assert.equal(f.codex.steers.length, steers);
  assert.deepEqual(f.loop.store.mailbox.inputs(f.coordinator().id), inputs);
  assert.equal(f.events(f.coordinator().id, 'supervision').length, 0);
  const requestId = await requestReport(f, secondWorker.id, 'new-evidence');
  await f.loop.projectCall(secondWorker.id, { tool: 'send_agent_message', arguments: { requestId, text: 'New evidence arrived.', taskId: f.coordinator().id } });
  await f.loop.tick();
  await eventually(() => assert.equal(coordinatorStarts(), initialCoordinatorStarts + 1));
  await eventually(() => assert.equal(f.messages(f.coordinator().id)[0]?.status, 'delivered'));
});

test('an acknowledged report with a lost delivery response reconciles once after restart', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('lost-report-ack', 'Investigate.'); await f.idleCoordinator();
  const requestId = await requestReport(f, worker.id, 'stable-report');
  const action: ProjectToolCall = { tool: 'send_agent_message', arguments: { requestId, text: 'Evidence is in docs/result.md.', taskId: f.coordinator().id } };
  const starts = f.codex.starts.length;
  f.codex.loseInputAck = true;
  await f.loop.projectCall(worker.id, action); await f.loop.tick();
  await eventually(() => assert.equal(f.messages(f.coordinator().id)[0]?.status, 'uncertain'));
  assert.equal(f.codex.starts.length, starts + 1);
  await f.restart(); await f.loop.projectCall(worker.id, action); await f.loop.tick();
  assert.equal(f.messages(f.coordinator().id).length, 1);
  await eventually(() => assert.equal(f.messages(f.coordinator().id)[0]?.status, 'delivered'));
  assert.equal(f.codex.starts.length, starts + 1);
});

for (const status of ['failed', 'interrupted'] as const) test(`Worker ${status} remains a coordinator event while operator pause stays local`, async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('execution-event', 'Investigate.'); await f.idleCoordinator();
  const snapshot = f.codex.snapshot(worker.threadId!); snapshot.status = status; snapshot.error = `Real ${status} execution`;
  await f.loop.tick(); await f.loop.tick();
  assert.equal(f.events(f.coordinator().id, 'execution_status').length, 1);
  assert.equal(f.events(f.coordinator().id, 'execution_status')[0]?.status, 'delivered');
  await eventually(() => assert.equal(f.coordinator().status, 'running'));
  const other = await f.dispatch('operator-pause', 'Preserve this task.');
  await f.loop.control(other.id, 'pause'); await f.loop.tick();
  assert.equal(f.events(f.coordinator().id, 'execution_status').length, 1);
});

test('current reporting and event guidance reaches new and resumed Worker and coordinator Threads', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('guidance-worker', 'Discuss scope.');
  const secondWorker = await f.dispatch('guidance-secondWorker', 'Verify the result.');
  const assertWorkerGuidance = (instructions: string) => {
    for (const requirement of ['send_agent_message', 'manage_reminder', 'project_board', '协调者 taskId=', 'requestId'])
      assert.ok(instructions.includes(requirement), requirement);
    assert.ok(!instructions.includes('open_group'), 'Worker instructions must not mention open_group');
    assert.ok(!instructions.includes('project_action'), 'Worker instructions must not mention project_action');
  };
  const createdWorker = f.codex.created.find(input => input.instructions.includes('角色=worker；'));
  assert.ok(createdWorker);
  assertWorkerGuidance(createdWorker.instructions);
  assert.ok(f.codex.created[0]?.instructions.includes('send_group_message'));
  assert.ok(f.codex.created[0]?.instructions.includes('project_board'));
  assert.ok(f.codex.created[0]?.instructions.includes('## 当前项目与运行环境'));
  assert.ok(!f.codex.created[0]?.instructions.includes('open_group'));
  assert.ok(!f.codex.created[0]?.instructions.includes('project_action'));
  await f.restart();
  for (const task of [worker, secondWorker]) {
    const update = f.codex.instructionUpdates.filter(input => input.threadId === task.threadId).at(-1); assert.ok(update);
    assertWorkerGuidance(update.instructions);
  }
  const coordUpdate = f.codex.instructionUpdates.filter(input => input.threadId === f.coordinator().threadId).at(-1);
  assert.ok(coordUpdate?.instructions.includes('send_group_message'));
  assert.ok(!coordUpdate?.instructions.includes('open_group'));
});

test('project polling and task instructions retain routing without reading full project history', async t => {
  const f = await fixture(t); const source = projectIssue(901); f.github.sources = [source];
  await f.initialize();
  const worker = await f.dispatch('routing-worker', 'Inspect the tracked issue.', { issueId: source.id });
  const coordinator = f.coordinator();
  const instructions = f.loop.projects.instructions(worker.id);
  const identities = f.loop.tasks().map(task => ({ id: task.id, sourceId: task.sourceId, threadId: task.threadId, chatId: task.chatId }));
  f.github.sourceComments = [{ id: 'routing-comment', sourceId: source.id, url: `${source.url}#comment`, author: 'reporter',
    body: 'New evidence.', createdAt: '2026-11-12T02:00:00Z', updatedAt: '2026-11-12T02:00:00Z' }];
  const read = t.mock.method(f.loop.store.projects, 'project');
  await f.loop.collect();
  assert.equal(f.loop.projects.instructions(worker.id), instructions);
  assert.equal(read.mock.callCount(), 0);
  assert.deepEqual(f.loop.tasks().map(task => ({ id: task.id, sourceId: task.sourceId, threadId: task.threadId, chatId: task.chatId })), identities);
  const events = f.events(coordinator.id, 'github_comment');
  assert.equal(events.length, 1);
  const provenance = events[0]?.provenance; assert.equal(provenance?.kind, 'agent');
  assert.ok(provenance?.kind === 'agent');
  assert.equal(provenance.projectId, 'app');
  assert.equal(provenance.taskId, coordinator.id);
  assert.equal(provenance.category, 'github_comment');
  assert.equal(f.events(worker.id, 'github_comment').length, 0);
});

async function nativeMessage(f: Awaited<ReturnType<typeof fixture>>, taskId: string, call: ProjectToolCall) {
  const task = f.loop.store.actors.task(taskId); assert.ok(task.threadId && f.codex.projectHandler);
  const active = await f.codex.activity(task.threadId); assert.equal(active.kind, 'running');
  if (active.kind !== 'running') throw new Error('Expected an active sender');
  return f.codex.projectHandler({ ...active, callId: 'message-call', call });
}
async function eventually(assertion: () => void) {
  for (let attempt = 0; ; attempt++) {
    try { assertion(); return; } catch (error) {
      if (attempt === 100) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, 5));
    }
  }
}
const agentReceipt = z.object({ accepted: z.literal(true), kind: z.literal('agent'), inputId: z.string(),
  fromTaskId: z.string(), toTaskId: z.string(), status: z.string() });
const groupReceipt = z.object({ accepted: z.literal(true), kind: z.literal('group'), outputId: z.string(), chatId: z.string(), status: z.string(), messageId: z.string().nullable() });

for (const running of [false, true]) test(`native Agent messages start or steer the recipient promptly while sender continues, running=${running}`, async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('active-messenger', 'Read the evidence and tell the coordinator.');
  if (!running) await f.idleCoordinator();
  const coordinator = f.coordinator(), originalTurn = f.codex.snapshot(worker.threadId!).turnId;
  const command: ProjectToolCall = { tool: 'send_agent_message', arguments: { requestId: 'proof', taskId: coordinator.id, text: 'Proof is ready.', references: ['run:71'] } };
  const receipt = agentReceipt.parse(await nativeMessage(f, worker.id, command));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(coordinator.id, receipt.inputId)?.status, 'delivered'));
  assert.equal(f.codex.snapshot(worker.threadId!).turnId, originalTurn);
  assert.equal(f.codex.snapshot(worker.threadId!).status, 'running');
  assert.ok((running ? f.codex.steers : f.codex.starts).some(call => call.threadId === coordinator.threadId && call.deliveryId === receipt.inputId));
  const reply = agentReceipt.parse(await nativeMessage(f, coordinator.id, { tool: 'send_agent_message', arguments: { requestId: 'reply', taskId: worker.id, text: 'Verify the Linux run too.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(worker.id, reply.inputId)?.status, 'delivered'));
  assert.ok(f.codex.steers.some(call => call.deliveryId === reply.inputId && call.turnId === originalTurn));
  f.codex.snapshot(worker.threadId!).status = 'failed';
  f.codex.snapshot(worker.threadId!).error = 'Sender failed after delivery';
  await f.loop.tick();
  const replay = agentReceipt.parse(await f.loop.projectCall(worker.id, command));
  assert.equal(replay.inputId, receipt.inputId); assert.equal(replay.status, 'delivered');
  assert.equal(f.messages(coordinator.id).filter(input => input.id === receipt.inputId).length, 1);
  await assert.rejects(f.loop.projectCall(worker.id, { tool: 'send_agent_message', arguments: { ...command.arguments, text: 'Changed proof' } }), /different content/);
});

test('Agent acceptance and operation receipt roll back together, then recover a committed input without sender completion', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('transactional-message', 'Send a durable proof.'); await f.idleCoordinator();
  const command: ProjectToolCall = { tool: 'send_agent_message', arguments: { requestId: 'durable-proof', taskId: f.coordinator().id, text: 'Accepted evidence.' } };
  const receiptWrite = f.loop.store.projects.saveReceipt.bind(f.loop.store.projects);
  f.loop.store.projects.saveReceipt = () => { throw new Error('Crash before receipt commit'); };
  await assert.rejects(nativeMessage(f, worker.id, command), /Crash before receipt commit/);
  assert.equal(f.messages(f.coordinator().id).length, 0);
  f.loop.store.projects.saveReceipt = receiptWrite;
  const run = f.loop.lanes.run;
  f.loop.lanes.run = async () => undefined as never;
  const accepted = agentReceipt.parse(await nativeMessage(f, worker.id, command));
  assert.equal(f.loop.store.mailbox.input(f.coordinator().id, accepted.inputId)?.status, 'pending');
  f.loop.lanes.run = run;
  const threadId = f.coordinator().threadId, starts = f.codex.starts.length;
  await f.restart();
  assert.equal(f.coordinator().threadId, threadId);
  assert.equal(f.loop.store.mailbox.input(f.coordinator().id, accepted.inputId)?.status, 'delivered');
  assert.equal(f.codex.starts.length, starts + 1);
  await f.restart();
  assert.equal(f.codex.starts.length, starts + 1);
  assert.equal(agentReceipt.parse(await f.loop.projectCall(worker.id, command)).inputId, accepted.inputId);
});

test('message references preserve actual owner provenance and reject forged sources and routing', async t => {
  const f = await fixture(t, { secondProject: true }); await f.initialize();
  const worker = await f.dispatch('source-worker', 'Discuss scope.');
  const sibling = await f.dispatch('source-sibling', 'Independent work.');
  const foreign = await f.dispatch('source-foreign', 'Another project.', { callerId: f.coordinator('docs').id });
  const coordinator = f.coordinator();
  assert.ok(coordinator.chatId);
  const owner = f.message('actual-owner-decision', 'Only investigate, do not implement.', coordinator.chatId);
  await f.loop.receive(owner);
  const reference = { messageId: owner.id, chatId: owner.chatId, senderId: owner.senderId };
  const references = [reference];
  const command: ProjectToolCall = { tool: 'send_agent_message', arguments: { requestId: 'source-proof', taskId: worker.id, text: 'User restricted this to investigation.', references } };
  const receipt = agentReceipt.parse(await nativeMessage(f, coordinator.id, command));
  const input = f.loop.store.mailbox.input(worker.id, receipt.inputId); assert.ok(input);
  assert.deepEqual(input.provenance, { kind: 'agent_message', projectId: 'app', fromTaskId: coordinator.id, toTaskId: worker.id, requestId: 'source-proof', references: [], sources: [owner] });
  for (const invalid of [{ ...reference, senderId: 'forged' }, { ...reference, chatId: 'other-group' }, { ...reference, messageId: 'missing' }])
    await assert.rejects(nativeMessage(f, coordinator.id, { tool: 'send_agent_message', arguments: { ...command.arguments, requestId: JSON.stringify(invalid), references: [invalid] } }), /actual saved input/);
  for (const target of [worker.id, sibling.id, foreign.id, f.coordinator('docs').id])
    await assert.rejects(nativeMessage(f, worker.id, { tool: 'send_agent_message', arguments: { requestId: `forbidden:${target}`, taskId: target, text: 'Cannot route here.' } }), /coordinator.*Workers/);
  await assert.rejects(f.loop.projects.call(worker.id, { tool: 'send_agent_message', arguments: { requestId: 'spoof', taskId: f.coordinator().id, text: 'Spoof', fromTaskId: sibling.id } }));
  await assert.rejects(
    f.loop.projects.call(worker.id, { tool: 'send_agent_message', arguments: { requestId: 'too-long', taskId: f.coordinator().id, text: 'x'.repeat(agentMessageMaxChars + 1) } }),
    /at most 1500 characters.*referenced by path/,
  );
  const boundaryReceipt = agentReceipt.parse(await nativeMessage(f, worker.id, {
    tool: 'send_agent_message',
    arguments: { requestId: 'exact-limit', taskId: f.coordinator().id, text: 'x'.repeat(agentMessageMaxChars) },
  }));
  assert.ok(boundaryReceipt.inputId);
  const page = z.object({ items: z.array(z.unknown()) }).parse(await f.loop.projectCall(coordinator.id, {
    tool: 'project_board',
    arguments: { view: 'messages', status: 'active', offset: 0, limit: 20 },
  }));
  assert.ok(JSON.stringify(page).includes(owner.id));
  assert.ok(!JSON.stringify(page).includes(foreign.id));
});

test('retired project_action is rejected for both roles and send_group_message is rejected for Workers', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('retired-tools-worker', 'Stay group-less.');
  await assert.rejects(nativeToolCall(f, worker.id, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'self-open', taskId: worker.id } } as never));
  await assert.rejects(f.loop.projectCall(f.coordinator().id, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'coord-open', taskId: worker.id } } as never));
  await assert.rejects(nativeMessage(f, worker.id, { tool: 'send_group_message', arguments: { requestId: 'worker-grp', text: 'Forbidden' } } as never));
  await assert.rejects(f.loop.projectCall(worker.id, { tool: 'send_group_message', arguments: { requestId: 'worker-grp-2', text: 'Forbidden' } } as never));
  assert.equal(f.loop.store.actors.task(worker.id).chatId, null);
  assert.equal(f.feishu.groups.size, 1);
});

test('explicit group receipts track actual sends, preserve uncertainty and pin accepted destinations', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const command: ProjectToolCall = { tool: 'send_group_message', arguments: { requestId: 'group-proof', text: 'Visible evidence.' } };
  const original = f.feishu.send.bind(f.feishu);
  f.feishu.send = async args => { await original(args); return { messageId: `feishu:${args.id}` }; };
  const accepted = groupReceipt.parse(await nativeMessage(f, coordinator.id, command));
  await eventually(() => assert.equal(f.loop.store.outbox.outputs(coordinator.id).find(output => output.id === accepted.outputId)?.status, 'sent'));
  const replay = groupReceipt.parse(await nativeMessage(f, coordinator.id, command));
  assert.equal(replay.status, 'sent'); assert.equal(replay.messageId, `feishu:${accepted.outputId}`);
  assert.equal(f.feishu.sent.filter(output => output.id === accepted.outputId).length, 1);
  f.feishu.send = async args => { await original(args); throw new Error('Provider accepted, response lost'); };
  const uncertain: ProjectToolCall = { tool: 'send_group_message', arguments: { requestId: 'lost-group-ack', text: 'Uncertain delivery.' } };
  const lost = groupReceipt.parse(await nativeMessage(f, coordinator.id, uncertain));
  await eventually(() => assert.equal(f.loop.store.outbox.outputs(coordinator.id).find(output => output.id === lost.outputId)?.status, 'uncertain'));
  await f.restart();
  assert.equal(groupReceipt.parse(await f.loop.projectCall(coordinator.id, uncertain)).status, 'uncertain');
  assert.equal(f.feishu.sent.filter(output => output.id === lost.outputId).length, 1);
  f.feishu.send = original;
  const pinned = groupReceipt.parse(await f.loop.projects.call(coordinator.id, { tool: 'send_group_message', arguments: { requestId: 'old-group', text: 'Pinned old destination.' } }));
  retireTaskGroup(f.loop.store, coordinator.id, coordinator.chatId!);
  await f.loop.tick();
  assert.equal(f.feishu.sent.filter(output => output.id === pinned.outputId).length, 0);
  assert.equal(f.loop.store.outbox.outputs(coordinator.id).find(output => output.id === pinned.outputId)?.status, 'dropped');
});

test('slow group verification leaves Agent messages available and detects a binding changed before acceptance', async t => {
  const f = await fixture(t); await f.initialize(); const worker = await f.dispatch('unblocked-agent', 'Send progress.');
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); t.after(release);
  const verify = f.feishu.verifyGroup.bind(f.feishu);
  f.feishu.verifyGroup = async chatId => { await gate; await verify(chatId); };
  const sending = nativeMessage(f, f.coordinator().id, { tool: 'send_group_message', arguments: { requestId: 'slow-check', text: 'Group result.' } });
  const message = agentReceipt.parse(await nativeMessage(f, worker.id, { tool: 'send_agent_message', arguments: { requestId: 'fast-input', taskId: f.coordinator().id, text: 'Still running.' } }));
  assert.ok(f.loop.store.mailbox.input(f.coordinator().id, message.inputId));
  const coordinator = f.coordinator(); retireTaskGroup(f.loop.store, coordinator.id, coordinator.chatId!);
  release(); await assert.rejects(sending, /binding/);
  assert.ok(!f.loop.store.outbox.outputs(coordinator.id).some(output => output.text === 'Group result.'));
});

test('immediate dispatch then message starts the original Worker with its assignment and current tools', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const prompt = 'Inspect only. Preserve the original restriction.';
  const { taskId } = dispatchReceipt.parse(await f.loop.projectCall(coordinator.id, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'immediate-dispatch',
      title: 'Inspect only',
      prompt,
      execution: testExecution.worker,
      newTask: { title: 'Inspect restriction', source: { kind: 'manual' } },
    },
  }));
  const receipt = agentReceipt.parse(await nativeMessage(f, coordinator.id,
    { tool: 'send_agent_message', arguments: { requestId: 'immediate-message', taskId, text: 'Check the second file too.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(taskId, receipt.inputId)?.status, 'delivered'));
  const worker = f.loop.store.actors.task(taskId); assert.ok(worker.threadId);
  const creation = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${taskId}；`)); assert.ok(creation);
  assert.ok(creation.instructions.includes(prompt));
  assert.match(creation.instructions, /send_agent_message/);
  assert.match(creation.instructions, /project_board/);
  assert.doesNotMatch(creation.instructions, /open_group|project_action/);
  assert.equal(f.codex.starts.filter(entry => entry.threadId === worker.threadId).length, 1);
});

test('agent-message deliveries omit unchanged runtime instructions and inject updates only once when instructions change', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const { taskId: workerId } = dispatchReceipt.parse(await f.loop.projectCall(coordinator.id, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'dedup-dispatch',
      title: 'Deliver evidence',
      prompt: 'Deliver concise evidence only.',
      execution: testExecution.worker,
      newTask: { title: 'Evidence task', source: { kind: 'manual' } },
    },
  }));
  await f.loop.lanes.drain();
  await f.loop.tick();
  const worker = f.loop.store.actors.task(workerId); assert.ok(worker.threadId);
  const coordThread = coordinator.threadId!;
  const hasFullInstructions = (input: unknown) => JSON.stringify(input).includes('运行环境：');

  const first = agentReceipt.parse(await nativeMessage(f, worker.id,
    { tool: 'send_agent_message', arguments: { requestId: 'msg-1', taskId: coordinator.id, text: 'Deliverable ready.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(coordinator.id, first.inputId)?.status, 'delivered'));
  const second = agentReceipt.parse(await nativeMessage(f, worker.id,
    { tool: 'send_agent_message', arguments: { requestId: 'msg-2', taskId: coordinator.id, text: 'Blocker found.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(coordinator.id, second.inputId)?.status, 'delivered'));

  const deliveredFirst = [...f.codex.starts, ...f.codex.steers].find(entry => entry.deliveryId === first.inputId);
  const deliveredSecond = [...f.codex.starts, ...f.codex.steers].find(entry => entry.deliveryId === second.inputId);
  assert.ok(deliveredFirst && deliveredSecond);
  assert.equal(hasFullInstructions(deliveredFirst.input), false);
  assert.equal(hasFullInstructions(deliveredSecond.input), false);

  f.loop.store.actors.setDeliveredInstructionsHash(coordinator.id, null);
  const failOnce = f.codex.steer.bind(f.codex);
  let failed = false;
  f.codex.steer = async input => {
    if (!failed && input.threadId === coordThread) { failed = true; throw new Error('simulated transient steer failure'); }
    return failOnce(input);
  };
  const uncertainMsg = agentReceipt.parse(await nativeMessage(f, worker.id,
    { tool: 'send_agent_message', arguments: { requestId: 'msg-3-fail', taskId: coordinator.id, text: 'Uncertain delivery.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(coordinator.id, uncertainMsg.inputId)?.status, 'uncertain'));
  assert.equal(f.loop.store.actors.deliveredInstructionsHash(coordinator.id), null);

  f.loop.store.mailbox.markInput(uncertainMsg.inputId, 'dropped', 'discarded for retry test');
  await f.idleCoordinator();
  const third = agentReceipt.parse(await nativeMessage(f, worker.id,
    { tool: 'send_agent_message', arguments: { requestId: 'msg-4-updated', taskId: coordinator.id, text: 'Updated policy check.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(coordinator.id, third.inputId)?.status, 'delivered'));
  const fourth = agentReceipt.parse(await nativeMessage(f, worker.id,
    { tool: 'send_agent_message', arguments: { requestId: 'msg-5-clean', taskId: coordinator.id, text: 'Follow-up after update.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(coordinator.id, fourth.inputId)?.status, 'delivered'));

  const deliveredThird = [...f.codex.starts, ...f.codex.steers].find(entry => entry.deliveryId === third.inputId);
  const deliveredFourth = [...f.codex.starts, ...f.codex.steers].find(entry => entry.deliveryId === fourth.inputId);
  assert.ok(deliveredThird && deliveredFourth);
  assert.equal(hasFullInstructions(deliveredThird.input), true);
  assert.equal(hasFullInstructions(deliveredFourth.input), false);
});

test('role prompts and runtime instructions discourage routine progress chatter and bare acknowledgements', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const { taskId: workerId } = dispatchReceipt.parse(await f.loop.projectCall(coordinator.id, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'quiet-dispatch',
      title: 'Investigate silently',
      prompt: 'Investigate silently until deliverable.',
      execution: testExecution.worker,
      newTask: { title: 'Silent investigation', source: { kind: 'manual' } },
    },
  }));
  await f.loop.lanes.drain();
  await f.loop.tick();
  const coordCreation = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${coordinator.id}；`));
  const workerCreation = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${workerId}；`));
  assert.ok(coordCreation && workerCreation);
  assert.match(workerCreation.instructions, /不发“收到”或过程播报/);
  assert.match(coordCreation.instructions, /不发纯“收到”或无阻塞催问/);
  assert.match(workerCreation.instructions, /生效项目规则必须严格遵守/);
  assert.match(coordCreation.instructions, /生效项目规则必须严格遵守/);
  assert.equal(workerCreation.instructions.includes('平台执行者底线'), false);
  assert.equal(coordCreation.instructions.includes('平台协调底线'), false);
  assert.equal(coordCreation.instructions.includes('项目协调者叠加层'), false);
});

test('three-layer prompt composition keeps built-in role prompt prefix identical across projects and isolates per-project instruction drift', async t => {
  const f = await fixture(t, {
    secondProject: true,
    appInstructions: 'APP_PROJECT_NOTE_V1',
    docsInstructions: 'DOCS_PROJECT_NOTE_V1',
  });
  await f.initialize();
  const appCoord = f.coordinator('app');
  const docsCoord = f.coordinator('docs');
  const appWorker = await f.dispatch('three-layer-worker', 'Implement feature within app.', { callerId: appCoord.id });

  const builtInCoordinator = (await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8')).trimEnd();
  const builtInWorker = (await readFile(new URL('../prompts/worker.md', import.meta.url), 'utf8')).trimEnd();
  const appCoordCreated = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${appCoord.id}；`));
  const docsCoordCreated = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${docsCoord.id}；`));
  const appWorkerCreated = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${appWorker.id}；`));
  assert.ok(appCoordCreated && docsCoordCreated && appWorkerCreated);

  assert.ok(appCoordCreated.instructions.startsWith(builtInCoordinator));
  assert.ok(docsCoordCreated.instructions.startsWith(builtInCoordinator));
  assert.ok(appWorkerCreated.instructions.startsWith(builtInWorker));

  const idxProjectHeader = appCoordCreated.instructions.indexOf('## 当前项目与运行环境');
  const idxProjectNote = appCoordCreated.instructions.indexOf('APP_PROJECT_NOTE_V1');
  const idxRole = appCoordCreated.instructions.indexOf('角色=coordinator；');
  const idxEnv = appCoordCreated.instructions.indexOf('运行环境：');
  assert.ok(idxProjectHeader > 0 && idxProjectHeader < idxProjectNote && idxProjectNote < idxRole && idxRole < idxEnv);

  // Both coordinators share an identical static role prompt prefix before the project section
  assert.equal(
    appCoordCreated.instructions.slice(0, idxProjectHeader),
    docsCoordCreated.instructions.slice(0, docsCoordCreated.instructions.indexOf('## 当前项目与运行环境')),
  );
  assert.equal(appCoordCreated.instructions.includes('DOCS_PROJECT_NOTE_V1'), false);
  assert.ok(appWorkerCreated.instructions.includes('## 本次派单说明'));
  assert.ok(appWorkerCreated.instructions.includes('APP_PROJECT_NOTE_V1'));

  const diag = await inspectCoordinatorPrompts(f.config, f.loop.store);
  const diagApp = diag.coordinators.find(item => item.projectId === 'app');
  const diagDocs = diag.coordinators.find(item => item.projectId === 'docs');
  assert.ok(diagApp && diagDocs);
  assert.equal(diagApp.effectiveInstructionsHash, f.loop.store.actors.deliveredInstructionsHash(appCoord.id));
  assert.equal(diagDocs.effectiveInstructionsHash, f.loop.store.actors.deliveredInstructionsHash(docsCoord.id));
  assert.equal(diagApp.pendingRefresh, false);
  assert.equal(diagDocs.pendingRefresh, false);

  // Updating app project instructions only refreshes app coordinator, leaving docs coordinator unchanged
  const hashOf = (taskId: string) => f.loop.store.actors.deliveredInstructionsHash(taskId);
  const inputText = (input: { kind: string; text?: string }[]) => input.map(item => item.kind === 'text' ? (item.text ?? '') : '').join('\n');
  const wake = async (taskId: string, deliveryId: string, text: string) => {
    const task = f.loop.store.actors.task(taskId);
    f.codex.complete(task.threadId!, null);
    await f.loop.tick();
    await f.loop.receive(f.message(deliveryId, text, task.chatId!));
    const started = f.codex.starts.find(entry => entry.deliveryId === deliveryId);
    assert.ok(started);
    return started;
  };

  const appHash1 = hashOf(appCoord.id);
  const docsHash1 = hashOf(docsCoord.id);
  f.config.projects[0]!.instructions = 'APP_PROJECT_NOTE_V2';
  const appTurn = await wake(appCoord.id, 'drift-app-1', 'App check after project note edit.');
  const docsTurn = await wake(docsCoord.id, 'drift-docs-1', 'Docs check after app note edit.');
  assert.ok(inputText(appTurn.input).includes('APP_PROJECT_NOTE_V2'));
  assert.equal(inputText(docsTurn.input).includes('运行环境：'), false);
  assert.notEqual(hashOf(appCoord.id), appHash1);
  assert.equal(hashOf(docsCoord.id), docsHash1);
});

test('configured prompts.coordinator and prompts.worker replace built-in role files cleanly without stacking layers', async t => {
  const promptDir = await mkdtemp(join(tmpdir(), 'agent-loop-custom-roles-'));
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const customCoordPath = join(promptDir, 'coordinator.md');
  const customWorkerPath = join(promptDir, 'worker.md');
  await writeFile(customCoordPath, 'CUSTOM_COORD_ROLE_V1');
  await writeFile(customWorkerPath, 'CUSTOM_WORKER_ROLE_V1');

  const f = await fixture(t, { prompts: { coordinator: customCoordPath, worker: customWorkerPath } });
  const coordinator = await f.initialize();
  const worker = await f.dispatch('custom-role-worker', 'Execute task with custom worker role.');

  const builtInCoordinator = (await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8')).trimEnd();
  const builtInWorker = (await readFile(new URL('../prompts/worker.md', import.meta.url), 'utf8')).trimEnd();
  const coordCreated = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${coordinator.id}；`));
  const workerCreated = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${worker.id}；`));
  assert.ok(coordCreated && workerCreated);

  assert.ok(coordCreated.instructions.startsWith('CUSTOM_COORD_ROLE_V1'));
  assert.equal(coordCreated.instructions.includes(builtInCoordinator), false);
  assert.equal(coordCreated.instructions.includes('CUSTOM_WORKER_ROLE_V1'), false);

  assert.ok(workerCreated.instructions.startsWith('CUSTOM_WORKER_ROLE_V1'));
  assert.equal(workerCreated.instructions.includes(builtInWorker), false);
  assert.equal(workerCreated.instructions.includes('CUSTOM_COORD_ROLE_V1'), false);
  assert.ok(workerCreated.instructions.includes('## 本次派单说明'));

  const diag = await inspectCoordinatorPrompts(f.config, f.loop.store);
  assert.equal(diag.rolePrompt?.kind, 'configured');
  assert.equal(diag.rolePrompt?.path, customCoordPath);
  assert.equal(diag.workerRolePrompt?.kind, 'configured');
  assert.equal(diag.workerRolePrompt?.path, customWorkerPath);

  // In-place edit of custom worker file takes effect on next dispatch without restart
  await writeFile(customWorkerPath, 'CUSTOM_WORKER_ROLE_V2');
  const worker2 = await f.dispatch('custom-role-worker-2', 'Execute second task.');
  const worker2Created = f.codex.created.find(entry => entry.instructions.includes(`当前 taskId=${worker2.id}；`));
  assert.ok(worker2Created?.instructions.startsWith('CUSTOM_WORKER_ROLE_V2'));
});

test('coordinator automatically unbinds and archives its session when idle at turn threshold without waking until a real event arrives', async t => {
  const f = await fixture(t);
  f.loop.projects.coordinatorTurnLimit = 2;
  const coordinator = await f.initialize();
  const firstThread = coordinator.threadId!;
  assert.ok(firstThread);

  await f.idleCoordinator();
  assert.equal(f.loop.store.actors.task(coordinator.id).threadId, firstThread);
  assert.equal(f.codex.created.length, 1);

  await f.loop.receive(f.message('second-turn', 'Complete a second turn to hit threshold.', coordinator.chatId!));
  await f.idleCoordinator();

  const rotatedIdle = f.loop.store.actors.task(coordinator.id);
  assert.equal(rotatedIdle.status, 'idle');
  assert.equal(rotatedIdle.threadId, null);
  assert.equal(f.loop.store.actors.archivedThread(firstThread)?.actorId, coordinator.id);
  assert.equal(f.loop.store.actors.sessionGeneration(coordinator.id), 1);
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);
  const startsWhileIdle = f.codex.starts.length;
  assert.equal(f.codex.created.length, 1);

  await f.loop.receive(f.message('post-rotate-event', 'Handle fresh user request in rotated session.', coordinator.chatId!));
  const reloaded = f.loop.store.actors.task(coordinator.id);
  assert.ok(reloaded.threadId && reloaded.threadId !== firstThread);
  assert.equal(f.codex.created.length, 2);
  assert.equal(f.codex.starts.length, startsWhileIdle + 1);
  const latestStart = f.codex.starts.at(-1);
  assert.equal(latestStart?.deliveryId, 'post-rotate-event');
  assert.ok((latestStart?.additionalContext ?? '').includes('协调者会话代次：1'));
  await f.idleCoordinator();
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);
});

test('coordinator rotation releases archived thread on its bound (backend, node) route without releasing the next generation thread', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-coord-rotate-route-')));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'proj');
  await mkdir(projectDir, { recursive: true });

  const coordProfile: ExecutionProfile = { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' };
  const workerProfile: ExecutionProfile = { backend: 'codex', model: 'test-worker', reasoningEffort: 'xhigh' };
  const config = configSchema.parse({
    dataDir,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'app', name: 'Application', directory: projectDir, repositories: [] }],
    execution: {
      coordinator: coordProfile,
      worker: [workerProfile],
      nodes: {
        neo: {
          transport: 'ssh',
          sshTarget: 'neo',
          remoteHome: '/Users/an',
          remoteDataDir: '/Users/an/.agent-loop-remote',
          projectDirectories: { app: '/Users/an/IdeaProjects/app' },
          agy: { executable: '/Users/an/.local/bin/agy' },
        },
      },
      backends: {
        agy: {
          mcpHost: '0.0.0.0',
          mcpPublicHost: '192.168.4.5',
        },
      },
    },
  });

  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const localAgy = new CodexFake();
  const neoAgy = new CodexFake();
  const loop = new ControlPlaneRuntime(
    config,
    {
      github,
      feishu,
      backends: { codex, agy: localAgy },
      routes: { [executionRouteKey('agy', 'neo')]: neoAgy },
      remoteFiles: {
        ensureDirectory: async () => {},
        stageFile: async () => {},
      },
    },
    new ControlPlaneStore(dataDir),
  );
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  loop.projects.coordinatorTurnLimit = 2;
  await loop.collect();
  await loop.tick();

  const coordId = loop.store.projects.project('app')!.coordinatorTaskId;
  const firstThread = loop.store.actors.task(coordId).threadId!;
  assert.ok(firstThread);
  assert.equal(loop.store.actors.task(coordId).threadBackend, 'agy');
  assert.equal(loop.store.actors.task(coordId).threadNode, 'neo');

  neoAgy.complete(firstThread, null);
  await loop.tick();
  assert.equal(loop.store.actors.task(coordId).threadId, firstThread);
  assert.deepEqual(neoAgy.releasedThreads, []);

  await loop.receive({
    id: 'neo-turn-2',
    chatId: loop.store.actors.task(coordId).chatId!,
    chatType: 'group',
    senderId: 'owner',
    text: 'Second turn on remote route.',
    attachments: [],
    createdAt: Date.now(),
  });
  neoAgy.complete(firstThread, null);
  await loop.tick();

  const rotated = loop.store.actors.task(coordId);
  assert.equal(rotated.status, 'idle');
  assert.equal(rotated.threadId, null);
  assert.deepEqual(neoAgy.releasedThreads, [firstThread]);
  assert.deepEqual(localAgy.releasedThreads, []);
  assert.deepEqual(codex.releasedThreads, []);

  await loop.receive({
    id: 'neo-turn-3',
    chatId: rotated.chatId!,
    chatType: 'group',
    senderId: 'owner',
    text: 'New turn after rotation.',
    attachments: [],
    createdAt: Date.now(),
  });
  const secondThread = loop.store.actors.task(coordId).threadId!;
  assert.ok(secondThread && secondThread !== firstThread);
  neoAgy.complete(secondThread, null);
  await loop.tick();

  assert.equal(loop.store.actors.task(coordId).threadId, secondThread);
  assert.deepEqual(neoAgy.releasedThreads, [firstThread]);
  assert.deepEqual(localAgy.releasedThreads, []);
  assert.deepEqual(codex.releasedThreads, []);
});

test('transient releaseThread failure during coordinator rotation keeps rotation durable, records diagnostic, and retries on tick even after rebinding', async t => {
  const f = await fixture(t);
  f.loop.projects.coordinatorTurnLimit = 1;
  const coordinator = await f.initialize();
  const firstThread = coordinator.threadId!;
  assert.ok(firstThread);

  f.codex.releaseErrors.set(firstThread, new Error('transient session/close rpc timeout'));
  const sentBefore = f.feishu.sent.length;
  await f.idleCoordinator();

  const rotatedIdle = f.loop.store.actors.task(coordinator.id);
  assert.equal(rotatedIdle.status, 'idle');
  assert.equal(rotatedIdle.threadId, null);
  assert.equal(f.loop.store.actors.archivedThread(firstThread)?.actorId, coordinator.id);
  assert.equal(f.loop.store.actors.sessionGeneration(coordinator.id), 1);
  assert.deepEqual(f.codex.releasedThreads, []);
  assert.equal(f.feishu.sent.length, sentBefore, 'transient release failure must not emit failure notice');
  assert.ok(
    f.loop.store.diagnostics().some(entry =>
      entry.scope === coordinator.id && entry.message.includes('transient session/close rpc timeout')),
  );

  // Retry succeeds on subsequent tick while task.threadId is still null
  f.codex.releaseErrors.delete(firstThread);
  await f.loop.tick();
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);

  // Subsequent tick is idempotent and does not re-release
  await f.loop.tick();
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);

  // Trigger a second rotation with a transient failure, then rebind coordinator to a newer generation before retry
  await f.loop.receive(f.message('gen-2-turn', 'Trigger second generation.', coordinator.chatId!));
  const secondThread = f.loop.store.actors.task(coordinator.id).threadId!;
  assert.ok(secondThread && secondThread !== firstThread);

  f.codex.releaseErrors.set(secondThread, new Error('transient close error gen-2'));
  await f.idleCoordinator();
  assert.equal(f.loop.store.actors.task(coordinator.id).threadId, null);
  assert.equal(f.loop.store.actors.sessionGeneration(coordinator.id), 2);
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);
  assert.ok(
    f.loop.store.diagnostics().some(entry =>
      entry.scope === coordinator.id && entry.message.includes('transient close error gen-2')),
  );

  // New turn arrives and binds coordinator to generation 2's fresh thread BEFORE secondThread release succeeds
  await f.loop.receive(f.message('gen-3-turn', 'Bind newer generation thread.', coordinator.chatId!));
  const thirdThread = f.loop.store.actors.task(coordinator.id).threadId!;
  assert.ok(thirdThread && thirdThread !== secondThread && thirdThread !== firstThread);

  f.codex.releaseErrors.delete(secondThread);
  await f.loop.tick();
  assert.deepEqual(f.codex.releasedThreads, [firstThread, secondThread]);
  assert.equal(f.loop.store.actors.task(coordinator.id).threadId, thirdThread);
});

test('forced coordinator rotation on outdated toolContractVersion releases archived thread', async t => {
  const f = await fixture(t);
  const coordinator = await f.initialize();
  const firstThread = coordinator.threadId!;
  assert.ok(firstThread);

  await f.idleCoordinator();
  assert.equal(f.loop.store.actors.task(coordinator.id).threadId, firstThread);
  assert.deepEqual(f.codex.releasedThreads, []);

  f.loop.store.db.prepare('UPDATE actors SET tool_contract_version = ? WHERE id = ?')
    .run(CURRENT_TOOL_CONTRACT_VERSION - 1, coordinator.id);
  await f.loop.tick();

  const rotated = f.loop.store.actors.task(coordinator.id);
  assert.equal(rotated.status, 'idle');
  assert.equal(rotated.threadId, null);
  assert.equal(f.loop.store.actors.toolContractVersion(coordinator.id), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(f.loop.store.actors.archivedThread(firstThread)?.actorId, coordinator.id);
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);

  await f.loop.tick();
  assert.deepEqual(f.codex.releasedThreads, [firstThread]);
});
