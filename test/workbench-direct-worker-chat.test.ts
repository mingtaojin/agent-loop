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
import type { AgentInput, PendingRequest, ProjectDecision } from '../src/domain.js';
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

function inputTextOf(inputs: readonly AgentInput[]): string {
  return inputs.map(item => (item.kind === 'text' ? item.text : '')).join('\n');
}

async function directWorkerFixture(
  t: TestContext,
  options: { capabilities?: ExecutionCapabilities } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'workbench-direct-worker-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    projects: [testProject(root)],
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

test('group-less worker direct follow-up (idle, completed Q&A without flipping formalCompletion, pending) creates zero Feishu groups, injects guardrail, and renders replies in worker & business timelines', async t => {
  const fx = await directWorkerFixture(t);
  const { businessTask: biz } = fx.loop.store.projects.createBusinessTask({
    projectId: fx.projectId,
    coordinatorTaskId: fx.coordinatorTaskId,
    title: '排查缓存击穿根因',
    source: { kind: 'manual', createdAt: Date.now() },
  });

  const worker = await dispatchWorker(fx.loop, '分析 Redis 缓存击穿链路', { requestId: 'dw-1', businessTaskId: biz.id });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);

  fx.codex.complete(worker.threadId, '初版排查完成，怀疑 hotkey 过期瞬间并发穿透。');
  await fx.loop.tick();

  const groupsBefore = fx.feishu.groups.size;
  const sentBefore = fx.feishu.sent.length;
  const startsBefore = fx.codex.starts.filter(call => call.threadId === worker.threadId).length;

  const res = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '请补充给出具体是哪个 key 前缀以及峰值 QPS 估算', mirrorToFeishu: true, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'dw-idle-1' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.accepted, true);
  assert.equal(res.body.duplicate, false);
  assert.equal(res.body.projectId, fx.projectId);
  assert.equal(res.body.taskId, worker.id);
  assert.equal(res.body.businessTaskId, biz.id);
  assert.equal(res.body.inputId, 'dashboard:dw-idle-1');
  assert.equal(res.body.mirrored, false);
  assert.equal(res.body.interrupted, false);

  await waitFor(
    () => fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-idle-1')?.status === 'delivered',
    3_000,
    'delivery of direct follow-up to idle group-less worker',
  );
  await fx.loop.lanes.drain();

  assert.equal(fx.feishu.groups.size, groupsBefore, 'direct follow-up must never create a Feishu group');
  assert.equal(fx.loop.store.actors.task(worker.id).chatId, null);
  assert.equal(fx.feishu.sent.length, sentBefore, 'group-less worker follow-up must never mirror to coordinator Feishu group');

  const savedInput = fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-idle-1');
  assert.ok(savedInput);
  assert.equal(savedInput.provenance.kind, 'user');
  assert.equal(savedInput.message.text, '请补充给出具体是哪个 key 前缀以及峰值 QPS 估算', 'mailbox text stays clean without guardrail text');

  const workerStarts = fx.codex.starts.filter(call => call.threadId === worker.threadId);
  assert.equal(workerStarts.length, startsBefore + 1);
  const deliveredText = inputTextOf(workerStarts.at(-1)!.input);
  assert.match(deliveredText, /请补充给出具体是哪个 key 前缀以及峰值 QPS 估算/);
  assert.match(deliveredText, /消息来源：工作台用户直连追问/);

  const followUpTurnId = fx.codex.snapshot(worker.threadId).turnId!;
  const canonicalReply = '主要是 prod:sku:detail:* 前缀，峰值约 12k QPS，单 key 失效后回源放大 40 倍。';
  fx.codex.complete(worker.threadId, canonicalReply);
  await fx.loop.tick();

  const workerFull = await (await fetch(`${fx.dashboard.url}/api/tasks/${worker.id}`)).json() as {
    messages: Array<{ id: string; channel: string; text: string }>;
    timeline: Array<{ text: string; type: string }>;
  };
  assert.equal(workerFull.messages.find(m => m.id === 'dashboard:dw-idle-1')?.channel, 'dashboard');
  assert.ok(workerFull.timeline.some(e => e.text.includes(canonicalReply)), 'worker full timeline includes canonical reply');

  const workerCompact = await (await fetch(`${fx.dashboard.url}/api/tasks/${worker.id}?compact=1&limit=40`)).json() as {
    messages: Array<{ id: string; channel: string; text: string }>;
    timeline: Array<{ text: string; type: string }>;
  };
  assert.equal(workerCompact.messages.find(m => m.id === 'dashboard:dw-idle-1')?.channel, 'dashboard');
  assert.ok(workerCompact.timeline.some(e => e.text.includes(canonicalReply)), 'worker compact paged timeline includes canonical reply');

  const bizDetailCanonical = await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as {
    timeline: Array<{ id: string; kind: string; actorId: string; actorRole: string | null; text: string; meta?: { channel?: string } }>;
  };
  const bizPromptEntry = bizDetailCanonical.timeline.find(entry => entry.id === 'input:dashboard:dw-idle-1');
  assert.ok(bizPromptEntry, 'business timeline includes worker direct dashboard follow-up');
  assert.equal(bizPromptEntry.actorId, worker.id);
  assert.equal(bizPromptEntry.actorRole, 'worker');
  assert.equal(bizPromptEntry.meta?.channel, 'dashboard');
  assert.ok(
    bizDetailCanonical.timeline.some(entry => entry.kind === 'execution' && entry.actorId === worker.id && entry.actorRole === 'worker' && entry.text.includes(canonicalReply)),
    'business timeline includes idle group-less worker canonical reply (not dropped when no execution_events exist)',
  );

  await fx.loop.projectCall(fx.coordinatorTaskId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'dw-complete-1',
      workerTaskId: worker.id,
      outcome: 'delivered',
      summary: '缓存排查交付完成',
      deliverables: [],
    },
  });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.isCompleted(worker.id), true);

  const followupCompletedRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '再确认一下冷启动预热脚本的路径', mirrorToFeishu: false, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'dw-reopen-1' },
  );
  assert.equal(followupCompletedRes.status, 200);
  assert.equal(followupCompletedRes.body.accepted, true);

  await waitFor(
    () => fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-reopen-1')?.status === 'delivered',
    3_000,
    'delivery of follow-up Q&A to formally completed worker',
  );
  await fx.loop.lanes.drain();
  assert.equal(fx.loop.store.actors.isCompleted(worker.id), true, 'direct follow-up Q&A on completed worker must NOT flip formalCompletion back to active');

  const snapAfterFollowup = await (await fetch(`${fx.dashboard.url}/api/snapshot`)).json() as {
    tasks: Array<{ id: string; lifecycle: { kind: string; outcome?: string } }>;
    businessTasks: Array<{ id: string; workers: Array<{ id: string; formalCompletion: string }> }>;
  };
  const workerSnapAfter = snapAfterFollowup.tasks.find(item => item.id === worker.id);
  assert.equal(workerSnapAfter?.lifecycle.kind, 'completed');
  assert.equal(workerSnapAfter?.lifecycle.outcome, 'delivered');
  const bizWorkerAfter = snapAfterFollowup.businessTasks.find(item => item.id === biz.id)?.workers.find(w => w.id === worker.id);
  assert.equal(bizWorkerAfter?.formalCompletion, 'delivered');

  const reopenTurnId = fx.codex.snapshot(worker.threadId).turnId!;
  assert.notEqual(reopenTurnId, followUpTurnId);
  const streamedReply = '预热脚本在 scripts/warmup-sku-cache.ts，已核对参数。';
  fx.codex.onEvent?.({
    threadId: worker.threadId,
    turnId: reopenTurnId,
    itemId: 'item-streamed-1',
    kind: 'agent_message',
    label: '最终回答',
    text: streamedReply,
    isFinalAnswer: true,
    createdAt: Date.now(),
  });
  fx.codex.complete(worker.threadId, streamedReply);
  await fx.loop.tick();

  const bizDetailStreamed = await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as {
    timeline: Array<{ id: string; kind: string; actorId: string; actorRole: string | null; text: string }>;
  };
  assert.ok(
    bizDetailStreamed.timeline.some(entry => entry.kind === 'execution' && entry.actorId === worker.id && entry.text.includes(streamedReply)),
    'business timeline includes streamed execution_events reply from group-less worker',
  );

  const pendingWorker = fx.loop.store.actors.createWorker({
    id: 'worker-pending-1',
    projectId: fx.projectId,
    sourceId: 'dispatch:fixture:pending-1',
    contextDirectory: fx.root,
    skillPath: null,
    prompt: '待启动的后台分析任务',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'dw-pending-dispatch',
    dispatchedByActorId: fx.coordinatorTaskId,
    businessTaskId: biz.id,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
  });
  assert.equal(pendingWorker.status, 'pending');
  assert.equal(pendingWorker.chatId, null);

  const pendingRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${pendingWorker.id}/messages`,
    { text: '启动时顺带记录慢查询阈值', mirrorToFeishu: false, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'dw-pending-msg-1' },
  );
  assert.equal(pendingRes.status, 200);
  assert.equal(pendingRes.body.businessTaskId, biz.id);
  await waitFor(
    () => fx.loop.store.mailbox.input(pendingWorker.id, 'dashboard:dw-pending-msg-1')?.status === 'delivered',
    3_000,
    'pending group-less worker setup and direct follow-up delivery',
  );
  await fx.loop.lanes.drain();
  assert.equal(fx.loop.store.actors.task(pendingWorker.id).chatId, null, 'waking pending worker via direct chat never creates a group');
  assert.equal(fx.feishu.groups.size, groupsBefore);
});

test('neither group-less Workers nor legacy Workers with historical chat_id ever mirror direct workbench messages to Feishu', async t => {
  const fx = await directWorkerFixture(t);
  const coordTask = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coordTask.chatId);

  const grouplessWorker = await dispatchWorker(fx.loop, '无群 Worker 镜像隔离测试', { requestId: 'dw-nomirror-1' });
  assert.ok(grouplessWorker.threadId);
  assert.equal(grouplessWorker.chatId, null);
  fx.codex.complete(grouplessWorker.threadId, '初始完成');
  await fx.loop.tick();

  const sentBeforeGroupless = fx.feishu.sent.length;
  const grouplessRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${grouplessWorker.id}/messages`,
    { text: '兼容传入 mirrorToFeishu=true 的无群 Worker 消息', mirrorToFeishu: true },
    { 'Idempotency-Key': 'dw-nomirror-groupless-1' },
  );
  assert.equal(grouplessRes.status, 200);
  assert.equal(grouplessRes.body.accepted, true);
  assert.equal(grouplessRes.body.mirrored, false);
  await waitFor(
    () => fx.loop.store.mailbox.input(grouplessWorker.id, 'dashboard:dw-nomirror-groupless-1')?.status === 'delivered',
    3_000,
    'delivery to group-less worker with mirrorToFeishu=true',
  );
  await fx.loop.lanes.drain();
  assert.equal(fx.feishu.sent.length, sentBeforeGroupless, 'group-less Worker must send zero Feishu messages');

  const legacyWorker = await dispatchWorker(fx.loop, '带历史 chat_id 的旧 Worker', { requestId: 'dw-grp-1' });
  assert.ok(legacyWorker.threadId);
  fx.loop.store.actors.bindGroup(legacyWorker.id, 'oc_legacy_worker_group', Date.now());
  assert.equal(fx.loop.store.actors.task(legacyWorker.id).chatId, 'oc_legacy_worker_group');
  fx.codex.complete(legacyWorker.threadId, '初始任务完成');
  await fx.loop.tick();

  const sentBeforeLegacy = fx.feishu.sent.length;
  const groupsBeforeLegacy = fx.feishu.groups.size;
  const legacyRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${legacyWorker.id}/messages`,
    { text: '历史带 chat_id Worker 也不得镜像到任何飞书群', mirrorToFeishu: true },
    { 'Idempotency-Key': 'dw-grp-mirror-1' },
  );
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRes.body.accepted, true);
  assert.equal(legacyRes.body.mirrored, false);

  await waitFor(
    () => fx.loop.store.mailbox.input(legacyWorker.id, 'dashboard:dw-grp-mirror-1')?.status === 'delivered',
    3_000,
    'delivery to legacy worker with mirrorToFeishu=true',
  );
  await fx.loop.lanes.drain();

  assert.equal(fx.feishu.sent.length, sentBeforeLegacy, 'legacy Worker must never send any Feishu mirror message');
  assert.equal(fx.feishu.groups.size, groupsBeforeLegacy);
  assert.equal(
    fx.feishu.sent.some(msg => msg.chatId === coordTask.chatId && msg.text.includes('历史带 chat_id Worker')),
    false,
    'must never leak worker direct message to coordinator chat',
  );
  assert.equal(
    fx.loop.store.outbox.outputs(legacyWorker.id).some(out => out.text.includes('历史带 chat_id Worker')),
    false,
    'must not enqueue any Feishu outbox mirror row for Worker',
  );
});

test('direct worker follow-up keeps open decisions untouched, warns worker of relevant open decisions, and leaves formal resolution to coordinator', async t => {
  const fx = await directWorkerFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId);
  fx.codex.complete(coord.threadId, 'ready');
  await fx.loop.tick();

  const { businessTask: bizA } = fx.loop.store.projects.createBusinessTask({
    projectId: fx.projectId,
    coordinatorTaskId: fx.coordinatorTaskId,
    title: '数据库索引改造',
    source: { kind: 'manual', createdAt: Date.now() },
  });
  const { businessTask: bizB } = fx.loop.store.projects.createBusinessTask({
    projectId: fx.projectId,
    coordinatorTaskId: fx.coordinatorTaskId,
    title: '前端埋点重构',
    source: { kind: 'manual', createdAt: Date.now() },
  });
  assert.notEqual(bizA.id, bizB.id);
  const worker = await dispatchWorker(fx.loop, '执行索引评估', { requestId: 'dw-dec-worker', businessTaskId: bizA.id });
  assert.ok(worker.threadId);
  fx.codex.complete(worker.threadId, '评估完成，列出两种索引方案。');
  await fx.loop.tick();

  const bizDecision = z.object({ accepted: z.literal(true), decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-biza',
        title: '选择联合索引还是部分索引',
        summary: '请在方案 A 与方案 B 之间拍板。',
        businessTaskId: bizA.id,
        options: [
          { id: 'composite', label: '联合索引', recommended: true },
          { id: 'partial', label: '部分索引' },
        ],
        mirrorToFeishu: false,
      },
    }),
  );
  const projectDecision = z.object({ accepted: z.literal(true), decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-proj',
        title: '确认本周变更冻结窗口',
        summary: '项目级变更窗口确认。',
        options: [{ id: 'freeze-fri', label: '周五封网' }],
        mirrorToFeishu: false,
      },
    }),
  );
  const unrelatedDecision = z.object({ accepted: z.literal(true), decision: z.object({ id: z.string() }) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, {
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'req-dec-bizb',
        title: '埋点 SDK 选型',
        summary: '其他业务任务的决策。',
        businessTaskId: bizB.id,
        options: [{ id: 'sdk-v2', label: 'SDK v2' }],
        mirrorToFeishu: false,
      },
    }),
  );

  const followUp = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '请说明联合索引对写入延迟的实测影响', mirrorToFeishu: false },
    { 'Idempotency-Key': 'dw-dec-followup-1' },
  );
  assert.equal(followUp.status, 200);

  await waitFor(
    () => fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-dec-followup-1')?.status === 'delivered',
    3_000,
    'delivery of direct follow-up with open decisions',
  );
  await fx.loop.lanes.drain();

  const latestDecisionA = fx.loop.store.projects.findDecision(bizDecision.decision.id);
  const latestDecisionProj = fx.loop.store.projects.findDecision(projectDecision.decision.id);
  assert.equal(latestDecisionA?.status, 'open');
  assert.equal(latestDecisionA?.resolution, null);
  assert.equal(latestDecisionProj?.status, 'open');
  assert.equal(latestDecisionProj?.resolution, null);

  const workerTurn = fx.codex.starts.filter(call => call.threadId === worker.threadId).at(-1)!;
  const deliveredPrompt = inputTextOf(workerTurn.input);
  assert.match(deliveredPrompt, new RegExp(bizDecision.decision.id));
  assert.match(deliveredPrompt, /选择联合索引还是部分索引/);
  assert.match(deliveredPrompt, new RegExp(projectDecision.decision.id));
  assert.match(deliveredPrompt, /确认本周变更冻结窗口/);
  assert.doesNotMatch(deliveredPrompt, new RegExp(unrelatedDecision.decision.id), 'must not inject decisions from unrelated business tasks');

  const resolveRes = await postJson(
    `${fx.dashboard.url}/api/projects/${fx.projectId}/decisions/${bizDecision.decision.id}/respond`,
    { outcome: 'resolved', selectedOptionId: 'composite', note: '按联合索引方案推进', mirrorToFeishu: false },
    { 'Idempotency-Key': 'dw-dec-resolve-1' },
  );
  assert.equal(resolveRes.status, 200);
  const resolvedDecision = resolveRes.body.decision as ProjectDecision;
  assert.equal(resolvedDecision.status, 'resolved');
  assert.equal(resolvedDecision.resolution?.kind, 'resolved');
  assert.equal(fx.loop.store.projects.findDecision(bizDecision.decision.id)?.status, 'resolved');
});

test('idempotent replay returns duplicate=true even when open decisions change between retries, and conflicting text returns 409', async t => {
  const fx = await directWorkerFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Worker 幂等测试', { requestId: 'dw-idem-w1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  fx.codex.complete(worker.threadId, 'ready');
  await fx.loop.tick();

  const first = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '请核对重试退避参数', mirrorToFeishu: true },
    { 'Idempotency-Key': 'dw-idem-key-1' },
  );
  assert.equal(first.status, 200);
  assert.equal(first.body.duplicate, false);
  assert.equal(first.body.mirrored, false);

  await waitFor(
    () => fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-idem-key-1')?.status === 'delivered',
    3_000,
    'first idempotent delivery',
  );
  await fx.loop.lanes.drain();

  await fx.loop.projectCall(fx.coordinatorTaskId, {
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'req-dec-between-retries',
      title: '重试期间新增的待拍板',
      summary: '不应影响原 Idempotency-Key 的内容一致性判断。',
      options: [{ id: 'keep', label: '保持现状' }],
      mirrorToFeishu: false,
    },
  });

  const mailboxCountBefore = fx.loop.store.mailbox.inputs(worker.id).length;
  const outboxCountBefore = fx.loop.store.outbox.outputs(worker.id).length;

  const replay = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '请核对重试退避参数', mirrorToFeishu: true },
    { 'Idempotency-Key': 'dw-idem-key-1' },
  );
  assert.equal(replay.status, 200);
  assert.equal(replay.body.accepted, true);
  assert.equal(replay.body.duplicate, true);
  assert.equal(replay.body.mirrored, false);
  assert.equal(replay.body.interrupted, false);
  assert.equal(fx.loop.store.mailbox.inputs(worker.id).length, mailboxCountBefore);
  assert.equal(fx.loop.store.outbox.outputs(worker.id).length, outboxCountBefore);

  const conflict = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '完全不同的追问内容', mirrorToFeishu: false },
    { 'Idempotency-Key': 'dw-idem-key-1' },
  );
  assert.equal(conflict.status, 409);
  assert.equal(fx.loop.store.mailbox.inputs(worker.id).length, mailboxCountBefore);

  const otherWorker = await dispatchWorker(fx.loop, '另一 Worker 跨会话幂等冲突测试', { requestId: 'dw-idem-w2' });
  assert.ok(otherWorker.threadId);
  fx.codex.complete(otherWorker.threadId, 'ready');
  await fx.loop.tick();
  const crossActorConflict = await postJson(
    `${fx.dashboard.url}/api/tasks/${otherWorker.id}/messages`,
    { text: '跨 Worker 复用已占用幂等键', mirrorToFeishu: false },
    { 'Idempotency-Key': 'dw-idem-key-1' },
  );
  assert.equal(crossActorConflict.status, 409);
  assert.match(String(crossActorConflict.body.error), /Idempotency-Key/);
});

test('status, role, project enablement, input validation, read-only dashboard, and ADR 0028 boundary enforcement', async t => {
  const readOnlyRoot = await mkdtemp(join(tmpdir(), 'workbench-dw-ro-'));
  const readOnly = await startDashboard({ dataDir: readOnlyRoot, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await readOnly.close();
    await rm(readOnlyRoot, { recursive: true, force: true });
  });
  const roRes = await postJson(`${readOnly.url}/api/tasks/any-worker/messages`, { text: 'blocked' });
  assert.equal(roRes.status, 405);

  const fx = await directWorkerFixture(t);
  const worker = await dispatchWorker(fx.loop, '边界校验 Worker', { requestId: 'dw-val-w1' });
  assert.ok(worker.threadId);
  fx.codex.complete(worker.threadId, 'ready');
  await fx.loop.tick();

  const coordRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${fx.coordinatorTaskId}/messages`,
    { text: '不应把协调者当 Worker' },
    { 'Idempotency-Key': 'dw-val-coord' },
  );
  assert.equal(coordRes.status, 400);

  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/tasks/missing-worker/messages`, { text: 'hello' })).status,
    404,
  );

  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/tasks/${worker.id}/messages`, { text: '   \n\t  ' })).status,
    400,
  );
  assert.equal(
    (await postJson(`${fx.dashboard.url}/api/tasks/${worker.id}/messages`, { text: 'a'.repeat(131_073) })).status,
    400,
  );
  assert.equal(
    (await postJson(
      `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
      { text: 'hello', idempotencyKey: 'key-body' },
      { 'Idempotency-Key': 'key-header' },
    )).status,
    400,
  );

  await fx.loop.control(worker.id, 'pause');
  const inputsBeforePaused = fx.loop.store.mailbox.inputs(worker.id).length;
  const pausedRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '暂停态追问' },
    { 'Idempotency-Key': 'dw-val-paused' },
  );
  assert.equal(pausedRes.status, 409);
  assert.match(String(pausedRes.body.error), /暂停|恢复/);
  assert.equal(fx.loop.store.mailbox.inputs(worker.id).length, inputsBeforePaused);

  const latestWorker = fx.loop.store.actors.task(worker.id);
  fx.loop.store.actors.saveTask({ ...latestWorker, status: 'failed', reason: '执行崩溃', updatedAt: Date.now() });
  const inputsBeforeFailed = fx.loop.store.mailbox.inputs(worker.id).length;
  const failedRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '失败态追问' },
    { 'Idempotency-Key': 'dw-val-failed' },
  );
  assert.equal(failedRes.status, 409);
  assert.match(String(failedRes.body.error), /失败|恢复/);
  assert.equal(fx.loop.store.mailbox.inputs(worker.id).length, inputsBeforeFailed);

  fx.loop.store.actors.saveTask({ ...fx.loop.store.actors.task(worker.id), status: 'idle', reason: null, updatedAt: Date.now() });
  fx.loop.store.projects.ensureProjectRow({
    id: 'disabled-proj',
    name: 'Disabled Project',
    directory: fx.root,
    repositories: [],
    instructions: '',
  });
  fx.loop.store.actors.createCoordinator({
    id: 'coord-disabled-proj',
    projectId: 'disabled-proj',
    sourceId: 'project:disabled-proj:coordinator',
    contextDirectory: fx.root,
    skillPath: null,
    prompt: 'Disabled coordinator',
  });
  const disabledWorker = fx.loop.store.actors.createWorker({
    id: 'worker-disabled-proj',
    projectId: 'disabled-proj',
    sourceId: 'dispatch:disabled-proj:w1',
    contextDirectory: fx.root,
    skillPath: null,
    prompt: '已禁用项目 Worker',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'dw-disabled-1',
    dispatchedByActorId: 'coord-disabled-proj',
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
  });
  const disabledRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${disabledWorker.id}/messages`,
    { text: '已禁用项目追问' },
    { 'Idempotency-Key': 'dw-val-disabled' },
  );
  assert.equal(disabledRes.status, 404);

  const originalMembership = fx.loop.store.actors.membership.bind(fx.loop.store.actors);
  fx.loop.store.actors.membership = actorId => (actorId === worker.id ? null : originalMembership(actorId));
  try {
    const unassocRes = await postJson(
      `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
      { text: '未关联项目追问' },
      { 'Idempotency-Key': 'dw-val-unassoc' },
    );
    assert.equal(unassocRes.status, 404);
  } finally {
    fx.loop.store.actors.membership = originalMembership;
  }

  const dashboardDir = resolve('src/dashboard');
  const dashboardFiles = (await readdir(dashboardDir)).filter(name => name.endsWith('.ts'));
  for (const file of dashboardFiles) {
    const content = await readFile(join(dashboardDir, file), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]\.\.\/control\//, `src/dashboard/${file} must not import from src/control/*`);
  }
});

test('non-steer worker respects interruptCurrentTurn=false queuing and cleanly interrupts without recovery fault when interruptCurrentTurn=true', async t => {
  const fx = await directWorkerFixture(t, {
    capabilities: {
      backend: 'codex',
      supportsMidTurnSteer: false,
      supportsNativeApprovals: true,
      supportsNativeQuestions: true,
      supportsStatelessTitle: true,
      ownsCanonicalHistory: true,
    },
  });
  const worker = await dispatchWorker(fx.loop, '长耗时非 steer Worker', { requestId: 'dw-int-w1' });
  assert.ok(worker.threadId);
  assert.equal(fx.codex.snapshot(worker.threadId).status, 'running');
  const firstTurnId = fx.codex.snapshot(worker.threadId).turnId!;

  const queuedRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '排队等待本轮完成后回答', mirrorToFeishu: false, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'dw-int-queue-1' },
  );
  assert.equal(queuedRes.status, 200);
  assert.equal(queuedRes.body.interrupted, false);
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.codex.interrupts.length, 0);
  assert.equal(fx.codex.snapshot(worker.threadId).turnId, firstTurnId);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-int-queue-1')?.status, 'pending');

  fx.codex.complete(worker.threadId, '第一轮完成');
  await fx.loop.tick();
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-int-queue-1')?.status, 'delivered');
  const secondTurnId = fx.codex.snapshot(worker.threadId).turnId!;
  assert.notEqual(secondTurnId, firstTurnId);
  assert.equal(fx.codex.snapshot(worker.threadId).status, 'running');

  const startsBeforeInterrupt = fx.codex.starts.filter(call => call.threadId === worker.threadId).length;
  const interruptRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '立即回答最新排查结论', mirrorToFeishu: false, interruptCurrentTurn: true },
    { 'Idempotency-Key': 'dw-int-now-1' },
  );
  assert.equal(interruptRes.status, 200);
  assert.equal(interruptRes.body.interrupted, true);

  await waitFor(
    () => fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-int-now-1')?.status === 'delivered',
    3_000,
    'delivery of interrupting direct worker follow-up',
  );
  await fx.loop.lanes.drain();

  assert.equal(fx.codex.interrupts.length, 1);
  assert.equal(fx.codex.interrupts[0]?.turnId, secondTurnId);
  assert.equal(fx.codex.starts.filter(call => call.threadId === worker.threadId).length, startsBeforeInterrupt + 1);
  const latestWorker = fx.loop.store.actors.task(worker.id);
  assert.equal(latestWorker.status, 'running');
  assert.equal(latestWorker.recovery.attempts, 0);
  assert.equal(latestWorker.recovery.nextAttemptAt, null);
  assert.equal(latestWorker.recovery.lastError, null);
});

test('dashboard direct message answers native questions on both group-less Workers and legacy Workers with historical chat_id while rejecting non-dashboard and mismatched inputs', async t => {
  const fx = await directWorkerFixture(t);
  const worker = await dispatchWorker(fx.loop, '需要原生问答的无群 Worker', { requestId: 'dw-q-w1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const questionReq: PendingRequest = {
    id: 'req-q-1',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'question',
    prompt: '请确认压测环境是 staging 还是 perf？',
    method: 'item/tool/requestUserInput',
    payload: { questions: [{ id: 'env', question: '目标环境？' }] },
    isBlocking: true,
  };
  fx.codex.snapshot(worker.threadId).requests = [questionReq];
  await fx.loop.tick();

  fx.loop.store.mailbox.receive(worker.id, {
    id: 'feishu-stale-1',
    chatId: 'oc_stale_group',
    senderId: 'owner',
    chatType: 'group',
    text: 'staging',
    attachments: [],
    createdAt: Date.now() - 20,
  }, 'user');
  fx.loop.store.mailbox.receive(worker.id, {
    id: 'non-dashboard-empty-chat-1',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'perf',
    attachments: [],
    createdAt: Date.now() - 10,
  }, 'user');
  await fx.loop.tick();
  assert.equal(fx.codex.replies.length, 0, 'non-dashboard messages (both stale chatId and empty chatId) must not answer group-less worker native question');

  const replyRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '使用 staging 环境即可', mirrorToFeishu: false },
    { 'Idempotency-Key': 'dw-q-answer-1' },
  );
  assert.equal(replyRes.status, 200);

  await waitFor(
    () => fx.codex.replies.length === 1,
    3_000,
    'native question reply from direct dashboard message on group-less worker',
  );
  await fx.loop.lanes.drain();

  assert.equal(fx.codex.replies[0]?.request.id, 'req-q-1');
  assert.equal(fx.codex.replies[0]?.text, '使用 staging 环境即可');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:dw-q-answer-1')?.status, 'delivered');

  const legacyWorker = await dispatchWorker(fx.loop, '带历史 chat_id 的 Worker 原生问答测试', { requestId: 'dw-q-w2' });
  assert.ok(legacyWorker.threadId);
  fx.loop.store.actors.bindGroup(legacyWorker.id, 'oc_legacy_q_group', Date.now());
  const legacyTurnId = fx.codex.snapshot(legacyWorker.threadId).turnId!;
  const legacyReq: PendingRequest = {
    id: 'req-q-2',
    threadId: legacyWorker.threadId,
    turnId: legacyTurnId,
    connectionEpoch: 'fake-epoch',
    kind: 'question',
    prompt: '确认分支名称？',
    method: 'item/tool/requestUserInput',
    payload: { questions: [{ id: 'branch', question: '分支名？' }] },
    isBlocking: true,
  };
  fx.codex.snapshot(legacyWorker.threadId).requests = [legacyReq];
  await fx.loop.tick();

  const repliesBefore = fx.codex.replies.length;
  fx.loop.store.mailbox.receive(legacyWorker.id, {
    id: 'dashboard:wrong-chat',
    chatId: 'oc_other_chat',
    senderId: 'owner',
    chatType: 'group',
    text: 'release/v1',
    attachments: [],
    createdAt: Date.now() - 20,
  }, 'user');
  fx.loop.store.mailbox.receive(legacyWorker.id, {
    id: 'feishu-legacy-group-reply',
    chatId: 'oc_legacy_q_group',
    senderId: 'owner',
    chatType: 'group',
    text: 'release/v2',
    attachments: [],
    createdAt: Date.now() - 10,
  }, 'user');
  await fx.loop.tick();
  assert.equal(fx.codex.replies.length, repliesBefore, 'mismatched chatId and non-dashboard Feishu inputs must not answer legacy worker native question');

  const legacyReplyRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${legacyWorker.id}/messages`,
    { text: 'release/v3', mirrorToFeishu: false },
    { 'Idempotency-Key': 'dw-q-legacy-answer-1' },
  );
  assert.equal(legacyReplyRes.status, 200);
  await waitFor(
    () => fx.codex.replies.length === repliesBefore + 1,
    3_000,
    'native question reply from direct dashboard message on legacy worker',
  );
  await fx.loop.lanes.drain();
  assert.equal(fx.codex.replies.at(-1)?.request.id, 'req-q-2');
  assert.equal(fx.codex.replies.at(-1)?.text, 'release/v3');
  assert.equal(fx.loop.store.mailbox.input(legacyWorker.id, 'dashboard:dw-q-legacy-answer-1')?.status, 'delivered');
});
