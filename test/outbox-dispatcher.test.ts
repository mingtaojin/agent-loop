import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { GroupManager } from '../src/control/group-manager.js';
import { KeyedLaneQueue, type RuntimeLifecycle } from '../src/control/lanes.js';
import {
  appendWorkerTurnEndedNotice,
  OutboxDispatcher,
  WORKER_TURN_ENDED_SUFFIX,
  WORKER_TURN_ENDED_TEXT,
  WorkerChatTurn,
} from '../src/control/outbox-dispatcher.js';
import { ProjectCommandService } from '../src/control/project-commands.js';
import { PromptAssembler } from '../src/control/prompt-assembler.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { PendingRequest } from '../src/domain.js';
import { FeishuApiError } from '../src/ports.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-outbox-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'ob', name: 'Outbox fixture', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, config, github, feishu, codex, loop };
}

test('group generation fencing drops stale explicit_group and approval_card outputs after group retirement', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Deliver explicit update', { requestId: 'ob-w1', openGroup: true });
  assert.ok(worker.chatId);
  assert.ok(worker.threadId);
  const oldChatId = worker.chatId;

  const request: PendingRequest = {
    id: 'req-gen-fence',
    threadId: worker.threadId,
    turnId: worker.turnId ?? 'turn-1',
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve command',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'echo ok' },
    isBlocking: true,
  };
  const updated = fx.loop.store.actors.task(worker.id);
  updated.requests = [request];
  fx.loop.store.actors.saveTask(updated);

  const explicitOutputId = fx.loop.store.outbox.enqueueGroupMessage(worker.id, 'Stale explicit group message', {
    project_id: 'ob',
    request_id: 'explicit-gen-0',
    chat_id: oldChatId,
    generation: 0,
  });
  const approvalGen0 = fx.loop.store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request,
    chatId: oldChatId,
    groupGeneration: 0,
    ownerId: 'owner',
  });

  const groups = new GroupManager(fx.loop.store, fx.feishu, async () => 'Title');
  groups.retire(fx.loop.store.actors.task(worker.id));
  const newChatId = await groups.open(worker.id);
  assert.notEqual(newChatId, oldChatId);

  const lifecycle: RuntimeLifecycle = { isRunning: () => true, isStarted: () => true, isStopping: () => false };
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => {});
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, new KeyedLaneQueue(), lifecycle, () => {});
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));

  const outputs = fx.loop.store.outbox.outputs(worker.id);
  const explicitRow = outputs.find(item => item.id === explicitOutputId);
  const approvalRow = outputs.find(item => item.id === approvalGen0.outputId);
  assert.equal(explicitRow?.status, 'dropped');
  assert.equal(approvalRow?.status, 'dropped');
  assert.equal(fx.feishu.sent.some(msg => msg.text === 'Stale explicit group message'), false);
  assert.equal(fx.feishu.approvals.length, 0);
});

test('worker_ended waits until all worker_body outputs are sent, drops when merged into final reply, falls back when no final reply exists, and records groupless turn end once', async t => {
  const fx = await fixture(t);
  const workerWithGroup = await dispatchWorker(fx.loop, 'Stream body then end', { requestId: 'ob-w2', openGroup: true });
  assert.ok(workerWithGroup.chatId);
  assert.ok(workerWithGroup.threadId);
  const turnId = workerWithGroup.turnId ?? 'turn-1';

  const sentBefore = fx.feishu.sent.length;
  const turn = new WorkerChatTurn(fx.loop.store, workerWithGroup, workerWithGroup.threadId, turnId);
  turn.message({ id: 'body-1', text: 'Working summary', phase: 'final' });
  turn.end();

  const bodyRow = fx.loop.store.outbox.outputs(workerWithGroup.id).find(item => item.kind === 'worker_body' && item.text === 'Working summary');
  const endedRow = fx.loop.store.outbox.outputs(workerWithGroup.id).find(item => item.kind === 'worker_ended');
  assert.ok(bodyRow);
  assert.ok(endedRow);

  fx.feishu.loseSendAck = true;
  const groups = new GroupManager(fx.loop.store, fx.feishu, async () => 'Title');
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => {});
  const lifecycle: RuntimeLifecycle = { isRunning: () => true, isStarted: () => true, isStopping: () => false };
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, new KeyedLaneQueue(), lifecycle, () => {});
  await dispatcher.flush(fx.loop.store.actors.task(workerWithGroup.id));

  assert.equal(fx.loop.store.outbox.outputs(workerWithGroup.id).find(item => item.id === bodyRow.id)?.status, 'uncertain');
  assert.equal(fx.loop.store.outbox.outputs(workerWithGroup.id).find(item => item.id === endedRow.id)?.status, 'pending');
  assert.equal(fx.feishu.sent.slice(sentBefore).some(msg => msg.text === WORKER_TURN_ENDED_TEXT), false);

  fx.loop.store.outbox.markOutput(bodyRow.id, 'sent');
  await dispatcher.flush(fx.loop.store.actors.task(workerWithGroup.id));
  assert.equal(fx.loop.store.outbox.outputs(workerWithGroup.id).find(item => item.id === endedRow.id)?.status, 'dropped');
  assert.equal(turn.ended, true);
  assert.equal(fx.feishu.sent.slice(sentBefore).some(msg => msg.text === WORKER_TURN_ENDED_TEXT), false);
  const bodySent = fx.feishu.sent.slice(sentBefore).find(msg => msg.text === appendWorkerTurnEndedNotice('Working summary'));
  assert.ok(bodySent);
  assert.equal(bodySent.renderMode, 'auto');

  // A turn with only progress output (or empty output) sends a standalone fallback 本轮已结束 once progress is delivered.
  const sentBeforeFallback = fx.feishu.sent.length;
  const fallbackTurn = new WorkerChatTurn(fx.loop.store, workerWithGroup, workerWithGroup.threadId, 'turn-progress-only');
  fallbackTurn.start();
  fallbackTurn.message({ id: 'progress-only-1', text: '正在排查日志', phase: 'progress' });
  fallbackTurn.end();
  await dispatcher.flush(fx.loop.store.actors.task(workerWithGroup.id));
  const fallbackSent = fx.feishu.sent.slice(sentBeforeFallback).filter(msg => msg.chatId === workerWithGroup.chatId);
  assert.deepEqual(fallbackSent.map(msg => msg.text), ['处理中', '正在排查日志', WORKER_TURN_ENDED_TEXT]);
  assert.equal(fallbackSent.at(-1)?.renderMode, 'plain');

  const grouplessWorker = await dispatchWorker(fx.loop, 'No group worker', { requestId: 'ob-w3', openGroup: false });
  assert.equal(grouplessWorker.chatId, null);
  assert.ok(grouplessWorker.threadId);
  const grouplessTurn = new WorkerChatTurn(fx.loop.store, grouplessWorker, grouplessWorker.threadId, 'turn-groupless');
  grouplessTurn.end();
  grouplessTurn.end();
  assert.equal(grouplessTurn.ended, true);
  const grouplessEndedRows = fx.loop.store.outbox.outputs(grouplessWorker.id).filter(item => item.kind === 'worker_ended');
  assert.equal(grouplessEndedRows.length, 1);
  assert.equal(grouplessEndedRows[0]?.status, 'dropped');
  assert.equal(grouplessEndedRows[0]?.target_chat_id, null);
});

test('approval card retry honors 30-second backoff on uncertain failure and keeps pending on FeishuApiError', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Need approval', { requestId: 'ob-w4', openGroup: true });
  assert.ok(worker.chatId);
  assert.ok(worker.threadId);
  const request: PendingRequest = {
    id: 'req-backoff',
    threadId: worker.threadId,
    turnId: worker.turnId ?? 'turn-1',
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve write',
    method: 'item/fileChange/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const saved = fx.loop.store.actors.task(worker.id);
  saved.requests = [request];
  fx.loop.store.actors.saveTask(saved);

  const enqueued = fx.loop.store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request,
    chatId: worker.chatId,
    groupGeneration: 0,
    ownerId: 'owner',
  });

  let attempts = 0;
  let failureMode: 'api' | 'network' | 'ok' = 'api';
  fx.feishu.sendApproval = async input => {
    attempts++;
    if (failureMode === 'api') throw new FeishuApiError(99991400, 'rate limited');
    if (failureMode === 'network') throw new Error('socket hang up');
    fx.feishu.approvals.push(structuredClone(input));
  };

  const groups = new GroupManager(fx.loop.store, fx.feishu, async () => 'Title');
  const projects = new ProjectCommandService(fx.config, fx.loop.store, {
    openGroup: async id => groups.open(id),
    verifyGroup: async id => groups.verify(id),
  });
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, projects, () => {});
  const lifecycle: RuntimeLifecycle = { isRunning: () => true, isStarted: () => true, isStopping: () => false };
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, new KeyedLaneQueue(), lifecycle, () => {});

  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(attempts, 1);
  assert.equal(fx.loop.store.outbox.outputs(worker.id).find(item => item.id === enqueued.outputId)?.status, 'pending');

  failureMode = 'network';
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(attempts, 2);
  assert.equal(fx.loop.store.outbox.outputs(worker.id).find(item => item.id === enqueued.outputId)?.status, 'uncertain');
  assert.ok(fx.loop.store.outbox.interruptCard(enqueued.cardId)?.lastAttemptAt);

  failureMode = 'ok';
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(attempts, 2, 'must respect 30s backoff before retrying uncertain approval card');

  fx.loop.store.outbox.recordApprovalAttempt(enqueued.cardId, Date.now() - 31_000);
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(attempts, 3);
  assert.equal(fx.loop.store.outbox.outputs(worker.id).find(item => item.id === enqueued.outputId)?.status, 'sent');
  assert.equal(fx.loop.store.outbox.interruptCard(enqueued.cardId)?.status, 'pending');
});

test('worker outputs bind target_group_generation and permanent uncertain notices do not spin idle reconciler', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Check generation fence and idle uncertain', { requestId: 'ob-w5', openGroup: true });
  assert.ok(worker.chatId && worker.threadId);
  const turnId = worker.turnId ?? 'turn-1';

  const turn = new WorkerChatTurn(fx.loop.store, worker, worker.threadId, turnId);
  turn.message({ id: 'gen-body-1', text: 'Gen 0 output', phase: 'final' });
  const bodyRow = fx.loop.store.outbox.outputs(worker.id).find(item => item.text === 'Gen 0 output');
  assert.ok(bodyRow);
  assert.equal(bodyRow.target_group_generation, 0);

  fx.codex.complete(worker.threadId, 'Done');
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(worker.id).status, 'idle');

  const uncertainId = fx.loop.store.outbox.enqueue(worker.id, 'Transient lost notice', 'uncertain-notice-1');
  fx.loop.store.outbox.markOutput(uncertainId, 'uncertain', 'network reset');
  assert.equal(fx.loop.store.outbox.hasActionableOutputs(worker.id), false);

  let inspectCalls = 0;
  const originalInspect = fx.codex.inspect.bind(fx.codex);
  fx.codex.inspect = async (...args) => {
    if (args[0] === worker.threadId) inspectCalls++;
    return originalInspect(...args);
  };
  await fx.loop.tick();
  await fx.loop.tick();
  assert.equal(inspectCalls, 0, 'idle actor with only permanent uncertain non-approval outbox must not spin inspect');
});

test('user mirror outbox sends as plain text and is fenced against stale group generations', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Mirror test worker', { requestId: 'ob-w6', openGroup: true });
  assert.ok(worker.chatId);
  const oldChatId = worker.chatId;

  const sentCountBefore = fx.feishu.sent.length;
  const freshId = fx.loop.store.outbox.enqueueUserMirror(
    worker.id,
    '【来自本机看板】\n### 标题\n- 项 1',
    'web:mirror-1',
    { chat_id: oldChatId, generation: 0 },
  );
  // Idempotent by inputId
  const dupId = fx.loop.store.outbox.enqueueUserMirror(
    worker.id,
    '【来自本机看板】\n### 标题\n- 项 1',
    'web:mirror-1',
    { chat_id: oldChatId, generation: 0 },
  );
  assert.equal(dupId, freshId);

  const lifecycle: RuntimeLifecycle = { isRunning: () => true, isStarted: () => true, isStopping: () => false };
  const groups = new GroupManager(fx.loop.store, fx.feishu, async () => 'Title');
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => undefined);
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, fx.loop.lanes, lifecycle, () => undefined);
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));

  const delivered = fx.feishu.sent.slice(sentCountBefore);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0]!.chatId, oldChatId);
  assert.equal(delivered[0]!.renderMode, 'plain');
  assert.equal(delivered[0]!.text, '【来自本机看板】\n### 标题\n- 项 1');
  assert.equal(fx.loop.store.outbox.outputs(worker.id).find(item => item.id === freshId)?.status, 'sent');

  // Rotate group and enqueue a mirror still bound to generation 0
  groups.retire(fx.loop.store.actors.task(worker.id));
  const newChatId = await groups.open(worker.id);
  assert.notEqual(newChatId, oldChatId);
  const staleId = fx.loop.store.outbox.enqueueUserMirror(
    worker.id,
    '【来自本机看板】旧群残留',
    'web:mirror-stale',
    { chat_id: oldChatId, generation: 0 },
  );
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(fx.loop.store.outbox.outputs(worker.id).find(item => item.id === staleId)?.status, 'dropped');
  assert.ok(!fx.feishu.sent.some(item => item.chatId === newChatId && item.text.includes('旧群残留')));
});

test('quiet status chats drop worker_working and worker_ended while preserving worker_body, approval cards, and turn deduplication', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Quiet status worker', { requestId: 'ob-quiet', openGroup: true });
  assert.ok(worker.chatId && worker.threadId);
  const chatId = worker.chatId;
  const turnId = 'turn-quiet-1';

  const groups = new GroupManager(fx.loop.store, fx.feishu, async () => 'Title');
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => {});
  const lifecycle: RuntimeLifecycle = { isRunning: () => true, isStarted: () => true, isStopping: () => false };
  const dispatcher = new OutboxDispatcher(
    fx.loop.store,
    fx.feishu,
    groups,
    prompts,
    new KeyedLaneQueue(),
    lifecycle,
    () => {},
    id => id === chatId,
  );

  const sentBefore = fx.feishu.sent.length;
  const turn = new WorkerChatTurn(fx.loop.store, worker, worker.threadId, turnId);
  turn.start();
  turn.message({ id: 'quiet-body-1', text: 'PR #1398 已核查完毕，可合入。', phase: 'final' });
  turn.end();

  // First flush fails body ack: worker_ended must remain pending until worker_body is sent.
  fx.feishu.loseSendAck = true;
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  const outputsAfterFirst = fx.loop.store.outbox.outputs(worker.id);
  const bodyRow = outputsAfterFirst.find(item => item.kind === 'worker_body' && item.text === 'PR #1398 已核查完毕，可合入。');
  const endedRow = outputsAfterFirst.find(item => item.kind === 'worker_ended' && item.worker_turn_key?.includes(turnId));
  const workingRows = outputsAfterFirst.filter(item => item.kind === 'worker_working' && item.worker_turn_key?.includes(turnId));
  assert.ok(bodyRow && endedRow && workingRows.length >= 1);
  assert.equal(bodyRow.status, 'uncertain');
  assert.equal(endedRow.status, 'pending');
  assert.ok(workingRows.every(row => row.status === 'dropped'));

  // Once worker_body is sent, worker_ended transitions to dropped without sending to Feishu.
  fx.loop.store.outbox.markOutput(bodyRow.id, 'sent');
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(fx.loop.store.outbox.outputs(worker.id).find(item => item.id === endedRow.id)?.status, 'dropped');
  assert.equal(turn.ended, true);
  assert.equal(fx.loop.store.outbox.isWorkerTurnEnded(worker.id, endedRow.worker_turn_key!), true);

  // Re-publishing the same turn snapshot must never duplicate body or status messages.
  dispatcher.publishWorkerSnapshot(fx.loop.store.actors.task(worker.id), {
    threadId: worker.threadId,
    turnId,
    status: 'completed',
    requests: [],
    seenInputIds: [],
    outputs: [{ id: 'quiet-body-1', threadId: worker.threadId, turnId, phase: 'final', text: 'PR #1398 已核查完毕，可合入。' }],
    error: null,
  });
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));

  const sentTexts = fx.feishu.sent.slice(sentBefore).filter(item => item.chatId === chatId).map(item => item.text);
  assert.deepEqual(sentTexts, ['PR #1398 已核查完毕，可合入。']);

  // Approval cards continue to be sent normally in quiet status chats.
  const request: PendingRequest = {
    id: 'req-quiet-approval',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve merge',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const saved = fx.loop.store.actors.task(worker.id);
  saved.requests = [request];
  fx.loop.store.actors.saveTask(saved);
  fx.loop.store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request,
    chatId,
    groupGeneration: 0,
    ownerId: 'owner',
  });
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  assert.equal(fx.feishu.approvals.some(item => item.request.id === 'req-quiet-approval'), true);
});

test('streaming and snapshot paths emit one opening 处理中, merge 本轮已结束 into final reply, and fall back when final reply is empty', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Friendly rhythm worker', { requestId: 'ob-final-event', openGroup: true });
  assert.ok(worker.chatId && worker.threadId);
  const chatId = worker.chatId;
  const turnId = 'turn-friendly-stream-1';
  const saved = fx.loop.store.actors.task(worker.id);
  saved.turnId = turnId;
  fx.loop.store.actors.saveTask(saved);

  const groups = new GroupManager(fx.loop.store, fx.feishu, async () => 'Title');
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => {});
  const lifecycle: RuntimeLifecycle = { isRunning: () => true, isStarted: () => true, isStopping: () => false };
  const lanes = new KeyedLaneQueue();
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, lanes, lifecycle, () => {});

  const sentBefore = fx.feishu.sent.length;
  const streamOutputs = [
    { id: `${worker.threadId}:${turnId}:item-p1`, threadId: worker.threadId, turnId, phase: 'progress' as const, text: '步骤 1：已读取配置' },
    { id: `${worker.threadId}:${turnId}:item-p2`, threadId: worker.threadId, turnId, phase: 'progress' as const, text: '步骤 2：已完成构建' },
    { id: `${worker.threadId}:${turnId}:item-final`, threadId: worker.threadId, turnId, phase: 'final' as const, text: '最终回复内容' },
  ];

  dispatcher.onWorkerEvent(
    worker.id,
    { kind: 'agent_message', threadId: worker.threadId, turnId, itemId: 'item-p1', label: 'Agent', text: '步骤 1：已读取配置', createdAt: Date.now() },
    async () => { throw new Error('inspect should not be called for agent_message'); },
  );
  dispatcher.onWorkerEvent(
    worker.id,
    { kind: 'agent_message', threadId: worker.threadId, turnId, itemId: 'item-p2', label: 'Agent', text: '步骤 2：已完成构建', createdAt: Date.now() },
    async () => { throw new Error('inspect should not be called for agent_message'); },
  );
  dispatcher.onWorkerEvent(
    worker.id,
    { kind: 'agent_message', threadId: worker.threadId, turnId, itemId: 'item-final', label: '最终回答', text: '最终回复内容', isFinalAnswer: true, createdAt: Date.now() },
    async () => { throw new Error('inspect should not be called for agent_message'); },
  );
  dispatcher.onWorkerEvent(
    worker.id,
    { kind: 'turn_end', threadId: worker.threadId, turnId, itemId: null, label: 'Turn', text: '', createdAt: Date.now() },
    async () => ({
      threadId: worker.threadId!,
      turnId,
      status: 'completed',
      requests: [],
      seenInputIds: [],
      outputs: streamOutputs,
      error: null,
    }),
  );
  await lanes.run(worker.id, async () => {});

  // Re-publishing the completed snapshot must be fully idempotent.
  dispatcher.publishWorkerSnapshot(fx.loop.store.actors.task(worker.id), {
    threadId: worker.threadId,
    turnId,
    status: 'completed',
    requests: [],
    seenInputIds: [],
    outputs: streamOutputs,
    error: null,
  });
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));

  const streamSent = fx.feishu.sent.slice(sentBefore).filter(item => item.chatId === chatId).map(item => item.text);
  assert.deepEqual(streamSent, [
    '处理中',
    '步骤 1：已读取配置',
    '步骤 2：已完成构建',
    `最终回复内容${WORKER_TURN_ENDED_SUFFIX}`,
  ]);

  const turnEndedRows = fx.loop.store.outbox.outputs(worker.id).filter(item => item.kind === 'worker_ended' && item.worker_turn_key?.includes(turnId));
  assert.equal(turnEndedRows.length, 1);
  assert.equal(turnEndedRows[0]?.status, 'dropped');
  assert.equal(fx.loop.store.outbox.isWorkerTurnEnded(worker.id, turnEndedRows[0]!.worker_turn_key!), true);

  // Empty final reply falls back to a standalone 本轮已结束.
  const sentBeforeEmpty = fx.feishu.sent.length;
  const emptyTurnId = 'turn-friendly-empty-2';
  dispatcher.publishWorkerSnapshot(fx.loop.store.actors.task(worker.id), {
    threadId: worker.threadId,
    turnId: emptyTurnId,
    status: 'completed',
    requests: [],
    seenInputIds: [],
    outputs: [{ id: 'empty-final', threadId: worker.threadId, turnId: emptyTurnId, phase: 'final', text: '   ' }],
    error: null,
  });
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  const emptySent = fx.feishu.sent.slice(sentBeforeEmpty).filter(item => item.chatId === chatId).map(item => item.text);
  assert.deepEqual(emptySent, ['处理中', WORKER_TURN_ENDED_TEXT]);

  // Same output id previously emitted as progress (e.g. bridge_native_request) is never duplicated when later seen as final,
  // and turn end falls back to sending standalone 本轮已结束 because the already-sent progress message carried no end notice.
  const sentBeforePromoted = fx.feishu.sent.length;
  const promotedTurnId = 'turn-promoted-3';
  const promotedOutputId = 'promoted-output-1';
  dispatcher.publishWorkerSnapshot(fx.loop.store.actors.task(worker.id), {
    threadId: worker.threadId,
    turnId: promotedTurnId,
    status: 'running',
    requests: [],
    seenInputIds: [],
    outputs: [{ id: promotedOutputId, threadId: worker.threadId, turnId: promotedTurnId, phase: 'progress', text: '中途阶段说明' }],
    error: null,
  });
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  dispatcher.publishWorkerSnapshot(fx.loop.store.actors.task(worker.id), {
    threadId: worker.threadId,
    turnId: promotedTurnId,
    status: 'completed',
    requests: [],
    seenInputIds: [],
    outputs: [{ id: promotedOutputId, threadId: worker.threadId, turnId: promotedTurnId, phase: 'final', text: '中途阶段说明' }],
    error: null,
  });
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));
  const promotedSent = fx.feishu.sent.slice(sentBeforePromoted).filter(item => item.chatId === chatId).map(item => item.text);
  assert.deepEqual(promotedSent, ['处理中', '中途阶段说明', WORKER_TURN_ENDED_TEXT]);
});
