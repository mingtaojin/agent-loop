import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { PendingRequest } from '../src/domain.js';
import type { ExecutionCapabilities } from '../src/execution.js';
import { dispatchWorker, testProject, tickWithCoordinator, workerGroupCount } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

class ConfigurableCodexFake extends CodexFake {
  capabilities?: ExecutionCapabilities;
  constructor(capabilities?: ExecutionCapabilities) {
    super();
    if (capabilities) this.capabilities = capabilities;
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, description = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

async function workbenchFixture(
  t: TestContext,
  options: { capabilities?: ExecutionCapabilities } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-commands-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    projects: [testProject(root)],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  let cardSeq = 0;
  feishu.sendApproval = async input => {
    feishu.approvals.push(structuredClone(input));
    cardSeq++;
    return {
      kind: 'native_approval',
      requestId: input.request.id,
      cardId: `card-${cardSeq}`,
      messageId: `om-card-${cardSeq}`,
      sequence: 1,
      uuid: `uuid-${cardSeq}`,
    };
  };
  const codex = new ConfigurableCodexFake(options.capabilities);
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.workbench,
    dataDir: config.dataDir,
    port: 0,
    host: '127.0.0.1',
  });
  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  await loop.projects.ensure();
  await loop.tick();
  const project = loop.store.projects.routing('fixture');
  assert.ok(project, 'fixture project should be initialized');
  return { root, config, github, feishu, codex, loop, dashboard, projectId: project.id, coordinatorTaskId: project.coordinatorTaskId };
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const parsed = await response.json() as Record<string, unknown>;
  return { status: response.status, headers: response.headers, body: parsed };
}

function approvalRequest(threadId: string, turnId: string, overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    id: 'req-approve-1',
    threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Allow executing database migration?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'npm run migrate' },
    isBlocking: true,
    ...overrides,
  };
}

test('worker native approval and permissions requests create zero Worker groups, post coordinator reminders, and complete approve/reject/idempotency/409 via dashboard API', async t => {
  const fx = await workbenchFixture(t);
  const coordTask = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coordTask.chatId);

  const worker = await dispatchWorker(fx.loop, 'Run migration script', { requestId: 'wb-app-1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const req = approvalRequest(worker.threadId, turnId);
  fx.codex.snapshot(worker.threadId).requests = [req];
  await fx.loop.tick();
  await fx.loop.lanes.drain();

  assert.equal(workerGroupCount(fx.loop, fx.feishu), 0);
  assert.equal(fx.loop.store.actors.task(worker.id).chatId, null);
  assert.equal(fx.feishu.approvals.length, 0);
  assert.ok(
    fx.feishu.sent.some(msg => msg.chatId === coordTask.chatId && msg.text.includes(worker.id) && msg.text.includes('Allow executing database migration?') && !msg.text.includes('applink.feishu.cn')),
    'Coordinator project group must receive workbench approval reminder without applink',
  );
  const openCard = fx.loop.store.outbox.interruptCardForRequest(req.id, { actorId: worker.id });
  assert.ok(openCard);
  assert.equal(openCard.chatId, 'dashboard');
  assert.equal(openCard.cardId, null);
  assert.equal(openCard.status, 'pending');

  const payload = {
    requestId: req.id,
    threadId: req.threadId,
    turnId: req.turnId,
    epoch: req.connectionEpoch,
    decision: 'approve',
  };
  const first = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
    payload,
    { 'Idempotency-Key': 'approve-key-1' },
  );
  assert.equal(first.status, 200);
  assert.equal(first.body.accepted, true);
  assert.equal(first.body.duplicate, false);
  assert.equal(first.body.decision, 'approve');

  await waitFor(() => fx.codex.approvals.length === 1, 3_000, 'worker approval resolution');
  await fx.loop.lanes.drain();

  assert.equal(fx.codex.approvals.length, 1);
  assert.equal(fx.codex.approvals[0]?.decision, 'approve');
  assert.equal(fx.codex.approvals[0]?.request.id, req.id);
  assert.equal(fx.loop.store.outbox.interruptCard(openCard.id)?.status, 'confirmed');
  assert.equal(fx.feishu.cardUpdates.length, 0);

  const replay = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
    payload,
    { 'Idempotency-Key': 'approve-key-1' },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.accepted, true);
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.decision, 'approve');
  assert.equal(replay.body.status, 'confirmed');
  assert.equal(fx.codex.approvals.length, 1);

  const conflictKey = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
    { ...payload, decision: 'reject' },
    { 'Idempotency-Key': 'approve-key-1' },
  );
  assert.equal(conflictKey.status, 409);

  const otherKey = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
    payload,
    { 'Idempotency-Key': 'approve-key-2' },
  );
  assert.equal(otherKey.status, 409);

  const permReq = approvalRequest(worker.threadId, turnId, {
    id: 'req-perm-wb-1',
    kind: 'permissions',
    prompt: 'Allow elevated filesystem write?',
    method: 'item/permissions/requestApproval',
    payload: { scope: 'fs-write' },
  });
  fx.codex.snapshot(worker.threadId).requests = [permReq];
  await fx.loop.tick();
  await fx.loop.lanes.drain();

  assert.equal(workerGroupCount(fx.loop, fx.feishu), 0);
  assert.equal(fx.feishu.approvals.length, 0);
  assert.ok(
    fx.feishu.sent.some(msg => msg.chatId === coordTask.chatId && msg.text.includes('权限确认') && msg.text.includes('Allow elevated filesystem write?')),
  );
  const permCard = fx.loop.store.outbox.interruptCardForRequest(permReq.id, { actorId: worker.id });
  assert.equal(permCard?.chatId, 'dashboard');
  assert.equal(permCard?.cardId, null);

  const [raceA, raceB] = await Promise.all([
    postJson(
      `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
      { requestId: permReq.id, threadId: permReq.threadId, turnId: permReq.turnId, epoch: permReq.connectionEpoch, decision: 'reject' },
      { 'Idempotency-Key': 'perm-race-a' },
    ),
    postJson(
      `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
      { requestId: permReq.id, threadId: permReq.threadId, turnId: permReq.turnId, epoch: permReq.connectionEpoch, decision: 'reject' },
      { 'Idempotency-Key': 'perm-race-b' },
    ),
  ]);
  const statuses = [raceA.status, raceB.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], 'Concurrent worker dashboard approvals must accept exactly one winner');

  await waitFor(() => fx.codex.approvals.length === 2, 3_000, 'worker permissions rejection');
  await fx.loop.lanes.drain();
  assert.equal(fx.codex.approvals[1]?.decision, 'reject');
  assert.equal(fx.codex.approvals[1]?.request.id, permReq.id);
  assert.equal(fx.loop.store.outbox.interruptCard(permCard!.id)?.status, 'rejected');
  assert.equal(workerGroupCount(fx.loop, fx.feishu), 0);
});

test('coordinator: concurrent race between Feishu approval and dashboard approval allows exactly one winner, closes Feishu card, and calls respondApproval once', async t => {
  const fx = await workbenchFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId);
  assert.ok(coord.chatId);
  const turnId = fx.codex.snapshot(coord.threadId).turnId!;

  const req = approvalRequest(coord.threadId, turnId, { id: 'req-race-1' });
  fx.codex.snapshot(coord.threadId).requests = [req];
  await fx.loop.tick();

  assert.equal(fx.feishu.approvals.length, 1);
  const openCard = fx.loop.store.outbox.interruptCardForRequest(req.id, { actorId: coord.id });
  assert.ok(openCard?.cardId);

  const feishuPromise = fx.loop.approve({
    id: 'feishu-click-race',
    taskId: coord.id,
    threadId: req.threadId,
    turnId: req.turnId,
    requestId: req.id,
    epoch: req.connectionEpoch,
    decision: 'approve',
    chatId: coord.chatId,
    senderId: 'owner',
  });
  const dashboardPromise = postJson(
    `${fx.dashboard.url}/api/tasks/${coord.id}/approvals`,
    {
      requestId: req.id,
      threadId: req.threadId,
      turnId: req.turnId,
      epoch: req.connectionEpoch,
      decision: 'reject',
    },
    { 'Idempotency-Key': 'dash-race-1' },
  );

  const [feishuSettled, dashboardRes] = await Promise.all([
    feishuPromise.then(() => ({ ok: true as const }), error => ({ ok: false as const, error })),
    dashboardPromise,
  ]);

  const feishuWon = feishuSettled.ok;
  const dashboardWon = dashboardRes.status === 200;
  assert.notEqual(feishuWon, dashboardWon, 'Exactly one channel must win the approval race');
  if (feishuWon) {
    assert.equal(dashboardRes.status, 409);
  } else {
    assert.match(String(feishuSettled.error), /Approval action was already received/);
  }

  await waitFor(() => fx.codex.approvals.length === 1 && fx.feishu.cardUpdates.length >= 1, 3_000, 'single execution approval and card close');
  await fx.loop.lanes.drain();
  await fx.loop.tick();
  assert.equal(fx.codex.approvals.length, 1);
  assert.ok(fx.feishu.cardUpdates.some(update => update.cardId === openCard.cardId && update.closed === true));
});

test('actor control supports release_uncertain (idempotent), pause, and resume via HTTP API', async t => {
  const fx = await workbenchFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Barrier control worker', { requestId: 'wb-ctrl-1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  fx.codex.complete(worker.threadId, 'initial complete');
  await fx.loop.tick();

  fx.loop.store.mailbox.receive(worker.id, {
    id: 'barrier-input-1',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'Uncertain message',
    attachments: [],
    createdAt: Date.now() - 1_000,
  }, 'user');
  fx.loop.store.mailbox.markInput('barrier-input-1', 'uncertain', 'Lost turn ack');

  fx.loop.store.mailbox.receive(worker.id, {
    id: 'followup-held-1',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'Follow-up after barrier release',
    attachments: [],
    createdAt: Date.now(),
  }, 'user');
  fx.loop.store.mailbox.markInput('followup-held-1', 'held');

  const taskBefore = fx.loop.store.actors.task(worker.id);
  fx.loop.store.actors.saveTask({ ...taskBefore, executionStatus: 'unknown', updatedAt: Date.now() });

  const startsBefore = fx.codex.starts.filter(call => call.threadId === worker.threadId).length;
  const released = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/control`,
    { action: 'release_uncertain', reason: '已核对无副作用' },
    { 'Idempotency-Key': 'ctrl-rel-1' },
  );
  assert.equal(released.status, 200);
  assert.equal(released.body.ok, true);
  assert.equal(released.body.action, 'release_uncertain');
  assert.equal(released.body.releasedCount, 1);
  assert.equal(released.body.resumedHeldCount, 1);

  const droppedBarrier = fx.loop.store.mailbox.input(worker.id, 'barrier-input-1');
  assert.equal(droppedBarrier?.status, 'dropped');
  assert.equal(droppedBarrier?.error, '已核对无副作用');

  const deliveredFollowup = fx.loop.store.mailbox.input(worker.id, 'followup-held-1');
  assert.equal(deliveredFollowup?.status, 'delivered');
  assert.equal(fx.codex.starts.filter(call => call.threadId === worker.threadId).length, startsBefore + 1);

  const releasedAgain = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/control`,
    { action: 'release_uncertain', reason: '已核对无副作用' },
  );
  assert.equal(releasedAgain.status, 200);
  assert.equal(releasedAgain.body.releasedCount, 0);
  assert.equal(releasedAgain.body.resumedHeldCount, 0);

  const paused = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/control`,
    { action: 'pause', reason: '维护窗口暂停' },
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.body.status, 'paused');
  assert.equal(fx.loop.store.actors.task(worker.id).reason, '维护窗口暂停');
  assert.ok(fx.codex.interrupts.some(item => item.threadId === worker.threadId));

  const resumed = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/control`,
    { action: 'resume' },
  );
  assert.equal(resumed.status, 200);
  assert.notEqual(resumed.body.status, 'paused');
  assert.equal(fx.loop.store.actors.task(worker.id).reason, null);
});

test('business task lifecycle updates version, releases idle worker thread, mirrors to Feishu, rejects stale versions, and supports idempotent retry and reopen', async t => {
  const fx = await workbenchFixture(t);
  const coordTask = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coordTask.chatId);

  const dispatchReceipt = z.object({ taskId: z.string(), businessTaskId: z.string() }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'disp-biz-1',
        title: '升级日志采集链路',
        prompt: '实现日志采集升级',
        execution: testExecution.worker,
        newTask: {
          title: '升级日志采集链路',
          source: { kind: 'manual' },
        },
      },
    }),
  );
  await tickWithCoordinator(fx.loop);
  const worker = fx.loop.store.actors.task(dispatchReceipt.taskId);
  assert.ok(worker.threadId);
  fx.codex.complete(worker.threadId, '升级完成');
  await fx.loop.tick();

  const initialBiz = fx.loop.store.projects.findBusinessTask(dispatchReceipt.businessTaskId);
  assert.ok(initialBiz);
  const initialVersion = initialBiz.version;

  const stale = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion + 99,
      lifecycle: { kind: 'close', outcome: 'delivered', summary: '过期的版本提交', autoFinishWorkers: true },
      mirrorToFeishu: true,
    },
    { 'Idempotency-Key': 'lc-stale-1' },
  );
  assert.equal(stale.status, 409);

  const feishuSentBefore = fx.feishu.sent.length;
  const delivered = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion,
      lifecycle: { kind: 'close', outcome: 'delivered', summary: '全部检查已通过，交付完成', autoFinishWorkers: true },
      mirrorToFeishu: true,
    },
    { 'Idempotency-Key': 'lc-deliver-1' },
  );
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.ok, true);
  assert.equal(delivered.body.mirrored, true);
  const updatedBiz = delivered.body.businessTask as { version: number; declaredStatus: string; closureOutcome: string | null; summary: string };
  assert.equal(updatedBiz.version, initialVersion + 1);
  assert.equal(updatedBiz.declaredStatus, 'closed');
  assert.equal(updatedBiz.closureOutcome, 'delivered');
  assert.equal(updatedBiz.summary, '全部检查已通过，交付完成');

  await waitFor(
    () => fx.codex.releasedThreads.includes(worker.threadId!) && fx.feishu.sent.length > feishuSentBefore,
    3_000,
    'worker thread release and Feishu lifecycle mirror',
  );
  await fx.loop.lanes.drain();

  const lifecycleMirrors = fx.feishu.sent.filter(msg =>
    msg.chatId === coordTask.chatId && msg.text.includes('已标记为已交付') && msg.text.includes('全部检查已通过，交付完成'));
  assert.equal(lifecycleMirrors.length, 1);

  const retry = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion,
      lifecycle: { kind: 'close', outcome: 'delivered', summary: '全部检查已通过，交付完成', autoFinishWorkers: true },
      mirrorToFeishu: true,
    },
    { 'Idempotency-Key': 'lc-deliver-1' },
  );
  assert.equal(retry.status, 200);
  assert.equal((retry.body.businessTask as { version: number }).version, initialVersion + 1);
  await fx.loop.lanes.drain();
  const mirrorsAfterRetry = fx.feishu.sent.filter(msg =>
    msg.chatId === coordTask.chatId && msg.text.includes('已标记为已交付') && msg.text.includes('全部检查已通过，交付完成'));
  assert.equal(mirrorsAfterRetry.length, 1);

  const conflictingRetry = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion,
      lifecycle: { kind: 'close', outcome: 'abandoned', summary: '改为放弃', autoFinishWorkers: true },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'lc-deliver-1' },
  );
  assert.equal(conflictingRetry.status, 409);

  const reopened = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion + 1,
      lifecycle: { kind: 'reopen', status: 'open', summary: '需要补充性能回归验证' },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'lc-reopen-1' },
  );
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.mirrored, false);
  const reopenedBiz = reopened.body.businessTask as { version: number; declaredStatus: string; closureOutcome: string | null; summary: string };
  assert.equal(reopenedBiz.version, initialVersion + 2);
  assert.equal(reopenedBiz.declaredStatus, 'open');
  assert.equal(reopenedBiz.closureOutcome, null);
  assert.equal(reopenedBiz.summary, '需要补充性能回归验证');
});

test('workbench business task close enforces Invariant 3: returns 409 on active workers or open decisions unless explicit flags are supplied', async t => {
  const fx = await workbenchFixture(t);
  const dispatchReceipt = z.object({ taskId: z.string(), businessTaskId: z.string() }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'inv3-disp-1',
        title: '不变量 3 校验任务',
        prompt: '执行不变量 3 验证任务',
        execution: testExecution.worker,
        newTask: { title: '不变量 3 校验任务', source: { kind: 'manual' } },
      },
    }),
  );
  await tickWithCoordinator(fx.loop);
  const worker = fx.loop.store.actors.task(dispatchReceipt.taskId);
  assert.ok(worker.threadId);
  assert.equal(worker.status, 'running');

  const bizId = dispatchReceipt.businessTaskId;
  const bizV1 = fx.loop.store.projects.findBusinessTask(bizId)!;

  // 1. Running worker blocks close even when autoFinishWorkers=true.
  const whileRunning = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(bizId)}/lifecycle`,
    {
      expectedVersion: bizV1.version,
      lifecycle: { kind: 'close', outcome: 'handed_off', summary: '尝试在运行中结单', autoFinishWorkers: true },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'inv3-running-1' },
  );
  assert.equal(whileRunning.status, 409);

  // Stop worker (idle, still formally active) + open a decision on the business task.
  fx.codex.complete(worker.threadId, '阶段完成，等待拍板');
  await fx.loop.tick();
  const decReceipt = z.object({ decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'inv3-dec-1',
        title: '是否转交外部团队',
        summary: '确认是否直接转交处理。',
        businessTaskId: bizV1.id,
        options: [{ id: 'handoff', label: '转交处理', recommended: true }],
        mirrorToFeishu: false,
      },
    }),
  );

  // 2. Active stopped worker without autoFinishWorkers -> 409.
  const noAutoFinish = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(bizId)}/lifecycle`,
    {
      expectedVersion: bizV1.version,
      lifecycle: { kind: 'close', outcome: 'handed_off', summary: '准备转交' },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'inv3-no-autofinish' },
  );
  assert.equal(noAutoFinish.status, 409);

  // 3. With autoFinishWorkers=true but missing dismissOpenDecisionsReason -> 409 on open decision.
  const noDismissReason = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(bizId)}/lifecycle`,
    {
      expectedVersion: bizV1.version,
      lifecycle: { kind: 'close', outcome: 'handed_off', summary: '准备转交', autoFinishWorkers: true },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'inv3-no-dismiss' },
  );
  assert.equal(noDismissReason.status, 409);
  assert.equal(fx.loop.store.actors.isCompleted(worker.id), false, 'failed close must not partially finish worker');
  assert.equal(fx.loop.store.projects.findDecision(decReceipt.decision.id)?.status, 'open');

  // 4. Providing both autoFinishWorkers=true and dismissOpenDecisionsReason succeeds atomically.
  const closed = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(bizId)}/lifecycle`,
    {
      expectedVersion: bizV1.version,
      lifecycle: {
        kind: 'close',
        outcome: 'handed_off',
        summary: '已转交平台团队跟进',
        autoFinishWorkers: true,
        dismissOpenDecisionsReason: '任务已转交，原待拍板不再需要',
      },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'inv3-ok-1' },
  );
  assert.equal(closed.status, 200);
  const closedBiz = closed.body.businessTask as { declaredStatus: string; closureOutcome: string | null; summary: string };
  assert.equal(closedBiz.declaredStatus, 'closed');
  assert.equal(closedBiz.closureOutcome, 'handed_off');
  assert.equal(closedBiz.summary, '已转交平台团队跟进');
  assert.equal(fx.loop.store.actors.isCompleted(worker.id), true);
  assert.equal(fx.loop.store.projects.findDecision(decReceipt.decision.id)?.status, 'dismissed');
});

test('coordinator chat persists dashboard input, correlates business task, mirrors to Feishu without backfill loop, and enforces idempotency', async t => {
  const fx = await workbenchFixture(t);
  const coordTask = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coordTask.threadId && coordTask.chatId);
  fx.codex.complete(coordTask.threadId, 'ready');
  await fx.loop.tick();

  const globalRes = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '请汇总当前项目进展', mirrorToFeishu: true, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'msg-global-1' },
  );
  assert.equal(globalRes.status, 200);
  assert.equal(globalRes.body.accepted, true);
  assert.equal(globalRes.body.duplicate, false);
  assert.equal(globalRes.body.inputId, 'dashboard:msg-global-1');
  assert.equal(globalRes.body.mirrored, true);
  assert.equal(globalRes.body.interrupted, false);

  await waitFor(
    () => fx.feishu.sent.some(m => m.chatId === coordTask.chatId && m.text.includes('[工作台 -> 协调者]') && m.text.includes('请汇总当前项目进展')),
    3_000,
    'Feishu mirror flush for global message',
  );
  await fx.loop.lanes.drain();

  const savedGlobal = fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:msg-global-1');
  assert.ok(savedGlobal);
  assert.equal(savedGlobal.message.senderId, 'owner');
  assert.equal(savedGlobal.provenance.kind, 'user');

  const coordDetail = await (await fetch(`${fx.dashboard.url}/api/tasks/${fx.coordinatorTaskId}`)).json() as {
    messages: Array<{ id: string; channel: string }>;
  };
  assert.equal(coordDetail.messages.find(m => m.id === 'dashboard:msg-global-1')?.channel, 'dashboard');

  const mirrorCountBefore = fx.feishu.sent.length;
  const dup = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '请汇总当前项目进展', mirrorToFeishu: true, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'msg-global-1' },
  );
  assert.equal(dup.status, 200);
  assert.equal(dup.body.duplicate, true);
  assert.equal(dup.body.mirrored, false);
  assert.equal(fx.feishu.sent.length, mirrorCountBefore);

  const conflict = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '完全不同的消息', mirrorToFeishu: false, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'msg-global-1' },
  );
  assert.equal(conflict.status, 409);

  const mirroredMsg = fx.feishu.sent.find(m => m.text.includes('[工作台 -> 协调者]'))!;
  fx.feishu.offline.push({
    id: 'om-bot-mirror-1',
    chatId: coordTask.chatId,
    senderId: 'bot:app',
    chatType: 'group',
    text: mirroredMsg.text,
    attachments: [],
    createdAt: Date.now(),
  });
  const mailboxCountBefore = fx.loop.store.mailbox.inputs(fx.coordinatorTaskId).length;
  await fx.loop.recover();
  assert.equal(fx.loop.store.mailbox.inputs(fx.coordinatorTaskId).length, mailboxCountBefore);

  const { businessTask: biz } = fx.loop.store.projects.createBusinessTask({
    projectId: fx.projectId,
    coordinatorTaskId: fx.coordinatorTaskId,
    title: '索引优化任务',
    source: { kind: 'manual', createdAt: Date.now() },
  });
  const scopedRes = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '优先排查慢查询 SQL', businessTaskId: biz.id, mirrorToFeishu: true, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'msg-biz-1' },
  );
  assert.equal(scopedRes.status, 200);
  assert.equal(scopedRes.body.businessTaskId, biz.id);
  await fx.loop.lanes.drain();

  const bizDetail = await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as {
    timeline: Array<{ id: string; kind: string; text: string; meta?: { channel?: string } }>;
  };
  const correlated = bizDetail.timeline.find(entry => entry.id === 'input:dashboard:msg-biz-1');
  assert.ok(correlated, 'Business-task-scoped workbench message must correlate into business task timeline');
  assert.equal(correlated.meta?.channel, 'dashboard');
  assert.match(correlated.text, /优先排查慢查询 SQL/);
});

test('coordinator chat respects interruptCurrentTurn=false on non-steer adapters and cleanly interrupts without recovery fault when interruptCurrentTurn=true', async t => {
  const fx = await workbenchFixture(t, {
    capabilities: {
      backend: 'codex',
      supportsMidTurnSteer: false,
      supportsNativeApprovals: true,
      supportsNativeQuestions: true,
      supportsStatelessTitle: true,
      ownsCanonicalHistory: true,
    },
  });
  const coordTask = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coordTask.threadId);
  assert.equal(fx.codex.snapshot(coordTask.threadId).status, 'running');
  const firstTurnId = fx.codex.snapshot(coordTask.threadId).turnId!;

  const queuedRes = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '排队等待当前回合结束', mirrorToFeishu: false, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'msg-queue-1' },
  );
  assert.equal(queuedRes.status, 200);
  assert.equal(queuedRes.body.interrupted, false);
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.codex.interrupts.length, 0);
  assert.equal(fx.codex.snapshot(coordTask.threadId).turnId, firstTurnId);
  assert.equal(fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:msg-queue-1')?.status, 'pending');

  fx.codex.complete(coordTask.threadId, 'turn 1 done');
  await fx.loop.tick();
  assert.equal(fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:msg-queue-1')?.status, 'delivered');
  const secondTurnId = fx.codex.snapshot(coordTask.threadId).turnId!;
  assert.notEqual(secondTurnId, firstTurnId);
  assert.equal(fx.codex.snapshot(coordTask.threadId).status, 'running');

  const startsBeforeInterrupt = fx.codex.starts.filter(call => call.threadId === coordTask.threadId).length;
  const interruptRes = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '立即切到紧急修复方向', mirrorToFeishu: false, interruptCurrentTurn: true },
    { 'Idempotency-Key': 'msg-interrupt-1' },
  );
  assert.equal(interruptRes.status, 200);
  assert.equal(interruptRes.body.interrupted, true);

  await waitFor(
    () => fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:msg-interrupt-1')?.status === 'delivered',
    3_000,
    'delivery of interrupting user message',
  );
  await fx.loop.lanes.drain();

  assert.equal(fx.codex.interrupts.length, 1);
  assert.equal(fx.codex.interrupts[0]?.turnId, secondTurnId);
  assert.equal(fx.codex.starts.filter(call => call.threadId === coordTask.threadId).length, startsBeforeInterrupt + 1);
  const latestCoord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.equal(latestCoord.status, 'running');
  assert.equal(latestCoord.recovery.attempts, 0);
  assert.equal(latestCoord.recovery.nextAttemptAt, null);
  assert.equal(latestCoord.recovery.lastError, null);
});

test('security, CSRF, content-type, size limit, 404, read-only compatibility, and ADR 0028 boundary', async t => {
  const readOnlyRoot = await mkdtemp(join(tmpdir(), 'workbench-ro-'));
  const readOnly = await startDashboard({ dataDir: readOnlyRoot, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await readOnly.close();
    await rm(readOnlyRoot, { recursive: true, force: true });
  });

  const roSnap = await (await fetch(`${readOnly.url}/api/snapshot`)).json() as { interactive: boolean };
  assert.equal(roSnap.interactive, false);

  const roPost = await fetch(`${readOnly.url}/api/projects/fixture/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'blocked' }),
  });
  assert.equal(roPost.status, 405);
  assert.equal(roPost.headers.get('allow'), 'GET');
  assert.deepEqual(await roPost.json(), { error: '调试面板只读' });

  const fx = await workbenchFixture(t);
  const snap = await (await fetch(`${fx.dashboard.url}/api/snapshot`)).json() as { interactive: boolean };
  assert.equal(snap.interactive, true);

  const delRes = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, { method: 'DELETE' });
  assert.equal(delRes.status, 405);
  assert.equal(delRes.headers.get('allow'), 'GET, POST');

  const evilOrigin = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ text: 'csrf' }),
  });
  assert.equal(evilOrigin.status, 403);

  const crossSite = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ text: 'csrf' }),
  });
  assert.equal(crossSite.status, 403);
  assert.equal(
    (await fetch(`${fx.dashboard.url}/api/snapshot`, { headers: { 'sec-fetch-site': 'same-origin' } })).status,
    200,
  );

  const plainText = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{"text":"hello"}',
  });
  assert.equal(plainText.status, 415);

  const invalidJson = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{broken',
  });
  assert.equal(invalidJson.status, 400);

  const hugeBody = JSON.stringify({ text: 'a'.repeat(300_000) });
  const oversized = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: hugeBody,
  });
  assert.equal(oversized.status, 413);

  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/tasks/missing-task/control`, { action: 'pause' })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/tasks/missing-task/approvals`, {
      requestId: 'r1', threadId: 't1', turnId: 'u1', epoch: 'e1', decision: 'approve',
    })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/projects/missing-project/messages`, { text: 'hello' })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/business-tasks/missing-biz/lifecycle`, {
      expectedVersion: 1,
      lifecycle: { kind: 'reopen', status: 'open', summary: 'reopen' },
      mirrorToFeishu: false,
    })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/snapshot`, {})).status,
    404,
  );

  const dashboardDir = resolve('src/dashboard');
  const dashboardFiles = (await readdir(dashboardDir)).filter(name => name.endsWith('.ts'));
  for (const file of dashboardFiles) {
    const content = await readFile(join(dashboardDir, file), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]\.\.\/control\//, `src/dashboard/${file} must not import from src/control/*`);
  }
});
