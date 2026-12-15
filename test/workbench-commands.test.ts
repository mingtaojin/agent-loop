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
import { dispatchWorker, testProject } from './coordinated-runtime.js';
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

test('native approval from dashboard approves execution, closes Feishu card, supports idempotent replay, and rejects conflicting replay', async t => {
  const fx = await workbenchFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Run migration script', { requestId: 'wb-app-1', openGroup: true });
  assert.ok(worker.threadId);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const req = approvalRequest(worker.threadId, turnId);
  fx.codex.snapshot(worker.threadId).requests = [req];
  await fx.loop.tick();

  assert.equal(fx.feishu.approvals.length, 1);
  const openCard = fx.loop.store.outbox.interruptCardForRequest(req.id, { actorId: worker.id });
  assert.ok(openCard?.cardId);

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

  await waitFor(() => fx.codex.approvals.length === 1 && fx.feishu.cardUpdates.length >= 1, 3_000, 'approval resolution and card close');
  await fx.loop.lanes.drain();

  assert.equal(fx.codex.approvals.length, 1);
  assert.equal(fx.codex.approvals[0]?.decision, 'approve');
  assert.equal(fx.codex.approvals[0]?.request.id, req.id);
  const closedUpdate = fx.feishu.cardUpdates.find(update => update.cardId === openCard.cardId && update.closed === true);
  assert.ok(closedUpdate, 'Feishu interrupt card must be closed when approved from dashboard');

  // Exact idempotent replay returns duplicate: true without re-invoking respondApproval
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

  // Same key with conflicting decision returns 409
  const conflictKey = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
    { ...payload, decision: 'reject' },
    { 'Idempotency-Key': 'approve-key-1' },
  );
  assert.equal(conflictKey.status, 409);

  // Different key on already-handled request returns 409
  const otherKey = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
    payload,
    { 'Idempotency-Key': 'approve-key-2' },
  );
  assert.equal(otherKey.status, 409);
});

test('concurrent race between Feishu approval and dashboard approval allows exactly one winner and one respondApproval call', async t => {
  const fx = await workbenchFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Race approval test', { requestId: 'wb-race-1', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const req = approvalRequest(worker.threadId, turnId, { id: 'req-race-1' });
  fx.codex.snapshot(worker.threadId).requests = [req];
  await fx.loop.tick();

  const feishuPromise = fx.loop.approve({
    id: 'feishu-click-race',
    taskId: worker.id,
    threadId: req.threadId,
    turnId: req.turnId,
    requestId: req.id,
    epoch: req.connectionEpoch,
    decision: 'approve',
    chatId: worker.chatId,
    senderId: 'owner',
  });
  const dashboardPromise = postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/approvals`,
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

  await waitFor(() => fx.codex.approvals.length === 1, 3_000, 'single execution approval');
  await fx.loop.lanes.drain();
  await fx.loop.tick();
  assert.equal(fx.codex.approvals.length, 1);
});

test('actor control supports release_uncertain (idempotent), pause, and resume via HTTP API', async t => {
  const fx = await workbenchFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Barrier control worker', { requestId: 'wb-ctrl-1', openGroup: true });
  assert.ok(worker.threadId);
  fx.codex.complete(worker.threadId, 'initial complete');
  await fx.loop.tick();

  // Seed an uncertain barrier and a held follow-up input
  fx.loop.store.mailbox.receive(worker.id, {
    id: 'barrier-input-1',
    chatId: worker.chatId!,
    senderId: 'owner',
    chatType: 'group',
    text: 'Uncertain message',
    attachments: [],
    createdAt: Date.now() - 1_000,
  }, 'user');
  fx.loop.store.mailbox.markInput('barrier-input-1', 'uncertain', 'Lost turn ack');

  fx.loop.store.mailbox.receive(worker.id, {
    id: 'followup-held-1',
    chatId: worker.chatId!,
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

  // Re-calling release_uncertain is idempotent
  const releasedAgain = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/control`,
    { action: 'release_uncertain', reason: '已核对无副作用' },
  );
  assert.equal(releasedAgain.status, 200);
  assert.equal(releasedAgain.body.releasedCount, 0);
  assert.equal(releasedAgain.body.resumedHeldCount, 0);

  // Pause running worker
  const paused = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/control`,
    { action: 'pause', reason: '维护窗口暂停' },
  );
  assert.equal(paused.status, 200);
  assert.equal(paused.body.status, 'paused');
  assert.equal(fx.loop.store.actors.task(worker.id).reason, '维护窗口暂停');
  assert.ok(fx.codex.interrupts.some(item => item.threadId === worker.threadId));

  // Resume paused worker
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

  // Create a coordinator project record as business source and dispatch a bound worker
  await fx.loop.projectAction(fx.coordinatorTaskId, {
    action: 'record',
    requestId: 'rec-biz-1',
    key: 'goal-1',
    text: '升级日志采集链路',
    expectedVersion: 0,
  });
  const dispatchReceipt = z.object({ taskId: z.string(), businessTaskId: z.string() }).parse(
    await fx.loop.projectAction(fx.coordinatorTaskId, {
      action: 'dispatch',
      requestId: 'disp-biz-1',
      role: 'worker',
      prompt: '实现日志采集升级',
      execution: testExecution.worker,
      source: { kind: 'project-record', version: 1, key: 'goal-1' },
    }),
  );
  await fx.loop.tick();
  const worker = fx.loop.store.actors.task(dispatchReceipt.taskId);
  assert.ok(worker.threadId);
  fx.codex.complete(worker.threadId, '升级完成');
  await fx.loop.tick();

  const initialBiz = fx.loop.store.projects.findBusinessTask(dispatchReceipt.businessTaskId);
  assert.ok(initialBiz);
  const initialVersion = initialBiz.version;

  // Stale expectedVersion returns 409
  const stale = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion + 99,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: '过期的版本提交' },
      mirrorToFeishu: true,
    },
    { 'Idempotency-Key': 'lc-stale-1' },
  );
  assert.equal(stale.status, 409);

  const feishuSentBefore = fx.feishu.sent.length;
  // Transition to historical delivered with Feishu mirror
  const delivered = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: '全部检查已通过，交付完成' },
      mirrorToFeishu: true,
    },
    { 'Idempotency-Key': 'lc-deliver-1' },
  );
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.ok, true);
  assert.equal(delivered.body.mirrored, true);
  const updatedBiz = delivered.body.businessTask as { version: number; lifecycle: { kind: string; outcome?: string; summary: string } };
  assert.equal(updatedBiz.version, initialVersion + 1);
  assert.equal(updatedBiz.lifecycle.kind, 'historical');
  assert.equal(updatedBiz.lifecycle.outcome, 'delivered');

  // ADR 0026: idle bound worker thread is released automatically, and Feishu mirror is flushed
  await waitFor(
    () => fx.codex.releasedThreads.includes(worker.threadId!) && fx.feishu.sent.length > feishuSentBefore,
    3_000,
    'worker thread release and Feishu lifecycle mirror',
  );
  await fx.loop.lanes.drain();

  const lifecycleMirrors = fx.feishu.sent.filter(msg =>
    msg.chatId === coordTask.chatId && msg.text.includes('已标记为已交付') && msg.text.includes('全部检查已通过，交付完成'));
  assert.equal(lifecycleMirrors.length, 1);

  // Same requestId retry is idempotent (no duplicate version bump or Feishu mirror)
  const retry = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: '全部检查已通过，交付完成' },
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

  // Same requestId with different payload conflicts with 409
  const conflictingRetry = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion,
      lifecycle: { kind: 'historical', outcome: 'terminated', summary: '改为终止' },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'lc-deliver-1' },
  );
  assert.equal(conflictingRetry.status, 409);

  // Reopen back to active
  const reopened = await postJson(
    `${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(initialBiz.id)}/lifecycle`,
    {
      expectedVersion: initialVersion + 1,
      lifecycle: { kind: 'active', summary: '需要补充性能回归验证' },
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'lc-reopen-1' },
  );
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.mirrored, false);
  const reopenedBiz = reopened.body.businessTask as { version: number; lifecycle: { kind: string; summary: string } };
  assert.equal(reopenedBiz.version, initialVersion + 2);
  assert.equal(reopenedBiz.lifecycle.kind, 'active');
  assert.equal(reopenedBiz.lifecycle.summary, '需要补充性能回归验证');
});

test('coordinator chat persists dashboard input, correlates business task, mirrors to Feishu without backfill loop, and enforces idempotency', async t => {
  const fx = await workbenchFixture(t);
  const coordTask = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coordTask.threadId && coordTask.chatId);
  fx.codex.complete(coordTask.threadId, 'ready');
  await fx.loop.tick();

  // Global message with Feishu mirror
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

  // Verify dashboard read model tags channel as 'dashboard'
  const coordDetail = await (await fetch(`${fx.dashboard.url}/api/tasks/${fx.coordinatorTaskId}`)).json() as {
    messages: Array<{ id: string; channel: string }>;
  };
  assert.equal(coordDetail.messages.find(m => m.id === 'dashboard:msg-global-1')?.channel, 'dashboard');

  // Duplicate Idempotency-Key with identical text returns duplicate: true and does not duplicate mirror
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

  // Conflicting text with same Idempotency-Key returns 409
  const conflict = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/messages`,
    { text: '完全不同的消息', mirrorToFeishu: false, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'msg-global-1' },
  );
  assert.equal(conflict.status, 409);

  // Simulate Feishu backfill seeing the bot-mirrored message -> must NOT loop back into mailbox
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

  // Task-scoped message correlates into GET /api/business-tasks/:id timeline
  const biz = fx.loop.store.projects.createBusinessTask(fx.projectId, fx.coordinatorTaskId, {
    kind: 'coordinator-goal', coordinatorTaskId: fx.coordinatorTaskId, version: 1, key: 'chat-biz', text: '索引优化任务', createdAt: Date.now(),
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

  // 1. Default interruptCurrentTurn=false queues without interrupting active turn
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

  // Once current turn finishes, queued message is delivered in next turn
  fx.codex.complete(coordTask.threadId, 'turn 1 done');
  await fx.loop.tick();
  assert.equal(fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:msg-queue-1')?.status, 'delivered');
  const secondTurnId = fx.codex.snapshot(coordTask.threadId).turnId!;
  assert.notEqual(secondTurnId, firstTurnId);
  assert.equal(fx.codex.snapshot(coordTask.threadId).status, 'running');

  // 2. Explicit interruptCurrentTurn=true interrupts running turn, skips recovery fault, and immediately delivers new message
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
  // 1. Standalone read-only dashboard without commands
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

  // 2. Interactive dashboard boundaries
  const fx = await workbenchFixture(t);
  const snap = await (await fetch(`${fx.dashboard.url}/api/snapshot`)).json() as { interactive: boolean };
  assert.equal(snap.interactive, true);

  // Unsupported method returns 405 with Allow: GET, POST
  const delRes = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, { method: 'DELETE' });
  assert.equal(delRes.status, 405);
  assert.equal(delRes.headers.get('allow'), 'GET, POST');

  // Cross-origin Origin header -> 403
  const evilOrigin = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'http://evil.example' },
    body: JSON.stringify({ text: 'csrf' }),
  });
  assert.equal(evilOrigin.status, 403);

  // Sec-Fetch-Site: cross-site -> 403; same-origin -> allowed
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

  // Non-JSON Content-Type -> 415
  const plainText = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: '{"text":"hello"}',
  });
  assert.equal(plainText.status, 415);

  // Invalid JSON -> 400
  const invalidJson = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{broken',
  });
  assert.equal(invalidJson.status, 400);

  // Oversized JSON body (> 256 KiB) -> 413
  const hugeBody = JSON.stringify({ text: 'a'.repeat(300_000) });
  const oversized = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: hugeBody,
  });
  assert.equal(oversized.status, 413);

  // Unknown resources -> 404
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
      lifecycle: { kind: 'active', summary: 'reopen' },
      mirrorToFeishu: false,
    })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/snapshot`, {})).status,
    404,
  );

  // ADR 0028 acyclic boundary: src/dashboard/* must never import from src/control/*
  const dashboardDir = resolve('src/dashboard');
  const dashboardFiles = (await readdir(dashboardDir)).filter(name => name.endsWith('.ts'));
  for (const file of dashboardFiles) {
    const content = await readFile(join(dashboardDir, file), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]\.\.\/control\//, `src/dashboard/${file} must not import from src/control/*`);
  }
});
