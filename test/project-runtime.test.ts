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
import { sourceCommentSchema, taskSchema, type IncomingMessage, type PendingRequest, type Source } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { FeishuApiError, GroupCreationRejected, type ExecutionPort } from '../src/ports.js';
import { groupGeneration, retireTaskGroup, GroupManager } from '../src/control/group-manager.js';
import { agentMessageMaxChars, type ProjectAction, type ProjectToolCall } from '../src/tools.js';
import { projectStateSchema } from '../src/domain.js';
import type { ReasoningEffort } from '../src/execution.js';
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

async function nativeWorkerAction(f: Awaited<ReturnType<typeof fixture>>, taskId: string, action: ProjectAction) {
  const task = f.loop.store.actors.task(taskId);
  assert.ok(task.threadId && f.codex.projectHandler);
  const snapshot = f.codex.snapshot(task.threadId);
  assert.ok(snapshot.turnId);
  return f.codex.projectHandler({ threadId: task.threadId, turnId: snapshot.turnId,
    connectionEpoch: 'fake-epoch', callId: 'requestId' in action ? action.requestId : action.action, call: { tool: 'project_action', arguments: action } });
}

const dispatchReceipt = z.object({ taskId: z.string().min(1) });
const overviewSchema = z.object({
  id: z.string(), coordinatorTaskId: z.string(), version: z.number(),
  counts: z.object({ issues: z.number(), comments: z.number(), tasks: z.number(), records: z.number() }),
  members: projectStateSchema.shape.members,
  records: z.array(projectStateSchema.shape.records.element.extend({ truncated: z.boolean().optional() })),
  tasks: z.array(taskSchema.pick({ status: true, executionStatus: true, reason: true, chatId: true, threadId: true })
    .extend({ taskId: z.string(), role: z.enum(['coordinator', 'worker']) })),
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
  await f.dispatch('lazy-secondWorker', 'Verify independently.', { role: 'worker' });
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
  await assert.rejects(f.loop.projectAction(worker.id, { action: 'open_group', requestId: 'self-reuse', taskId: worker.id } as never));
  await assert.rejects(f.loop.projectAction(f.coordinator('docs').id, { action: 'open_group', requestId: 'foreign', taskId: worker.id } as never));
  await assert.rejects(f.loop.projectAction(f.coordinator().id, { action: 'open_group', requestId: 'self', taskId: f.coordinator().id } as never));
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
  coordinatorPromptPath?: string;
  appOverlayPath?: string;
  docsOverlayPath?: string;
  appInstructions?: string;
  docsInstructions?: string;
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
      ...(options.appOverlayPath ? { coordinatorPromptPath: options.appOverlayPath } : {}),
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
      ...(options.docsOverlayPath ? { coordinatorPromptPath: options.docsOverlayPath } : {}),
      repositories: [{ name: 'example/docs', criteria: { labelsAny: ['coordinate'], taskTypes: null } }],
    }] : []),
  ] }).projects;
  const config = configSchema.parse({ execution: testExecution, dataDir: root, feishu: { userOpenId: 'owner' },
    ...(options.coordinatorPromptPath ? { engineering: { coordinatorPromptPath: options.coordinatorPromptPath } } : {}),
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
    async status(callerId = coordinator().id) { return overviewSchema.parse(await loop.projectAction(callerId, { action: 'status' })); },
    async dispatch(requestId: string, prompt: string, extra: { issueId?: string; role?: 'worker'; callerId?: string } = {}) {
      const result = dispatchReceipt.parse(await loop.projectAction(extra.callerId ?? coordinator().id, {
        action: 'dispatch', execution: testExecution.worker, requestId, prompt, role: extra.role ?? 'worker', ...(extra.issueId ? { issueId: extra.issueId } : {}),
      }));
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
  assert.equal((await f.status()).counts.issues, matched.length);
});

test('dispatch is idempotent under concurrent requests and restart, rejects conflicts and carries generic worker guidance', async t => {
  const f = await fixture(t); f.github.sources = [projectIssue(12)];
  const coordinator = await f.initialize();
  const action: ProjectAction = { action: 'dispatch', execution: testExecution.worker, requestId: 'investigate-12', issueId: f.github.sources[0]!.id,
    role: 'worker', prompt: 'Investigate batch export. Deliver findings and acceptance criteria only. Do not edit business code or deploy.' };
  const [first, duplicate] = await Promise.all([f.loop.projectAction(coordinator.id, action), f.loop.projectAction(coordinator.id, action)]);
  assert.deepEqual(first, duplicate);
  const { taskId } = dispatchReceipt.parse(first);
  await f.loop.tick();
  const worker = f.loop.store.actors.task(taskId); assert.ok(worker.threadId);
  assert.deepEqual(f.state().members.find(member => member.taskId === taskId), { taskId, role: 'worker', issueId: f.github.sources[0]!.id });
  assert.equal(worker.source.kind, 'dispatch');
  if (worker.source.kind === 'dispatch') assert.equal(worker.source.prompt, action.prompt);
  const creation = f.codex.created.find(input => input.instructions.includes(action.prompt)); assert.ok(creation);
  assert.match(creation.instructions, /poteto-mode/);
  assert.ok(creation.instructions.includes(action.prompt));
  await assert.rejects(f.loop.projectAction(coordinator.id, { ...action, prompt: 'Different scope under the same request' }), /different|conflict|already/i);
  const secondWorker = await f.dispatch('verify-12', 'Independently verify the specified artifact. Do not change the author branch.', { role: 'worker' });
  assert.equal(f.state().members.find(member => member.taskId === secondWorker.id)?.role, 'worker');
  assert.notEqual(secondWorker.threadId, worker.threadId);
  const starts = f.codex.starts.length, groups = f.feishu.groups.size;
  await f.restart();
  assert.deepEqual(await f.loop.projectAction(coordinator.id, action), first);
  await f.loop.collect(); await f.loop.tick();
  assert.equal(f.loop.tasks().length, 3);
  assert.equal(f.codex.starts.length, starts);
  assert.equal(f.feishu.groups.size, groups);
});

test('a durable dispatch intent rejects changed retries after its result receipt is lost', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const action: ProjectAction = { action: 'dispatch', execution: testExecution.worker, requestId: 'lost-receipt', role: 'worker', prompt: 'Investigate the existing export contract only.' };
  t.mock.method(f.loop.store.projects, 'saveReceipt', () => { throw new Error('Simulated receipt write failure'); }, { times: 1 });
  await assert.rejects(f.loop.projectAction(coordinator.id, action), /Simulated receipt write failure/);
  const member = f.state().members.find(member => member.role === 'worker'); assert.ok(member);
  assert.equal(f.loop.store.projects.receipt('app', coordinator.id, action.requestId)?.status, 'intent');
  assert.equal(f.loop.store.actors.task(member.taskId).threadId, null);
  await f.restart();
  await assert.rejects(f.loop.projectAction(coordinator.id, { ...action, prompt: 'Expand the task to implementation and deployment.' }), /different|conflict|already/i);
  assert.deepEqual(dispatchReceipt.parse(await f.loop.projectAction(coordinator.id, action)), { taskId: member.taskId });
  await f.loop.tick();
  assert.equal(f.loop.tasks().length, 2);
  assert.equal(f.events(member.taskId, 'delegation').length, 1);
  assert.equal(f.events(member.taskId, 'delegation')[0]?.message.text, action.prompt);
  const threadId = f.loop.store.actors.task(member.taskId).threadId; assert.ok(threadId);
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
  const page = z.object({ items: z.array(sourceCommentSchema) }).parse(await f.loop.projectAction(f.coordinator().id, { action: 'status', section: 'comments' }));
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

test('Feature dispatch uses the supplied scope without business authorization fields', async t => {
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

test('CAS records reject stale writers and preserve immutable decisions, authors and versions across restart', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('record-author', 'Investigate the acceptance contract.');
  const first: ProjectAction = { action: 'record', requestId: 'decision-1', key: 'export-scope', text: 'Owner confirmed selected rows only.', expectedVersion: 0 };
  const result = await f.loop.projectAction(f.coordinator().id, first);
  assert.deepEqual(await f.loop.projectAction(f.coordinator().id, first), result);
  const changes = await Promise.allSettled([
    f.loop.projectAction(f.coordinator().id, { action: 'record', requestId: 'decision-2', key: 'export-scope', text: 'Owner revised scope to all rows.', expectedVersion: 1 }),
    f.loop.projectAction(worker.id, { action: 'record', requestId: 'concurrent-evidence', key: 'evidence', text: 'Observed selected-row behavior.', expectedVersion: 1 }),
  ]);
  assert.equal(changes.filter(change => change.status === 'fulfilled').length, 1);
  assert.equal(changes.filter(change => change.status === 'rejected').length, 1);
  const history = f.state().records;
  assert.equal(history.length, 2); assert.deepEqual(history.map(record => record.version), [1, 2]);
  assert.equal(history[0]?.text, first.text); assert.equal(history[0]?.authorTaskId, f.coordinator().id);
  await assert.rejects(f.loop.projectAction(worker.id, { action: 'record', requestId: 'stale-write', key: 'export-scope', text: 'Unconfirmed assumption.', expectedVersion: 0 }), /version|conflict/i);
  await f.restart();
  assert.deepEqual(f.state().records, history);
  assert.ok(f.loop.projects.context(f.coordinator().id).includes(history[1]!.text));
  assert.ok(f.codex.instructionUpdates.every(update => !update.instructions.includes(history[1]!.text)));
  assert.deepEqual(await f.loop.projectAction(f.coordinator().id, first), result);
  const firstPage = z.object({ items: projectStateSchema.shape.records, nextOffset: z.number().nullable() })
    .parse(await f.loop.projectAction(f.coordinator().id, { action: 'status', section: 'records', offset: 0, limit: 1 }));
  assert.deepEqual(firstPage.items, [history[0]]); assert.equal(firstPage.nextOffset, 1);
  const secondPage = z.object({ items: projectStateSchema.shape.records, nextOffset: z.number().nullable() })
    .parse(await f.loop.projectAction(f.coordinator().id, { action: 'status', section: 'records', offset: 1, limit: 1 }));
  assert.deepEqual(secondPage.items, [history[1]]); assert.equal(secondPage.nextOffset, null);
  assert.equal((await f.status()).version, 2);
});

test('status bounds its overview while paginated Issue and record history retain complete source evidence', async t => {
  const f = await fixture(t);
  f.github.sources = Array.from({ length: 25 }, (_, index) => projectIssue(index + 30));
  const coordinator = await f.initialize();
  await f.loop.projectAction(coordinator.id, { action: 'record', requestId: 'initial-scope', key: 'scope', text: 'Initial confirmed scope.', expectedVersion: 0 });
  const text = 'Confirmed scope and evidence from the owner. '.repeat(200);
  await f.loop.projectAction(coordinator.id, { action: 'record', requestId: 'updated-scope', key: 'scope', text, expectedVersion: 1 });
  const overview = overviewSchema.extend({ issues: z.array(z.object({ id: z.string() })) })
    .parse(await f.loop.projectAction(coordinator.id, { action: 'status', limit: 2 }));
  assert.equal(overview.counts.issues, 25); assert.equal(overview.issues.length, 2); assert.equal(overview.nextOffset, 2);
  assert.equal(overview.counts.records, 2); assert.equal(overview.records.length, 1);
  assert.equal(overview.records[0]?.requestId, 'updated-scope');
  assert.equal(overview.records[0]?.truncated, true);
  assert.ok(overview.records[0]?.text && text.startsWith(overview.records[0].text) && overview.records[0].text.length < text.length);
  const issues = z.object({ items: projectStateSchema.shape.issues, nextOffset: z.number().nullable() })
    .parse(await f.loop.projectAction(coordinator.id, { action: 'status', section: 'issues', offset: 2, limit: 100 }));
  assert.deepEqual(issues.items, f.github.sources.slice(2)); assert.equal(issues.nextOffset, null);
  const records = z.object({ items: projectStateSchema.shape.records })
    .parse(await f.loop.projectAction(coordinator.id, { action: 'status', section: 'records', limit: 100 }));
  assert.equal(records.items.length, 2); assert.equal(records.items[0]?.text, 'Initial confirmed scope.');
  assert.equal(records.items[1]?.text, text);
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
  const action: ProjectAction = { action: 'dispatch', execution: testExecution.worker, requestId: 'before-restart', role: 'worker', prompt: 'Investigate without changing source.' };
  const receipt = dispatchReceipt.parse(await f.loop.projectAction(f.coordinator().id, action));
  assert.equal(f.loop.store.actors.task(receipt.taskId).threadId, null);
  f.codex.loseInputAck = true;
  await f.restart();
  const worker = f.loop.store.actors.task(receipt.taskId); assert.ok(worker.threadId);
  assert.equal(f.events(worker.id, 'delegation')[0]?.status, 'uncertain');
  const starts = f.codex.starts.filter(input => input.threadId === worker.threadId).length; assert.equal(starts, 1);
  await f.restart(); await f.loop.projectAction(f.coordinator().id, action); await f.loop.tick();
  assert.equal(f.events(worker.id, 'delegation')[0]?.status, 'delivered');
  assert.equal(f.codex.starts.filter(input => input.threadId === worker.threadId).length, starts);
  assert.equal(f.loop.tasks().length, 2); assert.equal(f.feishu.groups.size, 1);
});

test('project and role permissions reject cross-project messages, foreign Issues and Worker dispatch or closeout', async t => {
  const f = await fixture(t, { secondProject: true });
  const appIssue = projectIssue(21), docsIssue = projectIssue(22, 'example/docs'); f.github.sources = [appIssue, docsIssue];
  await f.initialize();
  const app = f.coordinator(), docs = f.coordinator('docs');
  const worker = await f.dispatch('app-worker', 'Investigate application export.', { issueId: appIssue.id });
  const foreign = await f.dispatch('docs-worker', 'Investigate documentation.', { callerId: docs.id, issueId: docsIssue.id });
  const before = f.loop.store.mailbox.inputs(foreign.id).length;
  const forbidden: { caller: string; action: ProjectAction }[] = [
    { caller: app.id, action: { action: 'dispatch', execution: testExecution.worker, requestId: 'foreign-issue', issueId: docsIssue.id, role: 'worker', prompt: 'Take over another project.' } },
    { caller: worker.id, action: { action: 'dispatch', execution: testExecution.worker, requestId: 'worker-dispatch', role: 'worker', prompt: 'Spawn a peer.' } },
    { caller: worker.id, action: { action: 'complete_task', requestId: 'worker-complete', taskId: worker.id, outcome: 'delivered', summary: 'Self close.', deliveryReferences: [] } },
  ];
  for (const attempt of forbidden) await assert.rejects(f.loop.projectAction(attempt.caller, attempt.action));
  const appStatus = await f.status(worker.id);
  assert.equal(appStatus.id, 'app'); assert.ok(appStatus.tasks.every(task => task.taskId !== foreign.id && task.taskId !== docs.id));
  assert.equal(f.loop.store.mailbox.inputs(foreign.id).length, before); assert.equal(f.loop.tasks().length, 4);
  await assert.rejects(f.loop.projectAction('unassociated-task-id', { action: 'status' }), /project|bound/i);
});

test('a final investigation reply stays local and an explicit report wakes the coordinator', async t => {
  const f = await fixture(t); const source = projectIssue(23); f.github.sources = [source]; await f.initialize();
  const worker = await f.dispatch('investigate-only', 'Investigate the regression. Deliver an investigation report; implementation and verification remain required.', { issueId: source.id });
  await f.idleCoordinator();
  const result = 'Investigation is complete. docs/findings.md contains the root cause. No implementation, PR or verification has been delivered.';
  f.codex.complete(worker.threadId!, result);
  await f.loop.tick(); await f.loop.tick();
  const status = await f.status(); const observed = status.tasks.find(task => task.taskId === worker.id); assert.ok(observed);
  assert.equal(observed.status, 'idle'); assert.equal(observed.executionStatus, 'completed');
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

test('task record sentinels stay out of unrelated instructions and every status section', async t => {
  const f = await fixture(t); await f.initialize();
  const privateIssue = projectIssue(91, 'example/frontend', { title: 'A_PRIVATE_ISSUE_TITLE', body: 'A_PRIVATE_ISSUE_BODY' });
  f.loop.store.projects.issue('app', privateIssue);
  f.loop.store.projects.comment('app', sourceCommentSchema.parse({ id: 'private-comment', sourceId: privateIssue.id,
    url: 'https://example.test/comment', author: 'owner', body: 'A_PRIVATE_COMMENT_BODY', createdAt: '2026-11-14T01:00:00Z', updatedAt: '2026-11-14T01:00:00Z' }));
  const a = await f.dispatch('private-a', 'Task A.', { issueId: privateIssue.id });
  const b = await f.dispatch('private-b', 'Task B.');
  const secondWorker = await f.dispatch('private-secondWorker', 'Verify selected evidence.', { role: 'worker' });
  const before = f.loop.projects.instructions(b.id);
  await f.loop.projectAction(a.id, { action: 'record', requestId: 'a-private', key: 'requirements', text: 'A_PRIVATE_RECORD_SENTINEL', expectedVersion: 0 });
  assert.equal(f.loop.projects.instructions(b.id), before);
  const saved = f.loop.store.actors.task(a.id);
  saved.reason = 'A_PRIVATE_REASON_SENTINEL';
  saved.requests = [{ id: 'private-question', threadId: a.threadId!, turnId: a.turnId!, kind: 'question',
    prompt: 'A_PRIVATE_PROMPT_SENTINEL', method: 'item/tool/requestUserInput', payload: {}, isBlocking: true, connectionEpoch: 'scope-test' }];
  f.loop.store.actors.saveTask(saved);
  f.loop.store.outbox.enqueue(a.id, 'A_PRIVATE_OUTPUT_SENTINEL', 'private-output');
  for (const caller of [b, secondWorker]) {
    for (const section of ['overview', 'records', 'tasks', 'issues', 'comments', 'messages', 'business_tasks'] as const) {
      const response = await f.loop.projectAction(caller.id, { action: 'status', section, limit: 1 });
      assert.doesNotMatch(JSON.stringify(response), /A_PRIVATE_/, `${caller.id} ${section}`);
    }
  }
  assert.match(JSON.stringify(await f.loop.projectAction(a.id, { action: 'status', section: 'records' })), /A_PRIVATE_RECORD_SENTINEL/);
  assert.match(JSON.stringify(await f.loop.projectAction(f.coordinator().id, { action: 'status', section: 'tasks' })), /A_PRIVATE_PROMPT_SENTINEL/);
});

test('record acknowledgements sanitize both new writes and legacy full-state receipt replays', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.dispatch('receipt-a', 'Task A.');
  const b = await f.dispatch('receipt-b', 'Task B.');
  await f.loop.projectAction(a.id, { action: 'record', requestId: 'receipt-private', key: 'private', text: 'RECEIPT_PRIVATE_SENTINEL', expectedVersion: 0 });
  const action: ProjectAction = { action: 'record', requestId: 'receipt-b-write', key: 'own', text: 'Own evidence.', expectedVersion: 1 };
  const response = await f.loop.projectAction(b.id, action);
  assert.doesNotMatch(JSON.stringify(response), /RECEIPT_PRIVATE_SENTINEL/);
  assert.deepEqual(Object.keys(z.object({ accepted: z.literal(true), requestId: z.string(), key: z.string(), version: z.number() }).parse(response)).sort(), ['accepted', 'key', 'requestId', 'version']);
  const savedReceipt = f.loop.store.projects.receipt('app', b.id, action.requestId);
  assert.ok(savedReceipt);
  f.loop.store.db.prepare('UPDATE action_receipts SET result_json = ? WHERE project_id = ? AND caller_actor_id = ? AND request_id = ?')
    .run(JSON.stringify(f.state()), 'app', b.id, action.requestId);
  const historical = f.loop.store.projects.receipt('app', b.id, action.requestId);
  const replay = await f.loop.projectAction(b.id, action);
  assert.deepEqual(replay, response);
  assert.deepEqual(f.loop.store.projects.receipt('app', b.id, action.requestId), historical);
});


test('scoped records retain same-key identities, caller defaults and explicit coordinator routing after restart', async t => {
  const f = await fixture(t, { secondProject: true }); await f.initialize();
  const a = await f.dispatch('scope-a', 'Task A.');
  const b = await f.dispatch('scope-b', 'Task B.');
  const secondWorker = await f.dispatch('scope-v', 'Verify selected evidence.', { role: 'worker' });
  const record = (callerId: string, requestId: string, text: string, scope?: Extract<ProjectAction, { action: 'record' }>['scope']) =>
    f.loop.projectAction(callerId, { action: 'record', requestId, key: 'same-key', text, expectedVersion: f.state().version, ...(scope ? { scope } : {}) });
  await record(a.id, 'a', 'A_ONLY');
  await record(b.id, 'b', 'B_ONLY');
  await record(secondWorker.id, 'v', 'VERIFIER_ONLY');
  await record(f.coordinator().id, 'coord', 'COORDINATOR_ONLY');
  await record(f.coordinator().id, 'shared', 'PROJECT_SHARED', { kind: 'project' });
  await record(f.coordinator().id, 'routed', 'SELECTED_A_EVIDENCE', { kind: 'task', taskId: secondWorker.id });
  for (const scope of [{ kind: 'project' }, { kind: 'coordinator' }] as const)
    await assert.rejects(record(b.id, `forbidden-${scope.kind}`, 'FORBIDDEN', scope), z.ZodError);
  await assert.rejects(record(b.id, 'forbidden-task', 'FORBIDDEN', { kind: 'task', taskId: a.id }), /Only the coordinator/);
  await assert.rejects(record(f.coordinator().id, 'foreign', 'FORBIDDEN', { kind: 'task', taskId: f.coordinator('docs').id }), /does not belong/);
  await assert.rejects(record(f.coordinator().id, 'missing', 'FORBIDDEN', { kind: 'task', taskId: 'missing' }), /does not belong/);
  const all = await f.status();
  assert.equal(all.records.length, 5);
  await record(f.coordinator().id, 'coordinator-task', 'COORDINATOR_TASK_TARGET', { kind: 'task', taskId: f.coordinator().id });
  assert.match(f.loop.projects.context(f.coordinator().id), /COORDINATOR_TASK_TARGET/);
  assert.doesNotMatch(f.loop.projects.context(a.id), /COORDINATOR_TASK_TARGET/);
  assert.ok(f.loop.projects.context(a.id).includes('A_ONLY'));
  assert.doesNotMatch(f.loop.projects.context(a.id), /B_ONLY|COORDINATOR_ONLY|SELECTED_A_EVIDENCE|VERIFIER_ONLY/);
  assert.match(f.loop.projects.context(secondWorker.id), /SELECTED_A_EVIDENCE/);
  assert.doesNotMatch(f.loop.projects.context(f.coordinator().id), /A_ONLY|B_ONLY|SELECTED_A_EVIDENCE|VERIFIER_ONLY/);
  assert.doesNotMatch(f.loop.projects.context(f.coordinator('docs').id), /PROJECT_SHARED/);
  const page = z.object({ counts: z.object({ records: z.number() }), items: projectStateSchema.shape.records, nextOffset: z.number().nullable() });
  const first = page.parse(await f.loop.projectAction(a.id, { action: 'status', section: 'records', limit: 1 }));
  const second = page.parse(await f.loop.projectAction(a.id, { action: 'status', section: 'records', limit: 1, offset: 1 }));
  assert.equal(first.counts.records, 2); assert.equal(first.items[0]?.text, 'A_ONLY'); assert.equal(first.nextOffset, 1);
  assert.equal(second.items[0]?.text, 'PROJECT_SHARED'); assert.equal(second.nextOffset, null);
  const before = f.state(); const context = f.loop.projects.context(a.id);
  await f.restart();
  assert.deepEqual(f.state(), before); assert.equal(f.loop.projects.context(a.id), context);
  await assert.rejects(f.loop.projectAction(a.id, { action: 'record', requestId: 'a', key: 'same-key', text: 'A_ONLY', expectedVersion: 0, scope: { kind: 'task', taskId: a.id } }), /different content/);
  await assert.rejects(f.loop.projectAction(f.coordinator().id, { action: 'record', requestId: 'coord', key: 'same-key', text: 'COORDINATOR_ONLY', expectedVersion: 3, scope: { kind: 'project' } }), /different content/);
});

test('record writes enqueue no turn and actual inputs receive only current task context', async t => {
  const f = await fixture(t); await f.initialize();
  const a = await f.dispatch('context-a', 'Task A.'); const b = await f.dispatch('context-b', 'Task B.');
  const beforeB = f.loop.projects.context(b.id);
  const starts = f.codex.starts.length, steers = f.codex.steers.length;
  const instructions = f.loop.projects.instructions(b.id);
  await f.loop.projectAction(a.id, { action: 'record', requestId: 'context-write', key: 'scope', text: 'A_DYNAMIC_RECORD', expectedVersion: 0 });
  await f.loop.tick();
  assert.equal(f.codex.starts.length, starts); assert.equal(f.codex.steers.length, steers);
  assert.equal(f.loop.projects.context(b.id), beforeB);
  assert.equal(f.loop.projects.instructions(b.id), instructions);
  const inputA = await f.sendDirectWorker(a.id, 'context-input-a', 'Continue A.');
  const inputB = await f.sendDirectWorker(b.id, 'context-input-b', 'Continue B.');
  assert.match(f.codex.steers.find(input => input.deliveryId === inputA.inputId)?.additionalContext ?? '', /A_DYNAMIC_RECORD/);
  assert.equal(f.codex.steers.find(input => input.deliveryId === inputB.inputId)?.additionalContext, beforeB);
  assert.ok(f.codex.instructionUpdates.every(update => !update.instructions.includes('A_DYNAMIC_RECORD')));
  await f.loop.projectAction(f.coordinator().id, { action: 'record', requestId: 'shared-context', key: 'rule', text: 'SHARED_DYNAMIC_RULE', expectedVersion: 1, scope: { kind: 'project' } });
  f.codex.complete(a.threadId!, null); await f.loop.tick();
  const nextTurn = await f.sendDirectWorker(a.id, 'context-new-turn', 'Next task input.');
  const started = f.codex.starts.find(input => input.deliveryId === nextTurn.inputId);
  assert.match(started?.additionalContext ?? '', /A_DYNAMIC_RECORD/);
  assert.match(started?.additionalContext ?? '', /SHARED_DYNAMIC_RULE/);
  assert.doesNotMatch(JSON.stringify(started?.input), /DYNAMIC_RECORD|DYNAMIC_RULE/);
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
    const worker = await f.dispatch('local-final', 'Discuss the current findings.', { role: 'worker' });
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
  const secondWorker = await f.dispatch('quiet-secondWorker', 'Wait for verification input.', { role: 'worker' });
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

test('current reporting and event guidance reaches new and resumed Worker, secondWorker and coordinator Threads', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('guidance-worker', 'Discuss scope.');
  const secondWorker = await f.dispatch('guidance-secondWorker', 'Verify the result.', { role: 'worker' });
  const assertWorkerGuidance = (instructions: string) => {
    for (const requirement of ['send_agent_message', 'Coordinator taskId:', 'requestId'])
      assert.ok(instructions.includes(requirement), requirement);
    assert.ok(!instructions.includes('send_group_message'), 'Worker instructions must not mention send_group_message');
    assert.ok(!instructions.includes('open_group'), 'Worker instructions must not mention open_group');
    assert.ok(!instructions.includes('Worker reports to the coordinator require an explicit request'));
  };
  for (const role of ['worker', 'worker']) {
    const created = f.codex.created.find(input => input.instructions.includes(`Project role: ${role}.`)); assert.ok(created);
    assertWorkerGuidance(created.instructions);
  }
  assert.ok(f.codex.created[0]?.instructions.includes('send_group_message'));
  assert.ok(!f.codex.created[0]?.instructions.includes('open_group'));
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
  const page = z.object({ items: z.array(z.unknown()) }).parse(await f.loop.projectAction(coordinator.id, { action: 'status', section: 'messages' }));
  assert.ok(JSON.stringify(page).includes(owner.id));
  assert.ok(!JSON.stringify(page).includes(foreign.id));
});

test('open_group is rejected for both roles and send_group_message is rejected for Workers', async t => {
  const f = await fixture(t); await f.initialize();
  const worker = await f.dispatch('retired-tools-worker', 'Stay group-less.');
  const openAction = { action: 'open_group', requestId: 'self-open', taskId: worker.id } as never;
  await assert.rejects(nativeWorkerAction(f, worker.id, openAction));
  await assert.rejects(f.loop.projectAction(f.coordinator().id, { action: 'open_group', requestId: 'coord-open', taskId: worker.id } as never));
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
  const { taskId } = dispatchReceipt.parse(await f.loop.projectAction(coordinator.id,
    { action: 'dispatch', execution: testExecution.worker, requestId: 'immediate-dispatch', role: 'worker', prompt }));
  const receipt = agentReceipt.parse(await nativeMessage(f, coordinator.id,
    { tool: 'send_agent_message', arguments: { requestId: 'immediate-message', taskId, text: 'Check the second file too.' } }));
  await eventually(() => assert.equal(f.loop.store.mailbox.input(taskId, receipt.inputId)?.status, 'delivered'));
  const worker = f.loop.store.actors.task(taskId); assert.ok(worker.threadId);
  const creation = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${taskId}.`)); assert.ok(creation);
  assert.ok(creation.instructions.includes(prompt));
  assert.match(creation.instructions, /send_agent_message/);
  assert.doesNotMatch(creation.instructions, /send_group_message|open_group/);
  assert.equal(f.codex.starts.filter(entry => entry.threadId === worker.threadId).length, 1);
});

test('agent-message deliveries omit unchanged runtime instructions and inject updates only once when instructions change', async t => {
  const f = await fixture(t); const coordinator = await f.initialize();
  const { taskId: workerId } = dispatchReceipt.parse(await f.loop.projectAction(coordinator.id,
    { action: 'dispatch', execution: testExecution.worker, requestId: 'dedup-dispatch', role: 'worker', prompt: 'Deliver concise evidence only.' }));
  await f.loop.tick();
  const worker = f.loop.store.actors.task(workerId); assert.ok(worker.threadId);
  const coordThread = coordinator.threadId!;
  const hasFullInstructions = (input: unknown) => JSON.stringify(input).includes('Execution environment:');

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
  const { taskId: workerId } = dispatchReceipt.parse(await f.loop.projectAction(coordinator.id,
    { action: 'dispatch', execution: testExecution.worker, requestId: 'quiet-dispatch', role: 'worker', prompt: 'Investigate silently until deliverable.' }));
  await f.loop.tick();
  const coordCreation = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${coordinator.id}.`));
  const workerCreation = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${workerId}.`));
  assert.ok(coordCreation && workerCreation);
  assert.match(workerCreation.instructions, /不要为“已收到\/已接手”.*常规阶段性过程进展/);
  assert.match(coordCreation.instructions, /不要仅回复“收到”或催问无阻塞的常规进展/);
  assert.match(workerCreation.instructions, /not routine progress or bare acknowledgements/);
  assert.match(coordCreation.instructions, /not routine progress or bare acknowledgements/);
});

test('custom engineering.coordinatorPromptPath applies only to coordinators while workers keep built-in worker.md', async t => {
  const promptDir = await mkdtemp(join(tmpdir(), 'agent-loop-custom-coord-'));
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const customPromptPath = join(promptDir, 'coordinator-custom.md');
  await writeFile(customPromptPath, 'CUSTOM_COORDINATOR_GLOBAL_POLICY\nDelegate concrete work to one Worker.');

  const f = await fixture(t, { coordinatorPromptPath: customPromptPath });
  const coordinator = await f.initialize();
  const worker = await f.dispatch('custom-coord-worker', 'Fix the isolated bug end to end.');

  const coordCreation = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${coordinator.id}.`));
  const workerCreation = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${worker.id}.`));
  assert.ok(coordCreation && workerCreation);
  const builtInCoordinator = await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8');
  const builtInWorker = await readFile(new URL('../prompts/worker.md', import.meta.url), 'utf8');

  assert.ok(coordCreation.instructions.includes('CUSTOM_COORDINATOR_GLOBAL_POLICY'));
  assert.equal(coordCreation.instructions.includes(builtInCoordinator), false);
  assert.ok(workerCreation.instructions.includes(builtInWorker));
  assert.equal(workerCreation.instructions.includes('CUSTOM_COORDINATOR_GLOBAL_POLICY'), false);
});

test('coordinator prompt file edits, hot-switched paths, and fallback to default deliver updated instructions on next wakeup', async t => {
  const promptDir = await mkdtemp(join(tmpdir(), 'agent-loop-coord-hotreload-'));
  const canonicalPromptDir = await realpath(promptDir);
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const promptA = join(canonicalPromptDir, 'coord-a.md');
  const promptB = join(canonicalPromptDir, 'coord-b.md');
  const configFile = join(canonicalPromptDir, 'config.json');
  await writeFile(promptA, 'CUSTOM_COORD_PROMPT_A_V1');
  await writeFile(promptB, 'CUSTOM_COORD_PROMPT_B_V1');

  const f = await fixture(t, { coordinatorPromptPath: promptA });
  const writeWatchedConfig = (coordinatorPromptPath?: string) => writeFile(configFile, JSON.stringify({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    ...(coordinatorPromptPath ? { engineering: { coordinatorPromptPath } } : {}),
  }));
  await writeWatchedConfig('./coord-a.md');
  const watcherErrors: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configFile, f.config, error => watcherErrors.push(error));
  watcher.start(); t.after(() => watcher.close());

  const coordinator = await f.initialize();
  const hash1 = f.loop.store.actors.deliveredInstructionsHash(coordinator.id);
  assert.ok(hash1);
  assert.ok((f.codex.created[0]?.instructions ?? '').includes('CUSTOM_COORD_PROMPT_A_V1'));

  const wakeCoordinator = async (id: string, text: string) => {
    await f.idleCoordinator();
    await f.loop.receive(f.message(id, text, coordinator.chatId!));
    const started = f.codex.starts.find(entry => entry.deliveryId === id);
    assert.ok(started);
    return started;
  };

  const inputText = (input: { kind: string; text?: string }[]) => input.map(item => item.kind === 'text' ? (item.text ?? '') : '').join('\n');

  await writeFile(promptA, 'CUSTOM_COORD_PROMPT_A_V2');
  const turnV2 = await wakeCoordinator('wake-v2', 'Check status after in-place prompt edit.');
  assert.ok(inputText(turnV2.input).includes('CUSTOM_COORD_PROMPT_A_V2'));
  assert.equal(f.codex.instructionUpdates.at(-1)?.instructions.includes('CUSTOM_COORD_PROMPT_A_V2'), true);
  const hash2 = f.loop.store.actors.deliveredInstructionsHash(coordinator.id);
  assert.ok(hash2 && hash2 !== hash1);

  const turnV2Repeat = await wakeCoordinator('wake-v2-repeat', 'No prompt change this turn.');
  assert.equal(inputText(turnV2Repeat.input).includes('CUSTOM_COORD_PROMPT_A_V2'), false);
  assert.equal(f.loop.store.actors.deliveredInstructionsHash(coordinator.id), hash2);

  await writeWatchedConfig('./coord-b.md');
  await eventually(() => assert.equal(f.config.engineering?.coordinatorPromptPath, promptB));
  const turnB = await wakeCoordinator('wake-b', 'Check status after hot-switching path.');
  assert.ok(inputText(turnB.input).includes('CUSTOM_COORD_PROMPT_B_V1'));
  assert.equal(f.codex.instructionUpdates.at(-1)?.instructions.includes('CUSTOM_COORD_PROMPT_B_V1'), true);
  const hash3 = f.loop.store.actors.deliveredInstructionsHash(coordinator.id);
  assert.ok(hash3 && hash3 !== hash2);

  await writeWatchedConfig(undefined);
  await eventually(() => assert.equal(f.config.engineering?.coordinatorPromptPath, undefined));
  const turnDefault = await wakeCoordinator('wake-default', 'Check status after removing custom path.');
  const builtInCoordinator = await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8');
  assert.ok(inputText(turnDefault.input).includes(builtInCoordinator));
  assert.equal(inputText(turnDefault.input).includes('CUSTOM_COORD_PROMPT_B_V1'), false);
  assert.equal(f.codex.instructionUpdates.at(-1)?.instructions.includes(builtInCoordinator), true);
  const hash4 = f.loop.store.actors.deliveredInstructionsHash(coordinator.id);
  assert.ok(hash4 && hash4 !== hash3);
  assert.deepEqual(watcherErrors, []);
});

test('layered coordinator prompt composition appends project overlay with explicit precedence, stable prefix order, and Worker isolation', async t => {
  const promptDir = await mkdtemp(join(tmpdir(), 'agent-loop-layered-prompts-'));
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const basePath = join(promptDir, 'base.md');
  const appOverlayPath = join(promptDir, 'app-overlay.md');
  const docsOverlayPath = join(promptDir, 'docs-overlay.md');
  await writeFile(basePath, 'GLOBAL_COORDINATOR_BASE_SENTINEL\nGlobal base discipline.');
  await writeFile(appOverlayPath, 'APP_PROJECT_OVERLAY_SENTINEL\nApp-only coordinator workflow.');
  await writeFile(docsOverlayPath, 'DOCS_PROJECT_OVERLAY_SENTINEL\nDocs-only coordinator workflow.');

  const f = await fixture(t, {
    secondProject: true,
    coordinatorPromptPath: basePath,
    appOverlayPath,
    docsOverlayPath,
    appInstructions: 'APP_SHARED_CONTEXT_SENTINEL',
    docsInstructions: 'DOCS_SHARED_CONTEXT_SENTINEL',
  });
  await f.initialize();
  const appCoord = f.coordinator('app');
  const docsCoord = f.coordinator('docs');
  const appWorker = await f.dispatch('layered-worker', 'Implement feature within app.', { callerId: appCoord.id });

  const appCoordCreated = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${appCoord.id}.`));
  const docsCoordCreated = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${docsCoord.id}.`));
  const appWorkerCreated = f.codex.created.find(entry => entry.instructions.includes(`Your taskId: ${appWorker.id}.`));
  assert.ok(appCoordCreated && docsCoordCreated && appWorkerCreated);

  // 1. Append semantics & explicit precedence declaration (global base always wins)
  assert.ok(appCoordCreated.instructions.includes('GLOBAL_COORDINATOR_BASE_SENTINEL'));
  assert.ok(appCoordCreated.instructions.includes('APP_PROJECT_OVERLAY_SENTINEL'));
  assert.equal(appCoordCreated.instructions.includes('DOCS_PROJECT_OVERLAY_SENTINEL'), false);
  assert.match(appCoordCreated.instructions, /append-only/i);
  assert.match(appCoordCreated.instructions, /global base prompt ALWAYS takes precedence/);

  // 2. Stable prefix order: Global Base -> Project Overlay -> Project Shared Context -> Runtime Environment
  const idxBase = appCoordCreated.instructions.indexOf('GLOBAL_COORDINATOR_BASE_SENTINEL');
  const idxContract = appCoordCreated.instructions.indexOf('Platform coordination contract');
  const idxOverlayHeader = appCoordCreated.instructions.indexOf('Project coordinator overlay');
  const idxOverlay = appCoordCreated.instructions.indexOf('APP_PROJECT_OVERLAY_SENTINEL');
  const idxSharedHeader = appCoordCreated.instructions.indexOf('Project shared context');
  const idxShared = appCoordCreated.instructions.indexOf('APP_SHARED_CONTEXT_SENTINEL');
  const idxRole = appCoordCreated.instructions.indexOf('Project role: coordinator.');
  const idxEnv = appCoordCreated.instructions.indexOf('Execution environment:');
  assert.ok(idxBase >= 0 && idxBase < idxContract && idxContract < idxOverlayHeader
    && idxOverlayHeader < idxOverlay && idxOverlay < idxSharedHeader
    && idxSharedHeader < idxShared && idxShared < idxRole && idxRole < idxEnv);

  // 3. Cross-project shared stable prefix (byte-for-byte identical global base across coordinators)
  assert.equal(
    appCoordCreated.instructions.slice(0, idxOverlayHeader),
    docsCoordCreated.instructions.slice(0, docsCoordCreated.instructions.indexOf('Project coordinator overlay')),
  );

  // 4. Scoped Instructions isolation: project coordinator overlay never leaks to Workers, while shared context does
  assert.equal(appWorkerCreated.instructions.includes('GLOBAL_COORDINATOR_BASE_SENTINEL'), false);
  assert.equal(appWorkerCreated.instructions.includes('APP_PROJECT_OVERLAY_SENTINEL'), false);
  assert.equal(appWorkerCreated.instructions.includes('DOCS_PROJECT_OVERLAY_SENTINEL'), false);
  assert.ok(appWorkerCreated.instructions.includes('APP_SHARED_CONTEXT_SENTINEL'));

  // 5. Diagnostic hash matches actual runtime delivered instructions hash byte-for-byte
  const diag = await inspectCoordinatorPrompts(f.config, f.loop.store);
  const diagApp = diag.coordinators.find(item => item.projectId === 'app');
  const diagDocs = diag.coordinators.find(item => item.projectId === 'docs');
  assert.ok(diagApp && diagDocs);
  assert.equal(diagApp.effectiveInstructionsHash, f.loop.store.actors.deliveredInstructionsHash(appCoord.id));
  assert.equal(diagDocs.effectiveInstructionsHash, f.loop.store.actors.deliveredInstructionsHash(docsCoord.id));
  assert.equal(diagApp.pendingRefresh, false);
  assert.equal(diagDocs.pendingRefresh, false);
});

test('content-hash drift detection refreshes only the affected coordinator on overlay edits and all active coordinators on base edits', async t => {
  const promptDir = await mkdtemp(join(tmpdir(), 'agent-loop-drift-isolation-'));
  const canonicalDir = await realpath(promptDir);
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const basePath = join(canonicalDir, 'base.md');
  const appOverlayPath = join(canonicalDir, 'app-overlay.md');
  const docsOverlayPath = join(canonicalDir, 'docs-overlay.md');
  await writeFile(basePath, 'GLOBAL_BASE_V1');
  await writeFile(appOverlayPath, 'APP_OVERLAY_V1');
  await writeFile(docsOverlayPath, 'DOCS_OVERLAY_V1');

  const f = await fixture(t, {
    secondProject: true,
    coordinatorPromptPath: basePath,
    appOverlayPath,
    docsOverlayPath,
  });
  await f.initialize();
  const appCoord = f.coordinator('app');
  const docsCoord = f.coordinator('docs');
  const appWorker = await f.dispatch('drift-worker', 'Keep working independently.', { callerId: appCoord.id });

  const hashOf = (taskId: string) => f.loop.store.actors.deliveredInstructionsHash(taskId);
  const inputText = (input: { kind: string; text?: string }[]) => input.map(item => item.kind === 'text' ? (item.text ?? '') : '').join('\n');
  const wake = async (taskId: string, deliveryId: string, text: string) => {
    const task = f.loop.store.actors.task(taskId);
    f.codex.complete(task.threadId!, null);
    await f.loop.tick();
    let expectedDeliveryId = deliveryId;
    if (task.chatId) {
      await f.loop.receive(f.message(deliveryId, text, task.chatId));
    } else {
      const sent = await f.sendDirectWorker(taskId, deliveryId, text);
      expectedDeliveryId = sent.inputId;
    }
    const started = f.codex.starts.find(entry => entry.deliveryId === expectedDeliveryId);
    assert.ok(started);
    return started;
  };

  const appHash1 = hashOf(appCoord.id);
  const docsHash1 = hashOf(docsCoord.id);
  const workerHash1 = hashOf(appWorker.id);
  assert.ok(appHash1 && docsHash1 && workerHash1);

  // Edit single project overlay (app): only app coordinator refreshes; docs coordinator and app worker stay untouched.
  await writeFile(appOverlayPath, 'APP_OVERLAY_V2');
  const appTurn1 = await wake(appCoord.id, 'drift-app-1', 'App check after app overlay edit.');
  const docsTurn1 = await wake(docsCoord.id, 'drift-docs-1', 'Docs check after app overlay edit.');
  const workerTurn1 = await wake(appWorker.id, 'drift-worker-1', 'Worker check after app overlay edit.');

  assert.ok(inputText(appTurn1.input).includes('APP_OVERLAY_V2'));
  assert.equal(inputText(docsTurn1.input).includes('Execution environment:'), false);
  assert.equal(inputText(workerTurn1.input).includes('Execution environment:'), false);
  const appHash2 = hashOf(appCoord.id);
  assert.ok(appHash2 && appHash2 !== appHash1);
  assert.equal(hashOf(docsCoord.id), docsHash1);
  assert.equal(hashOf(appWorker.id), workerHash1);

  // Edit global base: BOTH app and docs coordinators refresh on their next turn; worker stays untouched.
  await writeFile(basePath, 'GLOBAL_BASE_V2');
  const appTurn2 = await wake(appCoord.id, 'drift-app-2', 'App check after global base edit.');
  const docsTurn2 = await wake(docsCoord.id, 'drift-docs-2', 'Docs check after global base edit.');
  const workerTurn2 = await wake(appWorker.id, 'drift-worker-2', 'Worker check after global base edit.');

  assert.ok(inputText(appTurn2.input).includes('GLOBAL_BASE_V2'));
  assert.ok(inputText(appTurn2.input).includes('APP_OVERLAY_V2'));
  assert.ok(inputText(docsTurn2.input).includes('GLOBAL_BASE_V2'));
  assert.ok(inputText(docsTurn2.input).includes('DOCS_OVERLAY_V1'));
  assert.equal(inputText(workerTurn2.input).includes('Execution environment:'), false);
  assert.notEqual(hashOf(appCoord.id), appHash2);
  assert.notEqual(hashOf(docsCoord.id), docsHash1);
  assert.equal(hashOf(appWorker.id), workerHash1);
});

test('last-known-good reload isolates broken project overlay and broken global base without interrupting coordinators', async t => {
  const promptDir = await mkdtemp(join(tmpdir(), 'agent-loop-lkg-runtime-'));
  t.after(() => rm(promptDir, { recursive: true, force: true }));
  const basePath = join(promptDir, 'base.md');
  const appOverlayPath = join(promptDir, 'app-overlay.md');
  const docsOverlayPath = join(promptDir, 'docs-overlay.md');
  await writeFile(basePath, 'VALID_GLOBAL_BASE_V1');
  await writeFile(appOverlayPath, 'VALID_APP_OVERLAY_V1');
  await writeFile(docsOverlayPath, 'VALID_DOCS_OVERLAY_V1');

  const f = await fixture(t, {
    secondProject: true,
    coordinatorPromptPath: basePath,
    appOverlayPath,
    docsOverlayPath,
  });
  await f.initialize();
  const appCoord = f.coordinator('app');
  const docsCoord = f.coordinator('docs');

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

  const appHashBefore = f.loop.store.actors.deliveredInstructionsHash(appCoord.id);
  const docsHashBefore = f.loop.store.actors.deliveredInstructionsHash(docsCoord.id);

  // Empty app overlay while validly updating docs overlay:
  // app falls back to LKG and records a scoped diagnostic; docs hot-reloads normally.
  await writeFile(appOverlayPath, '   \n\t  ');
  await writeFile(docsOverlayPath, 'VALID_DOCS_OVERLAY_V2');
  const appFallbackTurn = await wake(appCoord.id, 'lkg-app-1', 'Wake app while overlay is empty.');
  const docsHealthyTurn = await wake(docsCoord.id, 'lkg-docs-1', 'Wake docs after valid overlay update.');

  assert.equal(inputText(appFallbackTurn.input).includes('Execution environment:'), false);
  assert.equal(f.loop.store.actors.deliveredInstructionsHash(appCoord.id), appHashBefore);
  assert.ok(inputText(docsHealthyTurn.input).includes('VALID_DOCS_OVERLAY_V2'));
  assert.notEqual(f.loop.store.actors.deliveredInstructionsHash(docsCoord.id), docsHashBefore);
  assert.ok(f.loop.store.diagnostics().some(entry => entry.scope === 'prompt:overlay:app' && entry.message.includes('nonempty file')));

  // Fix app overlay: app automatically recovers and delivers updated instructions on next turn.
  await writeFile(appOverlayPath, 'VALID_APP_OVERLAY_V2');
  const appRecoveredTurn = await wake(appCoord.id, 'lkg-app-2', 'Wake app after overlay recovery.');
  assert.ok(inputText(appRecoveredTurn.input).includes('VALID_APP_OVERLAY_V2'));
  assert.notEqual(f.loop.store.actors.deliveredInstructionsHash(appCoord.id), appHashBefore);

  // Delete global base at runtime: coordinators continue on LKG global base and record base diagnostic, then recover when restored.
  const appHashAfterOverlayRecovery = f.loop.store.actors.deliveredInstructionsHash(appCoord.id);
  await rm(basePath);
  const appBaseFallbackTurn = await wake(appCoord.id, 'lkg-base-1', 'Wake app while global base is missing.');
  assert.equal(inputText(appBaseFallbackTurn.input).includes('Execution environment:'), false);
  assert.equal(f.loop.store.actors.deliveredInstructionsHash(appCoord.id), appHashAfterOverlayRecovery);
  assert.ok(f.loop.store.diagnostics().some(entry => entry.scope === 'prompt:base'));

  await writeFile(basePath, 'VALID_GLOBAL_BASE_V2');
  const appBaseRecoveredTurn = await wake(appCoord.id, 'lkg-base-2', 'Wake app after global base recovery.');
  assert.ok(inputText(appBaseRecoveredTurn.input).includes('VALID_GLOBAL_BASE_V2'));
  assert.ok(inputText(appBaseRecoveredTurn.input).includes('VALID_APP_OVERLAY_V2'));
  assert.notEqual(f.loop.store.actors.deliveredInstructionsHash(appCoord.id), appHashAfterOverlayRecovery);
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
  const startsWhileIdle = f.codex.starts.length;
  assert.equal(f.codex.created.length, 1);

  await f.loop.receive(f.message('post-rotate-event', 'Handle fresh user request in rotated session.', coordinator.chatId!));
  const reloaded = f.loop.store.actors.task(coordinator.id);
  assert.ok(reloaded.threadId && reloaded.threadId !== firstThread);
  assert.equal(f.codex.created.length, 2);
  assert.equal(f.codex.starts.length, startsWhileIdle + 1);
  const latestStart = f.codex.starts.at(-1);
  assert.equal(latestStart?.deliveryId, 'post-rotate-event');
  assert.ok((latestStart?.additionalContext ?? '').includes('Coordinator session generation: 1'));
});
