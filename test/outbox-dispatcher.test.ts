import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { GroupManager } from '../src/control/group-manager.js';
import { KeyedLaneQueue, type RuntimeLifecycle } from '../src/control/lanes.js';
import { OutboxDispatcher, WorkerChatTurn } from '../src/control/outbox-dispatcher.js';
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

test('worker_ended waits until all worker_body outputs are sent and records groupless turn end once', async t => {
  const fx = await fixture(t);
  const workerWithGroup = await dispatchWorker(fx.loop, 'Stream body then end', { requestId: 'ob-w2', openGroup: true });
  assert.ok(workerWithGroup.chatId);
  assert.ok(workerWithGroup.threadId);
  const turnId = workerWithGroup.turnId ?? 'turn-1';

  const sentBefore = fx.feishu.sent.length;
  const turn = new WorkerChatTurn(fx.loop.store, workerWithGroup, workerWithGroup.threadId, turnId);
  turn.message({ id: 'body-1', text: 'Working summary', phase: 'final' }, false);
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
  assert.equal(fx.feishu.sent.slice(sentBefore).some(msg => msg.text === '本轮已结束'), false);

  fx.loop.store.outbox.markOutput(bodyRow.id, 'sent');
  await dispatcher.flush(fx.loop.store.actors.task(workerWithGroup.id));
  assert.equal(fx.loop.store.outbox.outputs(workerWithGroup.id).find(item => item.id === endedRow.id)?.status, 'sent');
  assert.equal(fx.feishu.sent.slice(sentBefore).some(msg => msg.text === '本轮已结束'), true);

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
  turn.message({ id: 'gen-body-1', text: 'Gen 0 output', phase: 'final' }, false);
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
