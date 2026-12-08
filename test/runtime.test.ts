import { testExecution } from './test-config.js';
import { dispatchWorker, openDirectGroup } from './coordinated-runtime.js';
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
  const starts = () => codex.starts.filter(start => workers().some(worker => worker.threadId === start.threadId));
  const created = () => codex.created.filter(input => input.instructions.includes('\nProject role: worker.'));
  const workerSteers = () => codex.steers.filter(start => workers().some(worker => worker.threadId === start.threadId));
  const snapshot = () => { const id = task().threadId; assert.ok(id); return codex.snapshot(id); };
  let workerSeq = 0;
  return {
    root, config, ports, github, feishu, codex, task, workers, starts, created, workerSteers, snapshot, message,
    get loop() { return loop; },
    async worker(prompt = 'Explore this idea') {
      workerSeq++;
      return dispatchWorker(loop, prompt, { requestId: `runtime-worker-${workerSeq}`, openGroup: true });
    },
    async restart() { await loop.close(); loop = new ControlPlaneRuntime(config, ports); await loop.recover(); },
    async githubTask() {
      github.sources = [issue(1)];
      await loop.collect();
      await loop.tick();
      const coordinator = loop.store.projects.project('runtime')!.coordinatorTaskId;
      await loop.projectAction(coordinator, {
        action: 'dispatch', execution: testExecution.worker, requestId: 'test-issue-1', issueId: 'issue-1', role: 'worker', prompt: 'Investigate Issue 1.',
      });
      await loop.tick();
      await openDirectGroup(loop, task().id);
      return task();
    },
  };
}

function request(f: Awaited<ReturnType<typeof fixture>>, kind: PendingRequest['kind'] = 'approval'): PendingRequest {
  const snapshot = f.snapshot(); assert.ok(snapshot.turnId);
  return {
    id: 'native', threadId: snapshot.threadId, turnId: snapshot.turnId, kind, prompt: 'Need permission',
    method: kind === 'question' ? 'item/tool/requestUserInput' : 'item/commandExecution/requestApproval',
    payload: {}, isBlocking: true, connectionEpoch: 'connection',
  };
}

function action(f: Awaited<ReturnType<typeof fixture>>, native: PendingRequest): ApprovalAction {
  return {
    id: 'click', taskId: f.task().id, threadId: native.threadId, turnId: native.turnId,
    requestId: native.id, decision: 'approve', chatId: f.task().chatId!, senderId: 'owner', epoch: native.connectionEpoch,
  };
}

test('retired project tool requests reject before old receipts, cards, inbox or ledger effects', async t => {
  const f = await fixture(t); await f.loop.projects.ensure();
  const project = f.loop.store.projects.project('runtime'); assert.ok(project);
  const caller = project.coordinatorTaskId;
  const old = { action: 'request_decision', requestId: 'old-decision', key: 'strategy', prompt: 'Choose.', options: ['A', 'B'] };
  f.loop.store.projects.saveReceipt('runtime', caller, old.requestId, 'historical-fingerprint', { accepted: true, cardId: 'old-card' });
  const before = { project: f.loop.store.projects.project('runtime'), cards: f.loop.store.outbox.interruptCards(), inputs: f.loop.store.mailbox.inputs(caller), sent: f.feishu.sent.length };
  for (const requestId of ['new-decision', old.requestId]) {
    await assert.rejects(f.loop.projects.call(caller, { tool: 'project_action', arguments: { ...old, requestId } }), z.ZodError);
    await assert.rejects(f.loop.projects.action(caller, { ...old, requestId }), z.ZodError);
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
  f.feishu.offline = [f.message('missed-private', 'Missed private task')];
  const chats: string[] = [], history = f.feishu.history.bind(f.feishu);
  f.feishu.history = async input => { chats.push(input.chatId); return history(input); };
  await f.restart();
  assert.equal(f.workers().length, 1); assert.ok(!chats.includes('private'));
  assert.ok(chats.includes(f.task().chatId!));
});

test('group follow-ups retain command-looking text verbatim', async t => {
  const f = await fixture(t); const task = await f.worker(); assert.ok(task.chatId);
  const followUp = ' \n/new is ordinary group text';
  await f.loop.receive(f.message('group-new', followUp, task.chatId, 'group'));
  assert.equal(f.loop.store.mailbox.inputs(task.id).at(-1)?.message.text, followUp);
});

test('reply targets persist through task inputs and restart without changing chat routing', async t => {
  const f = await fixture(t);
  const task = await f.worker(); assert.ok(task.chatId);
  const first = { ...f.message('reply-first', 'First group follow-up', task.chatId, 'group'), replyTo: { parentId: 'shared-target', rootId: 'om_root' } };
  await f.loop.receive(first);
  assert.deepEqual(f.loop.store.mailbox.inputs(task.id).find(input => input.id === first.id)?.message.replyTo, first.replyTo);
  await f.restart();
  assert.deepEqual(f.loop.store.mailbox.inputs(task.id).find(input => input.id === first.id)?.message.replyTo, first.replyTo);
  const second = { ...f.message('reply-other-chat', 'Other group message', 'unrelated-chat', 'group'), replyTo: { parentId: 'shared-target', rootId: null } };
  await f.loop.receive(second);
  assert.equal(f.loop.store.mailbox.inputs(task.id).some(input => input.id === second.id), false, 'reply IDs never override exact chat routing');
  assert.equal(f.loop.store.mailbox.receive(task.id, second), false, 'the durable ingress guard rejects a cross-chat message');
});

test('approval receipt is durable before native resolution and duplicate decisions never replay', async t => {
  const f = await fixture(t); await f.worker(); const native = request(f); f.snapshot().requests = [native]; await f.loop.tick();
  const entered = gate(), release = gate();
  const respond = f.codex.respondApproval.bind(f.codex);
  f.codex.respondApproval = async input => { entered.resolve(); await release.promise; return respond(input); };
  try {
    await f.loop.approve(action(f, native));
    assert.equal(f.loop.store.outbox.approvals(f.task().id).length, 1);
    await entered.promise;
    assert.equal(f.loop.store.outbox.approvals(f.task().id)[0]?.status, 'processing');
    await assert.rejects(f.loop.approve({ ...action(f, native), decision: 'reject' }), /already/);
    assert.equal(f.codex.approvals.length, 0);
  } finally { release.resolve(); }
  await f.loop.control(f.task().id, 'status');
  assert.equal(f.codex.approvals.length, 1); assert.equal(f.loop.store.outbox.approvals(f.task().id)[0]?.status, 'confirmed');
});

for (const nativeType of [
  { label: 'command', kind: 'approval', method: 'item/commandExecution/requestApproval' },
  { label: 'file change', kind: 'approval', method: 'item/fileChange/requestApproval' },
  { label: 'permissions', kind: 'permissions', method: 'item/permissions/requestApproval' },
] as const) for (const decision of ['approve', 'reject'] as const) {
  test(`Feishu ${nativeType.label} ${decision} callback acknowledges durable receipt before native resolution and never replays`, { timeout: 5000 }, async t => {
    const f = await fixture(t); await f.worker();
    const native = { ...request(f, nativeType.kind), method: nativeType.method }; f.snapshot().requests = [native]; await f.loop.tick();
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
    const task = f.task(); assert.ok(task.chatId);
    await adapter.sendApproval({ id: 'fixture-output', chatId: task.chatId, taskId: task.id, request: native });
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
      event: { operator: { open_id: 'owner' }, context: { open_chat_id: task.chatId, open_message_id: 'fixture-card' },
        action: { tag: 'button', value: actions.actions[index]?.value } } }, { needCheck: false });
    const feedback = z.object({ toast: z.object({ type: z.string(), content: z.string() }) });
    try {
      const first = feedback.parse(await click(decision === 'approve' ? 0 : 1));
      assert.equal(first.toast.type, 'info');
      assert.match(first.toast.content, /已接收/);
      assert.equal(f.loop.store.outbox.approvals(task.id).length, 1);
      assert.equal(f.loop.store.outbox.approvals(task.id)[0]?.action.decision, decision);
      await entered.promise;
      assert.equal(f.loop.store.outbox.approvals(task.id)[0]?.status, 'processing');
      assert.equal(f.codex.approvals.length, 0);
      for (const index of [0, 1]) assert.equal(feedback.parse(await click(index)).toast.type, 'error');
      assert.equal(f.loop.store.outbox.approvals(task.id).length, 1);
    } finally { release.resolve(); }
    await f.loop.control(task.id, 'status');
    assert.equal(f.codex.approvals.length, 1);
    assert.equal(f.codex.approvals[0]?.decision, decision);
    assert.equal(f.loop.store.outbox.approvals(task.id)[0]?.status, 'confirmed');
    assert.equal(feedback.parse(await click(0)).toast.type, 'error');
    assert.equal(f.codex.approvals.length, 1);
    assert.equal(errors.length, 3);
  });
}

test('approval with lost native acknowledgement remains uncertain across restart', async t => {
  const f = await fixture(t); await f.worker(); const native = request(f); f.snapshot().requests = [native]; await f.loop.tick();
  f.codex.respondApproval = async () => 'uncertain';
  await f.loop.approve(action(f, native)); await f.loop.control(f.task().id, 'status');
  assert.equal(f.loop.store.outbox.approvals(f.task().id)[0]?.status, 'uncertain');
  await f.restart(); await assert.rejects(f.loop.approve(action(f, native)), /already/);
  assert.ok(f.feishu.sent.some(output => output.text.includes('审批结果不确定')));
});

test('restart does not replay an approval whose write may already have happened', async t => {
  const f = await fixture(t); await f.worker(); const native = request(f); f.snapshot().requests = [native]; await f.loop.tick();
  const click = action(f, native); f.loop.store.outbox.queueApproval(click); f.loop.store.outbox.markApproval(f.loop.store.outbox.approvalKey(click), 'processing');
  await f.restart();
  assert.equal(f.codex.approvals.length, 0); assert.equal(f.loop.store.outbox.approvals(f.task().id)[0]?.status, 'uncertain');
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

test('external comments do not answer a native Worker question while owner input can', async t => {
  const f = await fixture(t); await f.githubTask(); const native = request(f, 'question'); native.isBlocking = false;
  f.snapshot().requests = [native]; await f.loop.tick();
  f.github.sourceComments = [{ id: 'comment', sourceId: 'issue-1', url: 'url', author: 'reviewer', body: 'yes', createdAt: 'date', updatedAt: 'date' }];
  await f.loop.collect(); await f.loop.tick();
  assert.equal(f.codex.replies.length, 0); assert.equal(f.workerSteers().length, 0);
  await f.loop.receive(f.message('answer', 'user answer', f.task().chatId!, 'group'));
  assert.equal(f.codex.replies[0]?.text, 'user answer');
  assert.ok(f.feishu.sent.some(message => message.text === native.prompt));
  assert.deepEqual(f.codex.approvals, []);
});

test('Worker groups see each complete answer and the current turn status across restarts', async t => {
  const f = await fixture(t);
  const task = await f.worker();
  const snapshot = f.snapshot();
  assert.ok(task.chatId && snapshot.turnId);
  const sent = () => f.feishu.sent.filter(message => message.chatId === task.chatId && !message.text.startsWith('任务对话已建立。')).map(message => message.text);
  await f.loop.tick();
  assert.deepEqual(sent(), ['处理中']);

  const question = '❓ Q4. Display both statuses?\n❓ Q5. Group by project?';
  const answer = 'The current dashboard groups by project.';
  const summary = 'Two decisions are pending.';
  const scope = { threadId: snapshot.threadId, turnId: snapshot.turnId };
  snapshot.outputs.push({ ...scope, id: 'questions', phase: 'progress', text: question });
  await f.loop.tick();
  assert.deepEqual(sent(), ['处理中', question, '处理中']);
  await f.restart();
  snapshot.outputs.push({ ...scope, id: 'partial-answer', phase: 'progress', text: answer });
  await f.loop.tick(); await f.loop.tick();
  const running = ['处理中', question, '处理中', answer, '处理中'];
  assert.deepEqual(sent(), running);

  snapshot.outputs.push({ ...scope, id: 'final', phase: 'final', text: summary });
  await f.loop.tick();
  const awaitingTurnEnd = [...running, summary, '处理中'];
  assert.deepEqual(sent(), awaitingTurnEnd);
  f.codex.complete(snapshot.threadId, null);
  await f.loop.tick(); await f.restart(); await f.loop.tick();
  assert.deepEqual(sent(), [...awaitingTurnEnd, '本轮已结束']);
  assert.equal(f.task().status, 'idle');

  await f.loop.receive(f.message('next-turn', 'I confirm both.', task.chatId, 'group'));
  await f.loop.tick();
  assert.deepEqual(sent(), [...awaitingTurnEnd, '本轮已结束', '处理中']);
});

test('a completed Worker message reaches its group before the next poll and survives repeated events', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  f.config.executionPollMs = 60_000;
  await f.loop.start();
  const task = await f.worker();
  await f.loop.tick();
  const snapshot = f.snapshot();
  assert.ok(task.chatId && snapshot.turnId && f.codex.onEvent);
  const before = f.feishu.sent.length;
  const scope = { threadId: snapshot.threadId, turnId: snapshot.turnId };
  const item = { ...scope, itemId: 'questions', label: 'Agent', createdAt: Date.now() };
  const text = 'Q4. First question\nQ5. Second question';
  const delivered = gate();
  const send = f.feishu.send.bind(f.feishu);
  f.feishu.send = async input => {
    await send(input);
    if (input.chatId === task.chatId && input.text === text) delivered.resolve();
  };
  f.codex.onEvent({ ...item, kind: 'agent_delta', text: 'Q4.' });
  snapshot.outputs.push({ ...scope, id: `${scope.threadId}:${scope.turnId}:questions`, phase: 'progress', text });
  f.codex.onEvent({ ...item, kind: 'agent_message', text });
  await delivered.promise;
  f.codex.onEvent({ ...item, kind: 'agent_message', text });
  await f.loop.tick(); await f.restart();
  assert.deepEqual(f.feishu.sent.slice(before).filter(message => message.chatId === task.chatId).map(message => message.text), [text, '处理中']);
});

test('final answers route once per task and uncertain sends are never blindly replayed', async t => {
  const f = await fixture(t);
  const first = await f.worker('first topic');
  const second = await f.worker('second topic');
  assert.ok(first.threadId && second.threadId);
  for (const task of [first, second]) {
    const snapshot = f.codex.snapshot(task.threadId!); assert.ok(snapshot.turnId);
    snapshot.outputs.push({ id: 'same-local-id', threadId: snapshot.threadId, turnId: snapshot.turnId, phase: 'progress', text: `Progress for ${task.id}` });
    f.codex.complete(snapshot.threadId, `Answer for ${task.id}`);
  }
  const send = f.feishu.send.bind(f.feishu);
  f.feishu.send = async input => {
    if (input.chatId === first.chatId && input.text === `Answer for ${first.id}`) f.feishu.loseSendAck = true;
    await send(input);
  };
  await f.loop.tick(); await f.restart(); await f.loop.tick();
  for (const task of [first, second]) {
    assert.equal(f.feishu.sent.filter(output => output.text === `Progress for ${task.id}` && output.chatId === task.chatId).length, 1);
    assert.equal(f.feishu.sent.filter(output => output.text === `Answer for ${task.id}` && output.chatId === task.chatId).length, 1);
  }
  assert.ok(f.loop.store.outbox.outputs(first.id).some(output => output.text === `Answer for ${first.id}` && output.status === 'uncertain'));
  assert.equal(f.feishu.sent.filter(output => output.chatId === first.chatId && output.text === '本轮已结束').length, 0);
  assert.equal(f.feishu.sent.filter(output => output.chatId === second.chatId && output.text === '本轮已结束').length, 1);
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
  assert.ok(f.feishu.sent.some(output => output.text.includes('恢复已停止')));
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
  const original = await f.worker();
  f.snapshot().status = status; await f.loop.tick();
  assert.equal(f.task().status, 'failed');
  assert.equal(f.feishu.sent.filter(message => message.chatId === original.chatId && message.text === '本轮已结束').length, 1);
  const followUp = f.message('continue', 'Continue the assigned work', original.chatId!, 'group');
  await f.loop.receive(followUp);
  assert.equal(f.task().status, 'running');
  assert.equal(f.task().threadId, original.threadId);
  assert.equal(f.created().length, 1); assert.equal(f.feishu.groups.size, 2);
  assert.equal(f.starts().length, 2); assert.equal(f.codex.recoveries, 0);
  assert.deepEqual(f.starts()[1]?.input[0], { kind: 'text', text: followUp.text });
  assert.equal(f.loop.store.mailbox.inputs(original.id).find(input => input.id === followUp.id)?.status, 'delivered');
  await f.loop.receive(followUp); await f.restart(); await f.loop.tick();
  assert.equal(f.starts().length, 2);
  f.snapshot().status = status; await f.loop.tick(); await f.loop.tick();
  assert.equal(f.task().status, 'failed'); assert.equal(f.starts().length, 2);
});

test('persisted owner follow-ups wake an older failed task after restart', async t => {
  const f = await fixture(t); f.config.recovery.maxAttempts = 0;
  const original = await f.worker();
  f.snapshot().status = 'failed'; await f.loop.tick();
  const failed = f.task(); failed.recovery.lastUserInputSeq = null; f.loop.store.actors.saveTask(failed);
  const pending = f.message('offline-continue', 'Continue with the correction', original.chatId!, 'group');
  pending.createdAt = f.task().updatedAt + 1;
  f.loop.store.mailbox.receive(original.id, pending);
  await f.restart();
  assert.equal(f.task().status, 'running'); assert.equal(f.task().threadId, original.threadId);
  assert.equal(f.starts().length, 2);
  assert.equal(f.loop.store.mailbox.inputs(original.id).find(input => input.id === pending.id)?.status, 'delivered');
});

test('failed tasks ignore source updates and unauthorized input', async t => {
  const f = await fixture(t); await f.githubTask();
  f.config.recovery.maxAttempts = 0; f.snapshot().status = 'failed'; await f.loop.tick();
  f.github.sources = [issue(1, { body: 'New source detail' })]; await f.loop.collect(); await f.loop.tick();
  await f.loop.receive({ ...f.message('stranger-retry', 'Continue', f.task().chatId!, 'group'), senderId: 'stranger' });
  assert.equal(f.task().status, 'failed'); assert.equal(f.starts().length, 1);
});

test('owner follow-up retains uncertain delivery barriers', async t => {
  const f = await fixture(t); await f.worker();
  f.config.recovery.maxAttempts = 0; f.snapshot().status = 'failed'; await f.loop.tick();
  const unknown = f.message('unknown-input', 'Unknown previous delivery', f.task().chatId!, 'group');
  f.loop.store.mailbox.receive(f.task().id, unknown); f.loop.store.mailbox.markInput(unknown.id, 'uncertain');
  await f.loop.receive(f.message('continue-after-unknown', 'Continue', f.task().chatId!, 'group'));
  assert.equal(f.starts().length, 1);
  assert.equal(f.loop.store.mailbox.inputs(f.task().id).find(input => input.id === unknown.id)?.status, 'uncertain');
  assert.equal(f.loop.store.mailbox.inputs(f.task().id).at(-1)?.status, 'pending');
});

test('undelivered owner follow-up cannot reset the recovery budget repeatedly', async t => {
  const f = await fixture(t); f.config.recovery.maxAttempts = 0; await f.worker();
  f.snapshot().status = 'failed'; await f.loop.tick();
  f.codex.inspectError = new Error('connection still down');
  await f.loop.receive(f.message('continue-offline', 'Continue', f.task().chatId!, 'group'));
  assert.equal(f.task().status, 'failed');
  f.codex.inspectError = null;
  await f.loop.tick(); await f.restart(); await f.loop.tick();
  assert.equal(f.task().status, 'failed'); assert.equal(f.starts().length, 1);
  assert.equal(f.loop.store.mailbox.inputs(f.task().id).at(-1)?.status, 'pending');
});

test('paused task holds fresh human input until explicit resume of the same conversation', async t => {
  const f = await fixture(t); await f.worker();
  const task = f.task();
  await f.loop.control(task.id, 'pause');
  f.snapshot().status = 'interrupted'; await f.restart(); assert.equal(f.task().status, 'paused'); assert.equal(f.starts().length, 1);
  await f.loop.receive(f.message('fresh', 'Continue with this correction', task.chatId!, 'group'));
  assert.equal(f.task().status, 'paused'); assert.equal(f.starts().length, 1);
  await f.loop.control(task.id, 'resume');
  assert.equal(f.task().status, 'running'); assert.equal(f.starts().length, 2); assert.equal(f.task().threadId, task.threadId);
  await f.loop.control(task.id, 'pause');
  await f.loop.receive(f.message('held', 'Operator pause remains explicit', task.chatId!, 'group'));
  assert.equal(f.task().status, 'paused'); assert.equal(f.starts().length, 2);
});

test('GitHub outage during recovery preserves the original conversation for new user input', async t => {
  const f = await fixture(t); await f.githubTask(); const original = f.task();
  f.github.getError = new Error('GitHub unavailable'); f.github.sources = []; await f.restart(); await f.loop.collect();
  await f.loop.receive(f.message('offline-source-user', 'Continue with this local evidence', original.chatId!, 'group'));
  assert.equal(f.task().threadId, original.threadId); assert.equal(f.task().status, 'running');
  assert.equal(f.workerSteers().at(-1)?.deliveryId, 'offline-source-user');
  assert.ok(f.loop.store.diagnostics().some(item => item.message.includes('GitHub unavailable')));
});
