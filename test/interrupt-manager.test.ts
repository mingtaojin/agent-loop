import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { PendingRequest } from '../src/domain.js';
import { dispatchWorker, workerGroupCount } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function fixture(t: TestContext, options: { extraProject?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-interrupts-'));
  const projects = [{ id: 'intr', name: 'Interrupt fixture', directory: root, repositories: [] }];
  if (options.extraProject) {
    const secondDir = join(root, 'second');
    await mkdir(secondDir, { recursive: true });
    projects.push({ id: 'intr-b', name: 'Interrupt fixture B', directory: secondDir, repositories: [] });
  }
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects,
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  let loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  await loop.projects.ensure();
  await loop.tick();
  const coordinator = (projectId = 'intr') => {
    const state = loop.store.projects.project(projectId);
    assert.ok(state, `Project ${projectId} must be initialized`);
    return loop.store.actors.task(state.coordinatorTaskId);
  };
  return {
    root,
    config,
    github,
    feishu,
    codex,
    coordinator,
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

function permissionsRequest(threadId: string, turnId: string, overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    id: 'req-perm-1',
    threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'permissions',
    prompt: 'Allow writing to /etc/hosts?',
    method: 'item/permissions/requestApproval',
    payload: { scope: 'filesystem' },
    isBlocking: true,
    ...overrides,
  };
}

test('coordinator: re-issuing a pending native approval after group retirement creates a new group_generation interrupt card without UNIQUE conflict', async t => {
  const fx = await fixture(t);
  const coord = fx.coordinator();
  assert.ok(coord.threadId);
  assert.ok(coord.chatId);
  const oldChatId = coord.chatId;
  const turnId = fx.codex.snapshot(coord.threadId).turnId!;

  const req = approvalRequest(coord.threadId, turnId);
  fx.codex.snapshot(coord.threadId).requests = [req];
  await fx.loop.tick();

  assert.equal(fx.feishu.approvals.length, 1);
  assert.equal(fx.feishu.approvals[0]?.chatId, oldChatId);
  const gen0Card = fx.loop.store.outbox.interruptCardForRequest(req.id, {
    actorId: coord.id,
    connectionEpoch: req.connectionEpoch,
    groupGeneration: 0,
  });
  assert.ok(gen0Card);
  assert.equal(gen0Card.chatId, oldChatId);

  await fx.feishu.dissolveGroup(oldChatId);
  await fx.restart();

  const refreshedCoord = fx.loop.store.actors.task(coord.id);
  assert.ok(refreshedCoord.chatId);
  assert.notEqual(refreshedCoord.chatId, oldChatId);
  assert.equal(fx.loop.store.actors.groupGeneration(coord.id), 1);

  const gen1Card = fx.loop.store.outbox.interruptCardForRequest(req.id, {
    actorId: coord.id,
    connectionEpoch: req.connectionEpoch,
    groupGeneration: 1,
  });
  assert.ok(gen1Card);
  assert.equal(gen1Card.chatId, refreshedCoord.chatId);
  assert.notEqual(gen1Card.id, gen0Card.id);
  assert.equal(fx.feishu.approvals.length, 2);
  assert.equal(fx.feishu.approvals[1]?.chatId, refreshedCoord.chatId);
});

test('coordinator: actor_pending_requests full replace evicts stale-epoch requests so stale callbacks fail immediately', async t => {
  const fx = await fixture(t);
  const coord = fx.coordinator();
  assert.ok(coord.threadId);
  assert.ok(coord.chatId);
  const turnId = fx.codex.snapshot(coord.threadId).turnId!;

  fx.codex.snapshot(coord.threadId).requests = [
    approvalRequest(coord.threadId, turnId, { id: 'req-epoch', connectionEpoch: 'epoch-old' }),
  ];
  await fx.loop.tick();

  fx.codex.snapshot(coord.threadId).requests = [
    approvalRequest(coord.threadId, turnId, { id: 'req-epoch', connectionEpoch: 'epoch-new' }),
  ];
  await fx.loop.tick();

  const persisted = fx.loop.store.actors.task(coord.id).requests;
  assert.equal(persisted.length, 1);
  assert.equal(persisted[0]?.connectionEpoch, 'epoch-new');

  await assert.rejects(
    () => fx.loop.approve({
      id: 'act-stale',
      taskId: coord.id,
      threadId: coord.threadId!,
      turnId,
      requestId: 'req-epoch',
      epoch: 'epoch-old',
      decision: 'approve',
      chatId: coord.chatId!,
      senderId: 'owner',
    }),
    /Approval task association expired/,
  );

  await fx.loop.approve({
    id: 'act-live',
    taskId: coord.id,
    threadId: coord.threadId!,
    turnId,
    requestId: 'req-epoch',
    epoch: 'epoch-new',
    decision: 'approve',
    chatId: coord.chatId!,
    senderId: 'owner',
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();
  assert.equal(fx.codex.approvals.length, 1);
  assert.equal(fx.codex.approvals[0]?.request.connectionEpoch, 'epoch-new');
});

test('coordinator: restart with a processing approval marks it uncertain without re-approving and transitions card status', async t => {
  const fx = await fixture(t);
  const coord = fx.coordinator();
  assert.ok(coord.threadId);
  assert.ok(coord.chatId);
  const turnId = fx.codex.snapshot(coord.threadId).turnId!;

  const req = approvalRequest(coord.threadId, turnId, { id: 'req-crash' });
  fx.codex.snapshot(coord.threadId).requests = [req];
  await fx.loop.tick();

  const queued = fx.loop.store.outbox.queueApproval({
    id: 'act-crash',
    taskId: coord.id,
    threadId: coord.threadId,
    turnId,
    requestId: req.id,
    epoch: req.connectionEpoch,
    decision: 'approve',
    chatId: coord.chatId,
    senderId: 'owner',
  });
  assert.equal(queued, true);
  const approvalRow = fx.loop.store.outbox.approvals(coord.id).find(item => item.action.requestId === req.id);
  assert.ok(approvalRow);
  fx.loop.store.outbox.markApproval(approvalRow.id, 'processing');

  await fx.restart();

  assert.equal(fx.codex.approvals.length, 0, 'must never replay an in-flight approval across restart');
  const afterApproval = fx.loop.store.outbox.approvals(coord.id).find(item => item.id === approvalRow.id);
  assert.equal(afterApproval?.status, 'uncertain');
  const card = fx.loop.store.outbox.interruptCardForRequest(req.id, {
    actorId: coord.id,
    connectionEpoch: req.connectionEpoch,
    groupGeneration: 0,
  });
  assert.equal(card?.status, 'uncertain');
  assert.equal(fx.feishu.sent.some(msg => msg.chatId === coord.chatId && msg.text.includes('工具审批结果不确定')), true);
});

test('coordinator: interrupt card lookup never leaks across actors sharing the same requestId', async t => {
  const fx = await fixture(t, { extraProject: true });
  const coordA = fx.coordinator('intr');
  const coordB = fx.coordinator('intr-b');
  assert.ok(coordA.threadId && coordA.chatId);
  assert.ok(coordB.threadId && coordB.chatId);
  const turnA = fx.codex.snapshot(coordA.threadId).turnId!;
  const turnB = fx.codex.snapshot(coordB.threadId).turnId!;

  const reqA = approvalRequest(coordA.threadId, turnA, { id: 'shared-req-1', connectionEpoch: 'fake-epoch' });
  const reqB = approvalRequest(coordB.threadId, turnB, { id: 'shared-req-1', connectionEpoch: 'fake-epoch' });
  fx.codex.snapshot(coordA.threadId).requests = [reqA];
  await fx.loop.tick();

  const cardA = fx.loop.store.outbox.interruptCardForRequest('shared-req-1', { actorId: coordA.id });
  assert.ok(cardA);
  fx.loop.store.outbox.updateInterruptCard(cardA.id, { messageId: 'msg-card-a' });

  const updatedB = fx.loop.store.actors.task(coordB.id);
  updatedB.requests = [reqB];
  fx.loop.store.actors.saveTask(updatedB);
  fx.codex.snapshot(coordB.threadId).requests = [reqB];

  await fx.loop.approve({
    id: 'act-actor-b',
    taskId: coordB.id,
    threadId: coordB.threadId,
    turnId: turnB,
    requestId: 'shared-req-1',
    epoch: 'fake-epoch',
    decision: 'approve',
    chatId: coordB.chatId,
    senderId: 'owner',
    messageId: 'msg-card-b',
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();
  assert.equal(fx.codex.approvals.some(item => item.request.threadId === coordB.threadId), true);
  assert.equal(fx.loop.store.outbox.interruptCard(cardA.id)?.status, 'pending');
});

test('coordinator: approval confirmation, expiration, and stale-epoch disappearance push remote Feishu card updates and close cards', async t => {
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

  const coord = fx.coordinator();
  assert.ok(coord.threadId && coord.chatId);
  const turnId = fx.codex.snapshot(coord.threadId).turnId!;

  const req1 = approvalRequest(coord.threadId, turnId, { id: 'req-confirm' });
  fx.codex.snapshot(coord.threadId).requests = [req1];
  await fx.loop.tick();

  const card1 = fx.loop.store.outbox.interruptCardForRequest(req1.id, { actorId: coord.id });
  assert.ok(card1?.cardId && card1.messageId);
  await fx.loop.approve({
    id: 'act-confirm',
    taskId: coord.id,
    threadId: coord.threadId,
    turnId,
    requestId: req1.id,
    epoch: req1.connectionEpoch,
    decision: 'approve',
    chatId: coord.chatId,
    senderId: 'owner',
    messageId: card1.messageId,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.loop.store.outbox.interruptCard(card1.id)?.status, 'confirmed');
  const confirmUpdate = fx.feishu.cardUpdates.find(update => update.cardId === card1.cardId);
  assert.ok(confirmUpdate);
  assert.equal(confirmUpdate.closed, true);
  assert.match(confirmUpdate.content, /已批准.*已确认/);
  assert.ok(confirmUpdate.sequence > 1);

  const req2 = approvalRequest(coord.threadId, turnId, { id: 'req-vanish', connectionEpoch: 'epoch-before-restart' });
  fx.codex.snapshot(coord.threadId).requests = [req2];
  await fx.loop.tick();
  const card2 = fx.loop.store.outbox.interruptCardForRequest(req2.id, { actorId: coord.id });
  assert.ok(card2?.cardId);
  assert.equal(card2.status, 'pending');

  fx.codex.snapshot(coord.threadId).requests = [];
  await fx.loop.tick();
  assert.equal(fx.loop.store.outbox.interruptCard(card2.id)?.status, 'expired');
  const vanishUpdate = fx.feishu.cardUpdates.find(update => update.cardId === card2.cardId);
  assert.ok(vanishUpdate);
  assert.equal(vanishUpdate.closed, true);
  assert.match(vanishUpdate.content, /已失效/);

  const req3 = approvalRequest(coord.threadId, turnId, { id: 'req-ttl' });
  fx.codex.snapshot(coord.threadId).requests = [req3];
  await fx.loop.tick();
  const card3 = fx.loop.store.outbox.interruptCardForRequest(req3.id, { actorId: coord.id });
  assert.ok(card3?.cardId && card3.messageId);
  fx.loop.store.outbox.updateInterruptCard(card3.id, { expiresAt: Date.now() - 1_000 });

  await assert.rejects(
    () => fx.loop.approve({
      id: 'act-ttl',
      taskId: coord.id,
      threadId: coord.threadId!,
      turnId,
      requestId: req3.id,
      epoch: req3.connectionEpoch,
      decision: 'approve',
      chatId: coord.chatId!,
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
  assert.equal(fx.codex.snapshot(coord.threadId).requests.length, 0);
});

for (const requestKind of ['approval', 'permissions'] as const) {
  test(`worker (${requestKind}): records dashboard-only interrupt card with zero Worker groups, deduplicates coordinator reminder, rejects forged Feishu callback, and completes approve/reject`, async t => {
    const fx = await fixture(t);
    const coord = fx.coordinator();
    assert.ok(coord.chatId);

    const biz = fx.loop.store.projects.createBusinessTask('intr', coord.id, {
      kind: 'coordinator-goal',
      coordinatorTaskId: coord.id,
      version: 1,
      key: `biz-${requestKind}`,
      text: `执行 ${requestKind} 审批任务`,
      createdAt: Date.now(),
    });
    const worker = await dispatchWorker(fx.loop, `Run worker needing ${requestKind}`, { requestId: `wb-${requestKind}-1` });
    fx.loop.store.projects.assignBusinessTask('intr', biz.id, worker.id, coord.id);
    assert.ok(worker.threadId);
    assert.equal(worker.chatId, null);
    const turnId = fx.codex.snapshot(worker.threadId).turnId!;

    const makeReq = (id: string, prompt: string) => requestKind === 'approval'
      ? approvalRequest(worker.threadId!, turnId, { id, prompt })
      : permissionsRequest(worker.threadId!, turnId, { id, prompt });

    const reqApprove = makeReq(`w-${requestKind}-approve`, `Please approve ${requestKind} step 1`);
    fx.codex.snapshot(worker.threadId).requests = [reqApprove];
    await fx.loop.tick();
    await fx.loop.tick();
    await fx.loop.lanes.drain();

    assert.equal(workerGroupCount(fx.loop, fx.feishu), 0, 'Worker approval must never create a Worker Feishu group');
    assert.equal(fx.loop.store.actors.task(worker.id).chatId, null);
    assert.equal(fx.feishu.approvals.length, 0, 'Worker approval must never send a Feishu approval card');

    const card = fx.loop.store.outbox.interruptCardForRequest(reqApprove.id, { actorId: worker.id });
    assert.ok(card);
    assert.equal(card.chatId, 'dashboard');
    assert.equal(card.cardId, null);
    assert.equal(card.status, 'pending');

    const reminders = fx.feishu.sent.filter(msg =>
      msg.chatId === coord.chatId && msg.text.includes(worker.id) && msg.text.includes(`Please approve ${requestKind} step 1`));
    assert.equal(reminders.length, 1, 'repeated tick() calls must not enqueue duplicate coordinator reminders');
    assert.ok(reminders[0]!.text.includes(biz.title), 'reminder should include business task title');
    assert.ok(!reminders[0]!.text.includes('applink.feishu.cn'), 'reminder must not include applink.feishu.cn');

    await assert.rejects(
      () => fx.loop.approve({
        id: `forged-feishu-${requestKind}`,
        taskId: worker.id,
        threadId: worker.threadId!,
        turnId,
        requestId: reqApprove.id,
        epoch: reqApprove.connectionEpoch,
        decision: 'approve',
        chatId: 'dashboard',
        senderId: 'owner',
      }),
      /Approval task association expired/,
    );
    assert.equal(fx.codex.approvals.length, 0);

    const problemsBefore = fx.loop.store.diagnostics().length;
    await fx.loop.workbench.respondApproval({
      taskId: worker.id,
      threadId: worker.threadId,
      turnId,
      requestId: reqApprove.id,
      epoch: reqApprove.connectionEpoch,
      decision: 'approve',
      idempotencyKey: `dash-approve-${requestKind}`,
    });
    await fx.loop.lanes.drain();
    await fx.loop.tick();

    assert.equal(fx.codex.approvals.length, 1);
    assert.equal(fx.codex.approvals[0]?.decision, 'approve');
    assert.equal(fx.loop.store.outbox.interruptCard(card.id)?.status, 'confirmed');
    assert.equal(fx.feishu.cardUpdates.length, 0);
    assert.equal(fx.loop.store.diagnostics().length, problemsBefore);

    const reqReject = makeReq(`w-${requestKind}-reject`, `Please review ${requestKind} step 2`);
    fx.codex.snapshot(worker.threadId).requests = [reqReject];
    await fx.loop.tick();
    await fx.loop.lanes.drain();

    const rejectCard = fx.loop.store.outbox.interruptCardForRequest(reqReject.id, { actorId: worker.id });
    assert.ok(rejectCard);
    assert.equal(rejectCard.chatId, 'dashboard');
    assert.equal(rejectCard.cardId, null);
    assert.equal(rejectCard.status, 'pending');

    await fx.loop.workbench.respondApproval({
      taskId: worker.id,
      threadId: worker.threadId,
      turnId,
      requestId: reqReject.id,
      epoch: reqReject.connectionEpoch,
      decision: 'reject',
      idempotencyKey: `dash-reject-${requestKind}`,
    });
    await fx.loop.lanes.drain();
    await fx.loop.tick();

    assert.equal(fx.codex.approvals.length, 2);
    assert.equal(fx.codex.approvals[1]?.decision, 'reject');
    assert.equal(fx.loop.store.outbox.interruptCard(rejectCard.id)?.status, 'rejected');
    assert.equal(workerGroupCount(fx.loop, fx.feishu), 0);
    assert.equal(fx.loop.store.diagnostics().length, problemsBefore);
  });
}

test('worker: workbench approval card expiration, request disappearance, and restart with processing approval succeed cleanly without Worker groups', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Worker approval edge cases', { requestId: 'wb-edge-1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const reqExpire = approvalRequest(worker.threadId, turnId, { id: 'w-req-expire' });
  fx.codex.snapshot(worker.threadId).requests = [reqExpire];
  await fx.loop.tick();
  const expireCard = fx.loop.store.outbox.interruptCardForRequest(reqExpire.id, { actorId: worker.id });
  assert.ok(expireCard);
  assert.equal(expireCard.chatId, 'dashboard');
  fx.loop.store.outbox.updateInterruptCard(expireCard.id, { expiresAt: Date.now() - 1_000 });

  await fx.loop.tick();
  assert.equal(fx.loop.store.outbox.interruptCard(expireCard.id)?.status, 'expired');
  assert.ok(
    fx.codex.approvals.some(item => item.request.id === reqExpire.id && item.decision === 'reject'),
    'expired live worker native approval must be rejected cleanly',
  );

  const reqVanish = permissionsRequest(worker.threadId, turnId, { id: 'w-req-vanish' });
  fx.codex.snapshot(worker.threadId).requests = [reqVanish];
  await fx.loop.tick();
  const vanishCard = fx.loop.store.outbox.interruptCardForRequest(reqVanish.id, { actorId: worker.id });
  assert.ok(vanishCard);
  assert.equal(vanishCard.status, 'pending');

  fx.codex.snapshot(worker.threadId).requests = [];
  await fx.loop.tick();
  assert.equal(fx.loop.store.outbox.interruptCard(vanishCard.id)?.status, 'expired');

  const reqCrash = approvalRequest(worker.threadId, turnId, { id: 'w-req-crash' });
  fx.codex.snapshot(worker.threadId).requests = [reqCrash];
  await fx.loop.tick();
  const crashCard = fx.loop.store.outbox.interruptCardForRequest(reqCrash.id, { actorId: worker.id });
  assert.ok(crashCard);

  const queued = fx.loop.store.outbox.queueApproval({
    id: 'w-act-crash',
    taskId: worker.id,
    threadId: worker.threadId,
    turnId,
    requestId: reqCrash.id,
    epoch: reqCrash.connectionEpoch,
    decision: 'approve',
    chatId: 'dashboard',
    senderId: 'dashboard:operator:crash',
  });
  assert.equal(queued, true);
  const approvalRow = fx.loop.store.outbox.approvals(worker.id).find(item => item.action.requestId === reqCrash.id);
  assert.ok(approvalRow);
  fx.loop.store.outbox.markApproval(approvalRow.id, 'processing');

  const approvalsBeforeRestart = fx.codex.approvals.length;
  await fx.restart();

  assert.equal(fx.codex.approvals.length, approvalsBeforeRestart, 'must not replay processing worker approval across restart');
  assert.equal(fx.loop.store.outbox.approvals(worker.id).find(item => item.id === approvalRow.id)?.status, 'uncertain');
  assert.equal(fx.loop.store.outbox.interruptCard(crashCard.id)?.status, 'uncertain');
  assert.equal(workerGroupCount(fx.loop, fx.feishu), 0);
  assert.equal(fx.feishu.approvals.length, 0);
});
