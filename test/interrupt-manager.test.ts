import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { PendingRequest } from '../src/domain.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-interrupts-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'intr', name: 'Interrupt fixture', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  let loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    config,
    github,
    feishu,
    codex,
    get loop() { return loop; },
    async restart() {
      await loop.close();
      loop = new ControlPlaneRuntime(config, { github, feishu, codex });
      await loop.recover();
    },
  };
}

function approvalRequest(threadId: string, turnId: string, overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    id: 'req-approval-1',
    threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Allow executing git push?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'git push' },
    isBlocking: true,
    ...overrides,
  };
}

test('re-issuing a pending native approval after group retirement creates a new group_generation interrupt card without UNIQUE conflict', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Run guarded command', { requestId: 'intr-w1', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  const oldChatId = worker.chatId;
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const req = approvalRequest(worker.threadId, turnId);
  fx.codex.snapshot(worker.threadId).requests = [req];
  await fx.loop.tick();

  assert.equal(fx.feishu.approvals.length, 1);
  assert.equal(fx.feishu.approvals[0]?.chatId, oldChatId);
  const gen0Card = fx.loop.store.outbox.interruptCardForRequest(req.id, {
    actorId: worker.id,
    connectionEpoch: req.connectionEpoch,
    groupGeneration: 0,
  });
  assert.ok(gen0Card);
  assert.equal(gen0Card.chatId, oldChatId);

  await fx.feishu.dissolveGroup(oldChatId);
  await fx.restart();

  const refreshedWorker = fx.loop.store.actors.task(worker.id);
  assert.ok(refreshedWorker.chatId);
  assert.notEqual(refreshedWorker.chatId, oldChatId);
  assert.equal(fx.loop.store.actors.groupGeneration(worker.id), 1);

  const gen1Card = fx.loop.store.outbox.interruptCardForRequest(req.id, {
    actorId: worker.id,
    connectionEpoch: req.connectionEpoch,
    groupGeneration: 1,
  });
  assert.ok(gen1Card);
  assert.equal(gen1Card.chatId, refreshedWorker.chatId);
  assert.notEqual(gen1Card.id, gen0Card.id);
  assert.equal(fx.feishu.approvals.length, 2);
  assert.equal(fx.feishu.approvals[1]?.chatId, refreshedWorker.chatId);
});

test('actor_pending_requests full replace evicts stale-epoch requests so stale callbacks fail immediately', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Check epoch fencing', { requestId: 'intr-w2', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  fx.codex.snapshot(worker.threadId).requests = [
    approvalRequest(worker.threadId, turnId, { id: 'req-epoch', connectionEpoch: 'epoch-old' }),
  ];
  await fx.loop.tick();

  fx.codex.snapshot(worker.threadId).requests = [
    approvalRequest(worker.threadId, turnId, { id: 'req-epoch', connectionEpoch: 'epoch-new' }),
  ];
  await fx.loop.tick();

  const persisted = fx.loop.store.actors.task(worker.id).requests;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.connectionEpoch, 'epoch-new');

  await assert.rejects(
    () => fx.loop.approve({
      id: 'act-stale',
      taskId: worker.id,
      threadId: worker.threadId!,
      turnId,
      requestId: 'req-epoch',
      epoch: 'epoch-old',
      decision: 'approve',
      chatId: worker.chatId!,
      senderId: 'owner',
    }),
    /Approval task association expired/,
  );

  await fx.loop.approve({
    id: 'act-live',
    taskId: worker.id,
    threadId: worker.threadId!,
    turnId,
    requestId: 'req-epoch',
    epoch: 'epoch-new',
    decision: 'approve',
    chatId: worker.chatId!,
    senderId: 'owner',
  });
  await fx.loop.tick();
  assert.equal(fx.codex.approvals.length, 1);
  assert.equal(fx.codex.approvals[0]?.request.connectionEpoch, 'epoch-new');
});

test('restart with a processing approval marks it uncertain without re-approving and transitions card status', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Mid-approval crash', { requestId: 'intr-w3', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const req = approvalRequest(worker.threadId, turnId, { id: 'req-crash' });
  fx.codex.snapshot(worker.threadId).requests = [req];
  await fx.loop.tick();

  const queued = fx.loop.store.outbox.queueApproval({
    id: 'act-crash',
    taskId: worker.id,
    threadId: worker.threadId,
    turnId,
    requestId: req.id,
    epoch: req.connectionEpoch,
    decision: 'approve',
    chatId: worker.chatId,
    senderId: 'owner',
  });
  assert.equal(queued, true);
  const approvalRow = fx.loop.store.outbox.approvals(worker.id).find(item => item.action.requestId === req.id);
  assert.ok(approvalRow);
  fx.loop.store.outbox.markApproval(approvalRow.id, 'processing');

  await fx.restart();

  assert.equal(fx.codex.approvals.length, 0, 'must never replay an in-flight approval across restart');
  const afterApproval = fx.loop.store.outbox.approvals(worker.id).find(item => item.id === approvalRow.id);
  assert.equal(afterApproval?.status, 'uncertain');
  const card = fx.loop.store.outbox.interruptCardForRequest(req.id, {
    actorId: worker.id,
    connectionEpoch: req.connectionEpoch,
    groupGeneration: 0,
  });
  assert.equal(card?.status, 'uncertain');
  assert.equal(fx.feishu.sent.some(msg => msg.text.includes('工具审批结果不确定')), true);
});

test('interrupt card lookup never leaks across actors sharing the same requestId', async t => {
  const fx = await fixture(t);
  const workerA = await dispatchWorker(fx.loop, 'Actor A', { requestId: 'intr-iso-a', openGroup: true });
  const workerB = await dispatchWorker(fx.loop, 'Actor B', { requestId: 'intr-iso-b', openGroup: true });
  assert.ok(workerA.threadId && workerA.chatId);
  assert.ok(workerB.threadId && workerB.chatId);
  const turnA = fx.codex.snapshot(workerA.threadId).turnId!;
  const turnB = fx.codex.snapshot(workerB.threadId).turnId!;

  const reqA = approvalRequest(workerA.threadId, turnA, { id: 'shared-req-1', connectionEpoch: 'fake-epoch' });
  const reqB = approvalRequest(workerB.threadId, turnB, { id: 'shared-req-1', connectionEpoch: 'fake-epoch' });
  fx.codex.snapshot(workerA.threadId).requests = [reqA];
  await fx.loop.tick();

  const cardA = fx.loop.store.outbox.interruptCardForRequest('shared-req-1', { actorId: workerA.id });
  assert.ok(cardA);
  fx.loop.store.outbox.updateInterruptCard(cardA.id, { messageId: 'msg-card-a' });

  const updatedB = fx.loop.store.actors.task(workerB.id);
  updatedB.requests = [reqB];
  fx.loop.store.actors.saveTask(updatedB);
  fx.codex.snapshot(workerB.threadId).requests = [reqB];

  await fx.loop.approve({
    id: 'act-actor-b',
    taskId: workerB.id,
    threadId: workerB.threadId,
    turnId: turnB,
    requestId: 'shared-req-1',
    epoch: 'fake-epoch',
    decision: 'approve',
    chatId: workerB.chatId,
    senderId: 'owner',
    messageId: 'msg-card-b',
  });
  await fx.loop.tick();
  assert.equal(fx.codex.approvals.some(item => item.request.threadId === workerB.threadId), true);
  assert.equal(fx.loop.store.outbox.interruptCard(cardA.id)?.status, 'pending');
});

test('approval confirmation, expiration, and stale-epoch disappearance push remote Feishu card updates and close cards', async t => {
  const fx = await fixture(t);
  let cardSeq = 0;
  fx.feishu.sendApproval = async input => {
    fx.feishu.approvals.push(structuredClone(input));
    const n = ++cardSeq;
    return {
      kind: 'native_approval',
      requestId: input.request.id,
      cardId: `card-${n}`,
      messageId: `msg-${n}`,
      sequence: 0,
      uuid: `uuid-${n}`,
    };
  };

  const worker = await dispatchWorker(fx.loop, 'Test card closure lifecycle', { requestId: 'intr-card-close', openGroup: true });
  assert.ok(worker.threadId && worker.chatId);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const req1 = approvalRequest(worker.threadId, turnId, { id: 'req-confirm' });
  fx.codex.snapshot(worker.threadId).requests = [req1];
  await fx.loop.tick();

  const card1 = fx.loop.store.outbox.interruptCardForRequest(req1.id, { actorId: worker.id });
  assert.ok(card1?.cardId && card1.messageId);
  await fx.loop.approve({
    id: 'act-confirm',
    taskId: worker.id,
    threadId: worker.threadId,
    turnId,
    requestId: req1.id,
    epoch: req1.connectionEpoch,
    decision: 'approve',
    chatId: worker.chatId,
    senderId: 'owner',
    messageId: card1.messageId,
  });
  await fx.loop.tick();

  assert.equal(fx.loop.store.outbox.interruptCard(card1.id)?.status, 'confirmed');
  const confirmUpdate = fx.feishu.cardUpdates.find(update => update.cardId === card1.cardId);
  assert.ok(confirmUpdate);
  assert.equal(confirmUpdate.closed, true);
  assert.match(confirmUpdate.content, /已批准.*已确认/);
  assert.ok(confirmUpdate.sequence > 1);

  const req2 = approvalRequest(worker.threadId, turnId, { id: 'req-vanish', connectionEpoch: 'epoch-before-restart' });
  fx.codex.snapshot(worker.threadId).requests = [req2];
  await fx.loop.tick();
  const card2 = fx.loop.store.outbox.interruptCardForRequest(req2.id, { actorId: worker.id });
  assert.ok(card2?.cardId);
  assert.equal(card2.status, 'pending');

  fx.codex.snapshot(worker.threadId).requests = [];
  await fx.loop.tick();
  assert.equal(fx.loop.store.outbox.interruptCard(card2.id)?.status, 'expired');
  const vanishUpdate = fx.feishu.cardUpdates.find(update => update.cardId === card2.cardId);
  assert.ok(vanishUpdate);
  assert.equal(vanishUpdate.closed, true);
  assert.match(vanishUpdate.content, /已失效/);

  const req3 = approvalRequest(worker.threadId, turnId, { id: 'req-ttl' });
  fx.codex.snapshot(worker.threadId).requests = [req3];
  await fx.loop.tick();
  const card3 = fx.loop.store.outbox.interruptCardForRequest(req3.id, { actorId: worker.id });
  assert.ok(card3?.cardId && card3.messageId);
  fx.loop.store.outbox.updateInterruptCard(card3.id, { expiresAt: Date.now() - 1_000 });

  await assert.rejects(
    () => fx.loop.approve({
      id: 'act-ttl',
      taskId: worker.id,
      threadId: worker.threadId!,
      turnId,
      requestId: req3.id,
      epoch: req3.connectionEpoch,
      decision: 'approve',
      chatId: worker.chatId!,
      senderId: 'owner',
      messageId: card3.messageId!,
    }),
    /Approval card expired/,
  );
  assert.equal(fx.loop.store.outbox.interruptCard(card3.id)?.status, 'expired');
  const ttlUpdate = fx.feishu.cardUpdates.find(update => update.cardId === card3.cardId);
  assert.ok(ttlUpdate);
  assert.equal(ttlUpdate.closed, true);
  assert.match(ttlUpdate.content, /已过期/);
  assert.ok(
    fx.codex.approvals.some(item => item.request.id === req3.id && item.decision === 'reject'),
    'expired live native approval request must be explicitly rejected so the turn does not stay blocked',
  );
  assert.equal(fx.codex.snapshot(worker.threadId).requests.length, 0);
});
