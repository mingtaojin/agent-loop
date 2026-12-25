import { testExecution } from './test-config.js';
import { dispatchWorker } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { FeishuAdapter, type FeishuDependencies } from '../src/adapters/feishu.js';
import type { EventDispatcher } from '@larksuiteoapi/node-sdk';
import type { ApprovalAction, IncomingMessage, PendingRequest } from '../src/domain.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-runtime-'));
  const config = configSchema.parse({
    execution: testExecution, dataDir: root, feishu: { userOpenId: 'owner' }, recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'runtime', name: 'Runtime fixture', directory: root, repositories: [{ name: 'example/project', criteria: { labelsAny: ['bug'], taskTypes: null } }] }],
  });
  const github = new GitHubFake(), feishu = new FeishuFake(), codex = new CodexFake();
  const ports = { github, feishu, codex };
  let loop = new ControlPlaneRuntime(config, ports);
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  const message = (id: string, text: string, chatId = 'private', chatType: 'p2p' | 'group' = 'p2p'): IncomingMessage => ({
    id, text, chatId, chatType, senderId: 'owner', attachments: [], createdAt: Date.now(),
  });
  const workers = () => loop.tasks().filter(task => loop.store.projects.membership(task.id)?.role === 'worker');
  const task = () => { const value = workers()[0]; assert.ok(value); return value; };
  const coordinator = () => {
    const project = loop.store.projects.project('runtime');
    assert.ok(project);
    return loop.store.actors.task(project.coordinatorTaskId);
  };
  const coordinatorSnapshot = () => { const id = coordinator().threadId; assert.ok(id); return codex.snapshot(id); };
  const coordinatorStarts = () => codex.starts.filter(start => start.threadId === coordinator().threadId);
  const starts = () => codex.starts.filter(start => workers().some(worker => worker.threadId === start.threadId));
  const created = () => codex.created.filter(input => input.instructions.includes('\nProject role: worker.'));
  const workerSteers = () => codex.steers.filter(start => workers().some(worker => worker.threadId === start.threadId));
  const snapshot = () => { const id = task().threadId; assert.ok(id); return codex.snapshot(id); };
  let workerSeq = 0;
  return {
    root, config, ports, github, feishu, codex, task, workers, coordinator, coordinatorSnapshot, coordinatorStarts, starts, created, workerSteers, snapshot, message,
    get loop() { return loop; },
    async initCoordinator() {
      await loop.projects.ensure();
      await loop.tick();
      return coordinator();
    },
    async worker(prompt = 'Explore this idea') {
      workerSeq++;
      return dispatchWorker(loop, prompt, { requestId: `runtime-worker-${workerSeq}` });
    },
    async sendDirectWorker(idempotencyKey: string, text: string, taskId = task().id) {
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
    async restart() { await loop.close(); loop = new ControlPlaneRuntime(config, ports); await loop.recover(); },
    async githubTask() {
      github.sources = [issue(1)];
      await loop.collect();
      await loop.tick();
      const coordinatorId = loop.store.projects.project('runtime')!.coordinatorTaskId;
      await loop.projectCall(coordinatorId, {
        tool: 'manage_worker',
        arguments: {
          action: 'dispatch',
          execution: testExecution.worker,
          requestId: 'test-issue-1',
          title: 'Investigate Issue 1',
          prompt: 'Investigate Issue 1.',
          newTask: {
            title: 'Investigate Issue 1',
            issueIds: ['issue-1'],
            source: { kind: 'issue', issueId: 'issue-1' },
          },
        },
      });
      await loop.lanes.drain();
      await loop.tick();
      return task();
    },
  };
}

function workerRequest(f: Awaited<ReturnType<typeof fixture>>, kind: PendingRequest['kind'] = 'approval'): PendingRequest {
  const snapshot = f.snapshot(); assert.ok(snapshot.turnId);
  return {
    id: 'native', threadId: snapshot.threadId, turnId: snapshot.turnId, kind, prompt: 'Need permission',
    method: kind === 'question' ? 'item/tool/requestUserInput' : 'item/commandExecution/requestApproval',
    payload: {}, isBlocking: true, connectionEpoch: 'connection',
  };
}

function coordRequest(f: Awaited<ReturnType<typeof fixture>>, kind: PendingRequest['kind'] = 'approval'): PendingRequest {
  const snapshot = f.coordinatorSnapshot(); assert.ok(snapshot.turnId);
  return {
    id: 'native', threadId: snapshot.threadId, turnId: snapshot.turnId, kind, prompt: 'Need permission',
    method: kind === 'question' ? 'item/tool/requestUserInput' : 'item/commandExecution/requestApproval',
    payload: {}, isBlocking: true, connectionEpoch: 'connection',
  };
}

function coordAction(f: Awaited<ReturnType<typeof fixture>>, native: PendingRequest): ApprovalAction {
  const coord = f.coordinator();
  return {
    id: 'click', taskId: coord.id, threadId: native.threadId, turnId: native.turnId,
    requestId: native.id, decision: 'approve', chatId: coord.chatId!, senderId: 'owner', epoch: native.connectionEpoch,
  };
}

test('retired project tool requests reject before old receipts, cards, inbox or ledger effects', async t => {
  const f = await fixture(t); await f.loop.projects.ensure();
  const project = f.loop.store.projects.project('runtime'); assert.ok(project);
  const caller = project.coordinatorTaskId;
  const old = { action: 'request_decision', requestId: 'old-decision', key: 'strategy', prompt: 'Choose.', options: ['A', 'B'] };
  f.loop.store.projects.saveReceipt('runtime', caller, old.requestId, 'historical-fingerprint', { accepted: true, cardId: 'old-card' }, 'manage_decision', 'request');
  const before = { project: f.loop.store.projects.project('runtime'), cards: f.loop.store.outbox.interruptCards(), inputs: f.loop.store.mailbox.inputs(caller), sent: f.feishu.sent.length };
  for (const requestId of ['new-decision', old.requestId]) {
    await assert.rejects(f.loop.projects.call(caller, { tool: 'project_action', arguments: { ...old, requestId } } as never), z.ZodError);
    assert.deepEqual(f.loop.store.projects.receipt('runtime', caller, requestId), requestId === old.requestId ? f.loop.store.projects.receipt('runtime', caller, old.requestId) : null);
  }
  assert.deepEqual({ project: f.loop.store.projects.project('runtime'), cards: f.loop.store.outbox.interruptCards(), inputs: f.loop.store.mailbox.inputs(caller), sent: f.feishu.sent.length }, before);
  assert.deepEqual(f.loop.store.projects.receipt('runtime', caller, old.requestId)?.value, { accepted: true, cardId: 'old-card' });
  assert.equal(f.loop.store.projects.receipt('runtime', caller, 'new-decision'), null);
  assert.deepEqual(f.codex.approvals, []);
});

test('private text, commands and attachments never admit or modify tasks', async t => {
  const f = await fixture(t);
  await f.loop.collect(); await f.loop.tick();
  const before = f.loop.tasks();
  for (const [index, text] of ['Discuss this idea', '/new work', '/reply old answer', ''].entries()) {
    const message = { ...f.message(`private-${index}`, text), attachments: [{ key: 'unread', kind: 'file' as const, name: 'scope.log' }] };
    await f.loop.receive(message); await f.loop.receive(message);
  }
  assert.deepEqual(f.loop.tasks(), before);
  assert.equal(f.feishu.downloads.length, 0);
  assert.equal(f.workers().length, 0);
  assert.equal(f.feishu.groups.size, 1);
});

test('empty and unauthorized private inputs create nothing and recovery never imports private history', async t => {
  const f = await fixture(t);
  for (const [index, text] of ['', ' \t\r\n', '/new', ' \n/new \t'].entries()) await f.loop.receive(f.message(`empty-${index}`, text));
  await f.loop.receive({ ...f.message('stranger', 'Unauthorized'), senderId: 'stranger' });
  await f.loop.receive({ ...f.message('stranger-file', ''), senderId: 'stranger', attachments: [{ key: 'untrusted', name: 'log.txt', kind: 'file' }] });
  await f.loop.receive(f.message('unknown-group', 'Unknown group', 'unknown', 'group'));
  assert.equal(f.loop.tasks().length, 0); assert.equal(f.feishu.downloads.length, 0);
  await f.worker();
  assert.equal(f.task().chatId, null);
  f.feishu.offline = [f.message('missed-private', 'Missed private task')];
  const chats: string[] = [], history = f.feishu.history.bind(f.feishu);
  f.feishu.history = async input => { chats.push(input.chatId); return history(input); };
  await f.restart();
  assert.equal(f.workers().length, 1); assert.ok(!chats.includes('private'));
  assert.ok(chats.includes(f.coordinator().chatId!));
});

test('group follow-ups retain command-looking text verbatim', async t => {
  const f = await fixture(t); const coord = await f.initCoordinator(); assert.ok(coord.chatId);
  const followUp = ' \n/new is ordinary group text';
  await f.loop.receive(f.message('group-new', followUp, coord.chatId, 'group'));
  assert.equal(f.loop.store.mailbox.inputs(coord.id).at(-1)?.message.text, followUp);
});

test('reply targets persist through task inputs and restart without changing chat routing', async t => {
  const f = await fixture(t);
  const coord = await f.initCoordinator(); assert.ok(coord.chatId);
  const first = { ...f.message('reply-first', 'First group follow-up', coord.chatId, 'group'), replyTo: { parentId: 'shared-target', rootId: 'om_root' } };
  await f.loop.receive(first);
  assert.deepEqual(f.loop.store.mailbox.inputs(coord.id).find(input => input.id === first.id)?.message.replyTo, first.replyTo);
  await f.restart();
  assert.deepEqual(f.loop.store.mailbox.inputs(coord.id).find(input => input.id === first.id)?.message.replyTo, first.replyTo);
  const second = { ...f.message('reply-other-chat', 'Other group message', 'unrelated-chat', 'group'), replyTo: { parentId: 'shared-target', rootId: null } };
  await f.loop.receive(second);
  assert.equal(f.loop.store.mailbox.inputs(coord.id).some(input => input.id === second.id), false, 'reply IDs never override exact chat routing');
  assert.equal(f.loop.store.mailbox.receive(coord.id, second), false, 'the durable ingress guard rejects a cross-chat message');
});

test('approval receipt is durable before native resolution and duplicate decisions never replay', async t => {
  const f = await fixture(t); const coord = await f.initCoordinator();
  const native = coordRequest(f); f.coordinatorSnapshot().requests = [native]; await f.loop.tick();
  const entered = gate(), release = gate();
  const respond = f.codex.respondApproval.bind(f.codex);
  f.codex.respondApproval = async input => { entered.resolve(); await release.promise; return respond(input); };
  try {
    await f.loop.approve(coordAction(f, native));
    assert.equal(f.loop.store.outbox.approvals(coord.id).length, 1);
    await entered.promise;
    assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.status, 'processing');
    await assert.rejects(f.loop.approve({ ...coordAction(f, native), decision: 'reject' }), /already/);
    assert.equal(f.codex.approvals.length, 0);
  } finally { release.resolve(); }
  await f.loop.control(coord.id, 'status');
  assert.equal(f.codex.approvals.length, 1); assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.status, 'confirmed');
});

for (const nativeType of [
  { label: 'command', kind: 'approval', method: 'item/commandExecution/requestApproval' },
  { label: 'file change', kind: 'approval', method: 'item/fileChange/requestApproval' },
  { label: 'permissions', kind: 'permissions', method: 'item/permissions/requestApproval' },
] as const) for (const decision of ['approve', 'reject'] as const) {
  test(`Feishu ${nativeType.label} ${decision} callback acknowledges durable receipt before native resolution and never replays`, { timeout: 5000 }, async t => {
    const f = await fixture(t); const coord = await f.initCoordinator();
    const native = { ...coordRequest(f, nativeType.kind), method: nativeType.method }; f.coordinatorSnapshot().requests = [native]; await f.loop.tick();
    const entered = gate(), release = gate();
    const respond = f.codex.respondApproval.bind(f.codex);
    f.codex.respondApproval = async input => { entered.resolve(); await release.promise; return respond(input); };
    let dispatcher: EventDispatcher | undefined;
    let sentCard = '';
    const unused = async (): Promise<never> => { throw new Error('Unexpected Feishu API call'); };
    const api: NonNullable<FeishuDependencies['api']> = {
      chat: { list: unused, get: unused, create: unused },
      message: { list: unused, create: async input => {
        sentCard = input?.data.content ?? '';
        return { code: 0, data: { message_id: 'fixture-card' } };
      } },
      messageResource: { get: unused },
    };
    const adapter = new FeishuAdapter({ appId: 'fixture-app', appSecret: 'fixture-secret', userOpenId: 'owner' }, {
      api, socket: { start: async input => { dispatcher = input.eventDispatcher; }, close() {} },
    });
    t.after(() => adapter.close());
    assert.ok(coord.chatId);
    await adapter.sendApproval({ id: 'fixture-output', chatId: coord.chatId, taskId: coord.id, request: native });
    const card = z.object({ elements: z.array(z.union([
      z.object({ tag: z.literal('div') }),
      z.object({ tag: z.literal('action'), actions: z.array(z.object({ value: z.object({ agent_loop_approval: z.string() }) })) }),
    ])) }).parse(JSON.parse(sentCard));
    const actions = card.elements.find(element => element.tag === 'action'); assert.ok(actions && actions.tag === 'action');
    const errors: unknown[] = [];
    await adapter.start(unused, error => errors.push(error), action => f.loop.approve(action));
    assert.ok(dispatcher);
    const callback = dispatcher;
    const click = (index: number) => callback.invoke({ schema: '2.0', header: { event_type: 'card.action.trigger' },
      event: { operator: { open_id: 'owner' }, context: { open_chat_id: coord.chatId, open_message_id: 'fixture-card' },
        action: { tag: 'button', value: actions.actions[index]?.value } } }, { needCheck: false });
    const feedback = z.object({ toast: z.object({ type: z.string(), content: z.string() }) });
    try {
      const first = feedback.parse(await click(decision === 'approve' ? 0 : 1));
      assert.equal(first.toast.type, 'info');
      assert.match(first.toast.content, /已接收/);
      assert.equal(f.loop.store.outbox.approvals(coord.id).length, 1);
      assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.action.decision, decision);
      await entered.promise;
      assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.status, 'processing');
      assert.equal(f.codex.approvals.length, 0);
      for (const index of [0, 1]) assert.equal(feedback.parse(await click(index)).toast.type, 'error');
      assert.equal(f.loop.store.outbox.approvals(coord.id).length, 1);
    } finally { release.resolve(); }
    await f.loop.control(coord.id, 'status');
    assert.equal(f.codex.approvals.length, 1);
    assert.equal(f.codex.approvals[0]?.decision, decision);
    assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.status, 'confirmed');
    assert.equal(feedback.parse(await click(0)).toast.type, 'error');
    assert.equal(f.codex.approvals.length, 1);
    assert.equal(errors.length, 3);
  });
}

test('approval with lost native acknowledgement remains uncertain across restart', async t => {
  const f = await fixture(t); const coord = await f.initCoordinator();
  const native = coordRequest(f); f.coordinatorSnapshot().requests = [native]; await f.loop.tick();
  f.codex.respondApproval = async () => 'uncertain';
  await f.loop.approve(coordAction(f, native)); await f.loop.control(coord.id, 'status');
  assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.status, 'uncertain');
  await f.restart(); await assert.rejects(f.loop.approve(coordAction(f, native)), /already/);
  assert.ok(f.feishu.sent.some(output => output.text.includes('审批结果不确定')));
});

test('restart does not replay an approval whose write may already have happened', async t => {
  const f = await fixture(t); const coord = await f.initCoordinator();
  const native = coordRequest(f); f.coordinatorSnapshot().requests = [native]; await f.loop.tick();
  const click = coordAction(f, native); f.loop.store.outbox.queueApproval(click); f.loop.store.outbox.markApproval(f.loop.store.outbox.approvalKey(click), 'processing');
  await f.restart();
  assert.equal(f.codex.approvals.length, 0); assert.equal(f.loop.store.outbox.approvals(coord.id)[0]?.status, 'uncertain');
});

test('Issue and comment changes wake only the coordinator until it sends instructions to the Worker', async t => {
  const f = await fixture(t); await f.githubTask();
  const coordinatorId = f.loop.store.projects.project('runtime')!.coordinatorTaskId;
  const events = () => f.loop.store.mailbox.inputs(coordinatorId).filter(input => input.provenance.kind === 'agent' && ['github_issue', 'github_comment'].includes(input.provenance.category));
  const initial = events().length;
  for (const body of ['B', 'A', 'B']) {
    f.github.sources = [issue(1, { body })]; await f.loop.collect(); await f.loop.tick(); await f.loop.collect();
  }
  for (const body of ['A', 'B', 'A', 'B']) {
    f.github.sourceComments = [{ id: 'comment', sourceId: 'issue-1', url: 'url', author: 'reviewer', body, createdAt: 'date', updatedAt: body }];
    await f.loop.collect(); await f.loop.tick(); await f.loop.collect();
  }
  assert.equal(events().length, initial + 7); assert.equal(f.workerSteers().length, 0);
  f.github.sources = [issue(1, { body: 'B', updatedAt: 'timestamp-only-change' })];
  f.github.sourceComments[0]!.updatedAt = 'timestamp-only-change';
  await f.loop.collect(); await f.loop.tick(); assert.equal(events().length, initial + 7);
  await f.restart(); await f.loop.collect(); assert.equal(events().length, initial + 7);
});

test('external comments do not answer a native Worker question while owner workbench input can', async t => {
  const f = await fixture(t); await f.githubTask(); const native = workerRequest(f, 'question'); native.isBlocking = false;
  f.snapshot().requests = [native]; await f.loop.tick();
  f.github.sourceComments = [{ id: 'comment', sourceId: 'issue-1', url: 'url', author: 'reviewer', body: 'yes', createdAt: 'date', updatedAt: 'date' }];
  await f.loop.collect(); await f.loop.tick();
  assert.equal(f.codex.replies.length, 0); assert.equal(f.workerSteers().length, 0);
  await f.sendDirectWorker('answer', 'user answer');
  assert.equal(f.codex.replies[0]?.text, 'user answer');
  assert.equal(f.task().chatId, null);
  assert.deepEqual(f.codex.approvals, []);
});

test('Worker turns create zero Feishu groups and leave Feishu silent while persisting final summary across restarts', async t => {
  const f = await fixture(t);
  const coord = await f.initCoordinator();
  const groupsBefore = f.feishu.groups.size;
  const sentBefore = f.feishu.sent.length;
  const task = await f.worker();
  const snapshot = f.snapshot();
  assert.equal(task.chatId, null);
  assert.ok(snapshot.turnId);

  const scope = { threadId: snapshot.threadId, turnId: snapshot.turnId };
  snapshot.outputs.push({ ...scope, id: 'questions', phase: 'progress', text: '❓ Q4. Display both statuses?' });
  await f.loop.tick();
  await f.restart();
  snapshot.outputs.push({ ...scope, id: 'final', phase: 'final', text: 'Two decisions are pending.' });
  f.codex.complete(snapshot.threadId, null);
  await f.loop.tick(); await f.restart(); await f.loop.tick();

  assert.equal(f.task().status, 'idle');
  assert.equal(f.task().chatId, null);
  assert.equal(f.feishu.groups.size, groupsBefore);
  assert.equal(f.feishu.sent.length, sentBefore);
  assert.equal(f.loop.store.actors.lastFinalSummary(task.id), 'Two decisions are pending.');
  assert.equal(f.feishu.sent.some(m => m.text === '处理中' || m.text === '本轮已结束'), false);

  await f.loop.projectCall(coord.id, { tool: 'send_group_message', arguments: { requestId: 'coord-update', text: 'Coordinator summary in project group.' } });
  await f.loop.tick();
  assert.equal(f.feishu.sent.filter(m => m.chatId === coord.chatId && m.text === 'Coordinator summary in project group.').length, 1);
});

test('Coordinator explicit group messages deliver once and uncertain sends are never blindly replayed', async t => {
  const f = await fixture(t);
  const coord = await f.initCoordinator();
  assert.ok(coord.chatId);
  const send = f.feishu.send.bind(f.feishu);
  f.feishu.send = async input => {
    if (input.chatId === coord.chatId && input.text === 'Uncertain coordinator notice') f.feishu.loseSendAck = true;
    await send(input);
  };
  await f.loop.projectCall(coord.id, { tool: 'send_group_message', arguments: { requestId: 'msg-uncertain', text: 'Uncertain coordinator notice' } });
  await f.loop.projectCall(coord.id, { tool: 'send_group_message', arguments: { requestId: 'msg-clean', text: 'Clean coordinator notice' } });
  await f.loop.tick(); await f.restart(); await f.loop.tick();
  assert.equal(f.feishu.sent.filter(output => output.text === 'Uncertain coordinator notice' && output.chatId === coord.chatId).length, 1);
  assert.equal(f.feishu.sent.filter(output => output.text === 'Clean coordinator notice' && output.chatId === coord.chatId).length, 1);
  assert.ok(f.loop.store.outbox.outputs(coord.id).some(output => output.text === 'Uncertain coordinator notice' && output.status === 'uncertain'));
  assert.ok(f.loop.store.outbox.outputs(coord.id).some(output => output.text === 'Clean coordinator notice' && output.status === 'sent'));
});

for (const status of ['interrupted', 'failed'] as const) test(`confirmed ${status} execution recovers only within configured limit`, async t => {
  const f = await fixture(t); await f.worker(); const original = f.task();
  for (let attempt = 0; attempt < 3; attempt++) {
    f.snapshot().status = status; f.snapshot().error = status === 'failed' ? 'temporary execution error' : null;
    await f.loop.tick(); await setTimeout(5); await f.loop.tick();
  }
  assert.equal(f.task().status, 'failed'); assert.equal(f.starts().length, 3);
  assert.equal(f.codex.recoveries, 2); assert.equal(f.task().threadId, original.threadId);
  await f.loop.tick(); await f.restart(); assert.equal(f.starts().length, 3);
  assert.ok(f.loop.store.outbox.outputs(original.id).some(output => output.text.includes('恢复已停止') && output.status === 'dropped'));
});

test('transport recovery is bounded, does not wake idle tasks, and silence does not trigger recovery', async t => {
  const f = await fixture(t); await f.worker();
  await f.loop.tick(); await f.loop.tick(); assert.equal(f.codex.recoveries, 0);
  const inspect = f.codex.inspect.bind(f.codex);
  f.codex.inspect = async threadId => {
    if (threadId === f.task().threadId) throw new Error('connection lost');
    return inspect(threadId);
  };
  for (let attempt = 0; attempt < 4; attempt++) { await f.loop.tick(); await setTimeout(5); }
  assert.equal(f.task().status, 'failed'); assert.equal(f.codex.recoveries, 2);
  f.codex.inspect = inspect;
  const other = await f.worker('independent task');
  assert.ok(other.threadId);
  f.codex.complete(other.threadId, 'done'); await f.loop.tick(); await f.restart();
  assert.equal(f.loop.store.actors.task(other.id).status, 'idle'); assert.equal(f.starts().length, 2);
});

for (const status of ['interrupted', 'failed'] as const) test(`owner follow-up resumes exhausted ${status} execution in the same Thread once`, async t => {
  const f = await fixture(t); f.config.recovery.maxAttempts = 0;
  const coord = await f.initCoordinator();
  f.coordinatorSnapshot().status = status; await f.loop.tick();
  assert.equal(f.coordinator().status, 'failed');
  const followUp = f.message('continue', 'Continue the assigned work', coord.chatId!, 'group');
  await f.loop.receive(followUp);
  assert.equal(f.coordinator().status, 'running');
  assert.equal(f.coordinator().threadId, coord.threadId);
  assert.equal(f.feishu.groups.size, 1);
  assert.equal(f.coordinatorStarts().length, 2); assert.equal(f.codex.recoveries, 0);
  assert.deepEqual(f.coordinatorStarts()[1]?.input[0], { kind: 'text', text: followUp.text });
  assert.equal(f.loop.store.mailbox.inputs(coord.id).find(input => input.id === followUp.id)?.status, 'delivered');
  await f.loop.receive(followUp); await f.restart(); await f.loop.tick();
  assert.equal(f.coordinatorStarts().length, 2);
  f.coordinatorSnapshot().status = status; await f.loop.tick(); await f.loop.tick();
  assert.equal(f.coordinator().status, 'failed'); assert.equal(f.coordinatorStarts().length, 2);
});

test('persisted owner follow-ups wake an older failed task after restart', async t => {
  const f = await fixture(t); f.config.recovery.maxAttempts = 0;
  const original = await f.worker();
  f.snapshot().status = 'failed'; await f.loop.tick();
  const failed = f.task(); failed.recovery.lastUserInputSeq = null; f.loop.store.actors.saveTask(failed);
  const pending = f.message('offline-continue', 'Continue with the correction', '', 'group');
  pending.createdAt = f.task().updatedAt + 1;
  f.loop.store.mailbox.receive(original.id, pending, 'user', { kind: 'user', message: pending });
  await f.restart();
  assert.equal(f.task().status, 'running'); assert.equal(f.task().threadId, original.threadId);
  assert.equal(f.starts().length, 2);
  assert.equal(f.loop.store.mailbox.inputs(original.id).find(input => input.id === pending.id)?.status, 'delivered');
});

test('failed tasks ignore source updates and unauthorized input', async t => {
  const f = await fixture(t); const coord = await f.initCoordinator();
  f.config.recovery.maxAttempts = 0; f.coordinatorSnapshot().status = 'failed'; await f.loop.tick();
  f.github.sources = [issue(1, { body: 'New source detail' })]; await f.loop.collect(); await f.loop.tick();
  await f.loop.receive({ ...f.message('stranger-retry', 'Continue', coord.chatId!, 'group'), senderId: 'stranger' });
  assert.equal(f.coordinator().status, 'failed'); assert.equal(f.coordinatorStarts().length, 1);
});

test('owner follow-up retains uncertain delivery barriers', async t => {
  const f = await fixture(t); const coord = await f.initCoordinator();
  f.config.recovery.maxAttempts = 0; f.coordinatorSnapshot().status = 'failed'; await f.loop.tick();
  const unknown = f.message('unknown-input', 'Unknown previous delivery', coord.chatId!, 'group');
  f.loop.store.mailbox.receive(coord.id, unknown); f.loop.store.mailbox.markInput(unknown.id, 'uncertain');
  await f.loop.receive(f.message('continue-after-unknown', 'Continue', coord.chatId!, 'group'));
  assert.equal(f.coordinatorStarts().length, 1);
  assert.equal(f.loop.store.mailbox.inputs(coord.id).find(input => input.id === unknown.id)?.status, 'uncertain');
  assert.equal(f.loop.store.mailbox.inputs(coord.id).at(-1)?.status, 'pending');
});

test('undelivered owner follow-up cannot reset the recovery budget repeatedly', async t => {
  const f = await fixture(t); f.config.recovery.maxAttempts = 0; const coord = await f.initCoordinator();
  f.coordinatorSnapshot().status = 'failed'; await f.loop.tick();
  f.codex.inspectError = new Error('connection still down');
  await f.loop.receive(f.message('continue-offline', 'Continue', coord.chatId!, 'group'));
  assert.equal(f.coordinator().status, 'failed');
  f.codex.inspectError = null;
  await f.loop.tick(); await f.restart(); await f.loop.tick();
  assert.equal(f.coordinator().status, 'failed'); assert.equal(f.coordinatorStarts().length, 1);
  assert.equal(f.loop.store.mailbox.inputs(coord.id).at(-1)?.status, 'pending');
});

test('paused task holds fresh human input until explicit resume of the same conversation', async t => {
  const f = await fixture(t); await f.worker();
  const task = f.task();
  await f.loop.control(task.id, 'pause');
  f.snapshot().status = 'interrupted'; await f.restart(); assert.equal(f.task().status, 'paused'); assert.equal(f.starts().length, 1);
  const fresh = f.message('fresh', 'Continue with this correction', '', 'group');
  f.loop.store.mailbox.receive(task.id, fresh, 'user', { kind: 'user', message: fresh });
  await f.loop.tick();
  assert.equal(f.task().status, 'paused'); assert.equal(f.starts().length, 1);
  await f.loop.control(task.id, 'resume');
  assert.equal(f.task().status, 'running'); assert.equal(f.starts().length, 2); assert.equal(f.task().threadId, task.threadId);
  await f.loop.control(task.id, 'pause');
  const held = f.message('held', 'Operator pause remains explicit', '', 'group');
  f.loop.store.mailbox.receive(task.id, held, 'user', { kind: 'user', message: held });
  await f.loop.tick();
  assert.equal(f.task().status, 'paused'); assert.equal(f.starts().length, 2);
});

test('GitHub outage during recovery preserves the original conversation for new user input', async t => {
  const f = await fixture(t); await f.githubTask(); const original = f.task();
  f.github.getError = new Error('GitHub unavailable'); f.github.sources = []; await f.restart(); await f.loop.collect();
  const sent = await f.sendDirectWorker('offline-source-user', 'Continue with this local evidence', original.id);
  assert.equal(f.task().threadId, original.threadId); assert.equal(f.task().status, 'running');
  assert.equal(f.workerSteers().at(-1)?.deliveryId, sent.inputId);
  assert.ok(f.loop.store.diagnostics().some(item => item.message.includes('GitHub unavailable')));
});
