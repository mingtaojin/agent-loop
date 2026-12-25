import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { startDashboard } from '../src/dashboard/server.js';
import { deriveActorOperational, deriveBusinessRollup } from '../src/dashboard/view-model.js';
import type { ProjectDecision } from '../src/domain.js';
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

async function decisionFixture(
  t: TestContext,
  options: { capabilities?: ExecutionCapabilities; withSecondProject?: boolean } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-decisions-'));
  const projects = [testProject(root)];
  if (options.withSecondProject) {
    const otherDir = join(root, 'other');
    await mkdir(otherDir, { recursive: true });
    projects.push({ ...testProject(otherDir), id: 'other', name: 'Other' });
  }
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    projects,
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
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
  return {
    root,
    config,
    github,
    feishu,
    codex,
    loop,
    dashboard,
    projectId: project.id,
    coordinatorTaskId: project.coordinatorTaskId,
  };
}

test('view model escalates open decisions to attention for idle/completed actors and empty/active business tasks', () => {
  const completedWithDecision = deriveActorOperational({
    role: 'coordinator',
    status: 'idle',
    executionStatus: 'completed',
    formalCompletion: 'delivered',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: 'oc_coord',
    openDecisionCount: 1,
    firstOpenDecisionTitle: '确认回滚策略',
  });
  assert.equal(completedWithDecision.status, 'attention');
  assert.equal(completedWithDecision.subLabel, '待你拍板');
  assert.equal(completedWithDecision.guidance?.kind, 'decision');
  assert.equal(completedWithDecision.guidance?.headline, '需人工拍板 · 1 项待确认');
  assert.equal(completedWithDecision.guidance?.prompt, '确认回滚策略');

  const multiDecisions = deriveActorOperational({
    role: 'coordinator',
    status: 'idle',
    executionStatus: 'idle',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: 'oc_coord',
    openDecisionCount: 2,
    firstOpenDecisionTitle: null,
  });
  assert.equal(multiDecisions.status, 'attention');
  assert.equal(multiDecisions.subLabel, '待拍板 (2)');
  assert.match(multiDecisions.guidance?.prompt ?? '', /2 项待拍板/);

  const openTask = { declaredStatus: 'open' as const, closureOutcome: null, statusNote: '', summary: '发布方案确认' };
  const emptyBizRollup = deriveBusinessRollup(openTask, [], 1);
  assert.equal(emptyBizRollup.status, 'attention');
  assert.equal(emptyBizRollup.subLabel, '待你拍板');
  assert.equal(emptyBizRollup.note, '存在待人工拍板事项');

  const runningWorker = deriveActorOperational({
    role: 'worker',
    status: 'running',
    executionStatus: 'running',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: null,
  });
  const runningBizRollup = deriveBusinessRollup(openTask, [runningWorker], 2);
  assert.equal(runningBizRollup.status, 'attention');
  assert.equal(runningBizRollup.subLabel, '待拍板 (2)');

  const approvalWorker = deriveActorOperational({
    role: 'worker',
    status: 'paused',
    executionStatus: 'interrupted',
    formalCompletion: 'active',
    reason: null,
    requests: [{ kind: 'approval', prompt: 'Approve DDL' }],
    recovery: { attempts: 0, lastError: null },
    chatId: null,
  });
  const preservedAttention = deriveBusinessRollup(openTask, [approvalWorker], 1);
  assert.equal(preservedAttention.status, 'attention');
  assert.equal(preservedAttention.subLabel, '等待审批');

  const closedRollup = deriveBusinessRollup(
    { declaredStatus: 'closed', closureOutcome: 'delivered', statusNote: '', summary: 'Done' },
    [],
    1,
  );
  assert.equal(closedRollup.status, 'completed');
});

test('manage_decision(request) escalates coordinator and business task cards in snapshot and detail endpoints', async t => {
  const fx = await decisionFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId);
  fx.codex.complete(coord.threadId, 'ready');
  await fx.loop.tick();

  const { businessTask: biz } = fx.loop.store.projects.createBusinessTask({
    projectId: fx.projectId,
    coordinatorTaskId: fx.coordinatorTaskId,
    title: '确认数据库迁移窗口',
    source: { kind: 'manual', createdAt: Date.now() },
  });
  const worker = await dispatchWorker(fx.loop, '执行迁移前检查', { requestId: 'dec-worker-1', businessTaskId: biz.id });

  const created = z.object({ accepted: z.literal(true), decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-biz-1',
        title: '确认迁移时间窗口',
        summary: '请在今晚灰度或周一全量之间选择。',
        businessTaskId: biz.id,
        options: [
          { id: 'canary', label: '今晚灰度', recommended: true },
          { id: 'monday', label: '周一全量' },
        ],
        mirrorToFeishu: false,
      },
    }),
  );

  const snapshot = await (await fetch(`${fx.dashboard.url}/api/snapshot`)).json() as {
    decisions: ProjectDecision[];
    tasks: Array<{ id: string; openDecisions: ProjectDecision[]; operational: { status: string; subLabel: string; guidance: { kind: string } | null } }>;
    businessTasks: Array<{ id: string; openDecisions: ProjectDecision[]; rollup: { status: string; subLabel: string } }>;
  };

  assert.equal(snapshot.decisions.length, 1);
  assert.equal(snapshot.decisions[0]?.id, created.decision.id);

  const coordCard = snapshot.tasks.find(item => item.id === fx.coordinatorTaskId);
  assert.ok(coordCard);
  assert.equal(coordCard.openDecisions.length, 1);
  assert.equal(coordCard.openDecisions[0]?.id, created.decision.id);
  assert.equal(coordCard.operational.status, 'attention');
  assert.equal(coordCard.operational.subLabel, '待你拍板');
  assert.equal(coordCard.operational.guidance?.kind, 'decision');

  const bizCard = snapshot.businessTasks.find(item => item.id === biz.id);
  assert.ok(bizCard);
  assert.equal(bizCard.openDecisions.length, 1);
  assert.equal(bizCard.openDecisions[0]?.id, created.decision.id);
  assert.equal(bizCard.rollup.status, 'attention');
  assert.equal(bizCard.rollup.subLabel, '待你拍板');

  const coordDetail = await (await fetch(`${fx.dashboard.url}/api/tasks/${fx.coordinatorTaskId}`)).json() as {
    decisions: ProjectDecision[];
  };
  assert.equal(coordDetail.decisions.length, 1);
  assert.equal(coordDetail.decisions[0]?.id, created.decision.id);

  const workerDetail = await (await fetch(`${fx.dashboard.url}/api/tasks/${worker.id}`)).json() as {
    decisions: ProjectDecision[];
  };
  assert.deepEqual(workerDetail.decisions, []);

  const bizDetail = await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as {
    decisions: ProjectDecision[];
    businessTask: { openDecisions: ProjectDecision[]; rollup: { status: string } };
  };
  assert.equal(bizDetail.decisions.length, 1);
  assert.equal(bizDetail.decisions[0]?.id, created.decision.id);
  assert.equal(bizDetail.businessTask.openDecisions.length, 1);
  assert.equal(bizDetail.businessTask.rollup.status, 'attention');
});

test('send_group_message exposes outboxKind explicit_group distinct from system_notice mirrors in task detail', async t => {
  const fx = await decisionFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId && coord.chatId);
  fx.codex.complete(coord.threadId, 'ready');
  await fx.loop.tick();

  await fx.loop.projectCall(fx.coordinatorTaskId, {
    tool: 'send_group_message',
    arguments: {
      requestId: 'grp-report-1',
      text: '阶段汇报：已完成核心接口联调并通过回归测试。',
    },
  });
  await fx.loop.projectCall(fx.coordinatorTaskId, {
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'req-dec-mirror-1',
      title: '确认是否开启自动降级',
      summary: '需要确认线上降级开关策略。',
      options: [{ id: 'enable', label: '开启自动降级', recommended: true }],
      mirrorToFeishu: true,
    },
  });
  await fx.loop.lanes.drain();

  const detail = await (await fetch(`${fx.dashboard.url}/api/tasks/${fx.coordinatorTaskId}`)).json() as {
    messages: Array<{ id: string; kind: string; outboxKind?: string; text: string }>;
  };

  const explicitReport = detail.messages.find(m => m.text.includes('已完成核心接口联调并通过回归测试'));
  assert.ok(explicitReport, 'Coordinator send_group_message report must appear in messages');
  assert.equal(explicitReport.kind, 'group_output');
  assert.equal(explicitReport.outboxKind, 'explicit_group');

  const systemMirror = detail.messages.find(m => m.text.includes('确认是否开启自动降级'));
  assert.ok(systemMirror, 'Decision Feishu notice must appear as system_notice');
  assert.equal(systemMirror.kind, 'group_output');
  assert.equal(systemMirror.outboxKind, 'system_notice');
});

test('POST respond atomically resolves decision, clears attention, delivers to coordinator, mirrors to Feishu without backfill loop, and enforces idempotency and errors', async t => {
  const fx = await decisionFixture(t, { withSecondProject: true });
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId && coord.chatId);
  fx.codex.complete(coord.threadId, 'ready');
  await fx.loop.tick();

  const { businessTask: biz } = fx.loop.store.projects.createBusinessTask({
    projectId: fx.projectId,
    coordinatorTaskId: fx.coordinatorTaskId,
    title: '灰度发布方案拍板',
    source: { kind: 'manual', createdAt: Date.now() },
  });

  const created = z.object({ decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-respond-1',
        title: '选择发布策略',
        summary: '请在灰度发布和全量发布之间拍板。',
        businessTaskId: biz.id,
        options: [
          { id: 'canary', label: '先灰度 10%', recommended: true },
          { id: 'full', label: '直接全量' },
        ],
        mirrorToFeishu: false,
      },
    }),
  );
  const decisionId = created.decision.id;
  const endpoint = `${fx.dashboard.url}/api/projects/${fx.projectId}/decisions/${encodeURIComponent(decisionId)}/respond`;

  assert.equal(
    (await postJson(endpoint, { outcome: 'resolved' }, { 'Idempotency-Key': 'bad-empty-1' })).status,
    400,
  );
  assert.equal(
    (await postJson(endpoint, { outcome: 'dismissed', selectedOptionId: 'canary' }, { 'Idempotency-Key': 'bad-dismiss-1' })).status,
    400,
  );
  assert.equal(
    (await postJson(endpoint, { outcome: 'resolved', selectedOptionId: 'unknown-opt' }, { 'Idempotency-Key': 'bad-opt-1' })).status,
    400,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/projects/missing-project/decisions/${encodeURIComponent(decisionId)}/respond`, {
      outcome: 'resolved',
      selectedOptionId: 'canary',
    })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/projects/${fx.projectId}/decisions/decision:missing/respond`, {
      outcome: 'resolved',
      selectedOptionId: 'canary',
    })).status,
    404,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/projects/other/decisions/${encodeURIComponent(decisionId)}/respond`, {
      outcome: 'resolved',
      selectedOptionId: 'canary',
    })).status,
    404,
  );

  const startsBefore = fx.codex.starts.filter(call => call.threadId === coord.threadId).length;
  const sentBefore = fx.feishu.sent.length;
  const respondRes = await postJson(
    endpoint,
    {
      outcome: 'resolved',
      selectedOptionId: 'canary',
      note: '先观察 30 分钟错误率再放量',
      mirrorToFeishu: true,
      interruptCurrentTurn: false,
    },
    { 'Idempotency-Key': 'resp-key-1' },
  );
  assert.equal(respondRes.status, 200);
  assert.equal(respondRes.body.accepted, true);
  assert.equal(respondRes.body.duplicate, false);
  assert.equal(respondRes.body.projectId, fx.projectId);
  assert.equal(respondRes.body.coordinatorTaskId, fx.coordinatorTaskId);
  assert.equal(respondRes.body.inputId, 'dashboard:decision:resp-key-1');
  assert.equal(respondRes.body.interrupted, false);
  assert.equal(respondRes.body.mirrored, true);
  const resolvedDecision = respondRes.body.decision as ProjectDecision;
  assert.equal(resolvedDecision.status, 'resolved');
  assert.equal(resolvedDecision.resolution?.kind, 'resolved');
  if (resolvedDecision.resolution?.kind === 'resolved') {
    assert.equal(resolvedDecision.resolution.channel, 'dashboard');
    assert.equal(resolvedDecision.resolution.selectedOptionId, 'canary');
    assert.equal(resolvedDecision.resolution.selectedOptionLabel, '先灰度 10%');
    assert.equal(resolvedDecision.resolution.note, '先观察 30 分钟错误率再放量');
  }

  await waitFor(
    () => fx.codex.starts.filter(call => call.threadId === coord.threadId).length === startsBefore + 1
      && fx.feishu.sent.length > sentBefore,
    3_000,
    'coordinator turn start and Feishu mirror delivery',
  );
  await fx.loop.lanes.drain();

  const savedInput = fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:decision:resp-key-1');
  assert.ok(savedInput);
  assert.equal(savedInput.provenance.kind, 'user');
  assert.equal(savedInput.message.senderId, 'owner');
  assert.ok(savedInput.message.text.includes(biz.id));
  assert.ok(savedInput.message.text.includes('先灰度 10%'));
  assert.ok(savedInput.message.text.includes('先观察 30 分钟错误率再放量'));

  const snapAfter = await (await fetch(`${fx.dashboard.url}/api/snapshot`)).json() as {
    decisions: ProjectDecision[];
    tasks: Array<{ id: string; openDecisions: ProjectDecision[]; operational: { status: string } }>;
    businessTasks: Array<{ id: string; openDecisions: ProjectDecision[]; rollup: { status: string } }>;
  };
  assert.deepEqual(snapAfter.decisions, []);
  const coordCardAfter = snapAfter.tasks.find(item => item.id === fx.coordinatorTaskId);
  assert.ok(coordCardAfter);
  assert.deepEqual(coordCardAfter.openDecisions, []);
  assert.notEqual(coordCardAfter.operational.status, 'attention');
  const bizCardAfter = snapAfter.businessTasks.find(item => item.id === biz.id);
  assert.ok(bizCardAfter);
  assert.deepEqual(bizCardAfter.openDecisions, []);
  assert.notEqual(bizCardAfter.rollup.status, 'attention');

  const coordDetail = await (await fetch(`${fx.dashboard.url}/api/tasks/${fx.coordinatorTaskId}`)).json() as {
    messages: Array<{ id: string; channel: string; outboxKind?: string }>;
    decisions: ProjectDecision[];
  };
  assert.equal(coordDetail.messages.find(m => m.id === 'dashboard:decision:resp-key-1')?.channel, 'dashboard');
  assert.equal(coordDetail.decisions.find(d => d.id === decisionId)?.status, 'resolved');

  const bizDetail = await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as {
    decisions: ProjectDecision[];
    timeline: Array<{ id: string; meta?: { channel?: string } }>;
  };
  assert.equal(bizDetail.decisions.find(d => d.id === decisionId)?.status, 'resolved');
  const correlated = bizDetail.timeline.find(entry => entry.id === 'input:dashboard:decision:resp-key-1');
  assert.ok(correlated, 'Decision response for business task must correlate into business task timeline');
  assert.equal(correlated.meta?.channel, 'dashboard');

  const mirrorMsg = fx.feishu.sent.slice(sentBefore).find(msg =>
    msg.chatId === coord.chatId && msg.text.includes('[工作台拍板]') && msg.text.includes('选择发布策略'));
  assert.ok(mirrorMsg, 'Decision response must mirror to Feishu project group');

  fx.feishu.offline.push({
    id: 'om-bot-decision-mirror-1',
    chatId: coord.chatId,
    senderId: 'bot:app',
    chatType: 'group',
    text: mirrorMsg.text,
    attachments: [],
    createdAt: Date.now(),
  });
  const mailboxCountBeforeRecover = fx.loop.store.mailbox.inputs(fx.coordinatorTaskId).length;
  await fx.loop.recover();
  assert.equal(fx.loop.store.mailbox.inputs(fx.coordinatorTaskId).length, mailboxCountBeforeRecover);

  const sentCountBeforeReplay = fx.feishu.sent.length;
  const mailboxCountBeforeReplay = fx.loop.store.mailbox.inputs(fx.coordinatorTaskId).length;
  const replay = await postJson(
    endpoint,
    {
      outcome: 'resolved',
      selectedOptionId: 'canary',
      note: '先观察 30 分钟错误率再放量',
      mirrorToFeishu: true,
      interruptCurrentTurn: true,
    },
    { 'Idempotency-Key': 'resp-key-1' },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.accepted, true);
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.inputId, 'dashboard:decision:resp-key-1');
  assert.equal(replay.body.interrupted, false);
  assert.equal(replay.body.mirrored, false);
  assert.equal(fx.feishu.sent.length, sentCountBeforeReplay);
  assert.equal(fx.loop.store.mailbox.inputs(fx.coordinatorTaskId).length, mailboxCountBeforeReplay);

  const conflictSameKey = await postJson(
    endpoint,
    { outcome: 'resolved', selectedOptionId: 'full', note: '改为全量' },
    { 'Idempotency-Key': 'resp-key-1' },
  );
  assert.equal(conflictSameKey.status, 409);

  const secondResponseDifferentKey = await postJson(
    endpoint,
    { outcome: 'resolved', selectedOptionId: 'full' },
    { 'Idempotency-Key': 'resp-key-2' },
  );
  assert.equal(secondResponseDifferentKey.status, 409);
});

test('POST respond with outcome=dismissed closes decision cleanly and notifies coordinator', async t => {
  const fx = await decisionFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId);
  fx.codex.complete(coord.threadId, 'ready');
  await fx.loop.tick();

  const created = z.object({ decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-dismiss-1',
        title: '是否迁移旧历史日志',
        summary: '若不再需要旧日志可直接关闭。',
        options: [{ id: 'migrate', label: '迁移' }],
        mirrorToFeishu: false,
      },
    }),
  );

  const startsBefore = fx.codex.starts.filter(call => call.threadId === coord.threadId).length;
  const res = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/decisions/${encodeURIComponent(created.decision.id)}/respond`,
    {
      outcome: 'dismissed',
      note: '需求范围已缩减，不再需要处理',
      mirrorToFeishu: false,
    },
    { 'Idempotency-Key': 'dismiss-key-1' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.accepted, true);
  assert.equal(res.body.duplicate, false);
  assert.equal(res.body.mirrored, false);
  const dismissed = res.body.decision as ProjectDecision;
  assert.equal(dismissed.status, 'dismissed');
  assert.equal(dismissed.resolution?.kind, 'dismissed');
  if (dismissed.resolution?.kind === 'dismissed') {
    assert.equal(dismissed.resolution.channel, 'dashboard');
    assert.equal(dismissed.resolution.reason, '需求范围已缩减，不再需要处理');
  }

  await waitFor(
    () => fx.codex.starts.filter(call => call.threadId === coord.threadId).length === startsBefore + 1,
    3_000,
    'coordinator notified of dismissed decision',
  );
  await fx.loop.lanes.drain();

  const mailboxItem = fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:decision:dismiss-key-1');
  assert.ok(mailboxItem);
  assert.match(mailboxItem.message.text, /已关闭/);
  assert.match(mailboxItem.message.text, /需求范围已缩减，不再需要处理/);
});

test('POST respond with interruptCurrentTurn=true interrupts running non-steer coordinator turn without fault and delivers decision immediately', async t => {
  const fx = await decisionFixture(t, {
    capabilities: {
      backend: 'codex',
      supportsMidTurnSteer: false,
      supportsNativeApprovals: true,
      supportsNativeQuestions: true,
      supportsStatelessTitle: true,
      ownsCanonicalHistory: true,
    },
  });
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId);
  assert.equal(fx.codex.snapshot(coord.threadId).status, 'running');
  const activeTurnId = fx.codex.snapshot(coord.threadId).turnId!;

  const created = z.object({ decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-interrupt-1',
        title: '紧急回滚方案确认',
        summary: '线上告警，需立即确认是否回滚。',
        options: [
          { id: 'rollback', label: '立即回滚', recommended: true },
          { id: 'hotfix', label: '等待热修' },
        ],
        mirrorToFeishu: false,
      },
    }),
  );

  const startsBefore = fx.codex.starts.filter(call => call.threadId === coord.threadId).length;
  const res = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/decisions/${encodeURIComponent(created.decision.id)}/respond`,
    {
      outcome: 'resolved',
      selectedOptionId: 'rollback',
      note: '立刻回滚至上一稳定版本',
      mirrorToFeishu: false,
      interruptCurrentTurn: true,
    },
    { 'Idempotency-Key': 'dec-interrupt-key-1' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.interrupted, true);
  assert.equal(res.body.duplicate, false);

  await waitFor(
    () => fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:decision:dec-interrupt-key-1')?.status === 'delivered',
    3_000,
    'delivery of interrupting decision response',
  );
  await fx.loop.lanes.drain();

  assert.equal(fx.codex.interrupts.length, 1);
  assert.equal(fx.codex.interrupts[0]?.turnId, activeTurnId);
  assert.equal(fx.codex.starts.filter(call => call.threadId === coord.threadId).length, startsBefore + 1);
  const latestCoord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.equal(latestCoord.status, 'running');
  assert.equal(latestCoord.recovery.attempts, 0);
  assert.equal(latestCoord.recovery.nextAttemptAt, null);
  assert.equal(latestCoord.recovery.lastError, null);
});

test('POST respond accepts custom note-only decision without selectedOptionId and labels coordinator and Feishu output as custom plan', async t => {
  const fx = await decisionFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId);
  fx.codex.complete(coord.threadId, 'ready');
  await fx.loop.tick();

  const created = await fx.loop.projectCall(fx.coordinatorTaskId, {
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'req-dec-custom-only',
      title: '选择发布窗口',
      summary: '可选今晚或明早，或自行指定窗口。',
      options: [
        { id: 'tonight', label: '今晚发布', recommended: true },
        { id: 'tomorrow', label: '明早发布' },
      ],
      mirrorToFeishu: false,
    },
  }) as { decision: ProjectDecision };

  const res = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/decisions/${encodeURIComponent(created.decision.id)}/respond`,
    {
      outcome: 'resolved',
      note: '改为周五下午 4 点统一封版发布',
      mirrorToFeishu: true,
    },
    { 'Idempotency-Key': 'dec-custom-only-key' },
  );
  assert.equal(res.status, 200);
  const resolved = res.body.decision as ProjectDecision;
  assert.equal(resolved.status, 'resolved');
  assert.equal(resolved.resolution?.kind, 'resolved');
  assert.equal(resolved.resolution?.selectedOptionId, undefined);
  assert.equal(resolved.resolution?.note, '改为周五下午 4 点统一封版发布');

  await fx.loop.lanes.drain();
  const mailboxInput = fx.loop.store.mailbox.input(fx.coordinatorTaskId, 'dashboard:decision:dec-custom-only-key');
  assert.ok(mailboxInput);
  assert.match(mailboxInput.message.text, /自定义方案：改为周五下午 4 点统一封版发布/);
  assert.doesNotMatch(mailboxInput.message.text, /选择方案：/);
  assert.ok(fx.feishu.sent.some(m => m.text.includes('自定义方案：改为周五下午 4 点统一封版发布')));
});

test('read-only dashboard returns 405 for decision respond endpoint and src/dashboard preserves ADR 0028 boundary', async t => {
  const readOnlyRoot = await mkdtemp(join(tmpdir(), 'workbench-decisions-ro-'));
  const readOnly = await startDashboard({ dataDir: readOnlyRoot, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await readOnly.close();
    await rm(readOnlyRoot, { recursive: true, force: true });
  });

  const roRes = await fetch(`${readOnly.url}/api/projects/fixture/decisions/decision:123/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: 'resolved', selectedOptionId: 'a' }),
  });
  assert.equal(roRes.status, 405);
  assert.equal(roRes.headers.get('allow'), 'GET');
  assert.deepEqual(await roRes.json(), { error: '调试面板只读' });

  const dashboardDir = resolve('src/dashboard');
  const dashboardFiles = (await readdir(dashboardDir)).filter(name => name.endsWith('.ts'));
  for (const file of dashboardFiles) {
    const content = await readFile(join(dashboardDir, file), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]\.\.\/control\//, `src/dashboard/${file} must not import from src/control/*`);
  }
});
