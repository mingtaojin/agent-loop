import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { resolveStructuredActorTitle } from '../src/dashboard/view-model.js';
import {
  allowedReasoningEfforts,
  InvalidExecutionProfileError,
  validateExecutionProfileForBackend,
} from '../src/execution.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { dispatchWorker, testProject } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const parsed = await response.json() as Record<string, unknown>;
  return { status: response.status, body: parsed };
}

async function runtimeFixture(t: TestContext, executionOverride?: Record<string, unknown>) {
  const root = await mkdtemp(join(tmpdir(), 'kanban-detail-backend-'));
  const config = configSchema.parse({
    execution: executionOverride ?? testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    projects: [testProject(root)],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.workbench,
    coordinatorExecution: config.execution.coordinator,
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
  const routing = loop.store.projects.routing('fixture');
  assert.ok(routing);
  return { root, config, loop, dashboard, projectId: routing.id, coordinatorTaskId: routing.coordinatorTaskId };
}

test('allowedReasoningEfforts covers codex and all agy tiers consistently with profile validation', () => {
  assert.deepEqual(
    allowedReasoningEfforts('codex', 'gpt-6.1-sol'),
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'gemini-pro-orchestrator'),
    ['default'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'gemini-pro-orchestrator-neon'),
    ['default'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'claude-opus-5-5'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'claude-opus-5-5-high'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'gemini-4-carbon'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'gemini-4-neon'),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'gemini-4-hydrogen-xhigh'),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(
    allowedReasoningEfforts('agy', 'future-custom-model'),
    ['low', 'medium', 'high', 'xhigh'],
  );
  assert.deepEqual(allowedReasoningEfforts('unknown-backend', 'any-model'), []);

  const canonicalModels: Array<['codex' | 'agy', string]> = [
    ['codex', 'gpt-6.1-sol'],
    ['agy', 'gemini-pro-orchestrator'],
    ['agy', 'claude-opus-5-5'],
    ['agy', 'gemini-4-neon'],
    ['agy', 'future-custom-model'],
  ];
  for (const [backend, model] of canonicalModels) {
    for (const effort of allowedReasoningEfforts(backend, model)) {
      assert.doesNotThrow(() =>
        validateExecutionProfileForBackend('worker', { backend, model, reasoningEffort: effort }),
      );
    }
  }
  assert.throws(
    () => validateExecutionProfileForBackend('worker', { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'default' }),
    InvalidExecutionProfileError,
  );
  assert.throws(
    () => validateExecutionProfileForBackend('worker', { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'xhigh' }),
    InvalidExecutionProfileError,
  );
});

test('resolveStructuredActorTitle uses structured role/title/shortId and never parses free-text prompts', () => {
  assert.equal(
    resolveStructuredActorTitle({
      id: 'coord-12345678',
      role: 'coordinator',
      explicitTitle: '忽略显式标题',
    }),
    '项目协调者',
  );

  assert.equal(
    resolveStructuredActorTitle({
      id: 'worker-abcdef1234',
      role: 'worker',
      explicitTitle: '  修复 USB 重连音频丢帧  ',
    }),
    '修复 USB 重连音频丢帧',
  );

  assert.equal(
    resolveStructuredActorTitle({
      id: 'worker-abcdef1234',
      role: 'worker',
      explicitTitle: null,
    }),
    '历史执行者 · worker-a',
  );

  const bounded = resolveStructuredActorTitle({
    id: 'worker-long',
    role: 'worker',
    explicitTitle: '一'.repeat(100),
    maxLen: 20,
  });
  assert.equal(bounded.length, 20);
  assert.ok(bounded.endsWith('…'));
});

test('POST /api/tasks/:taskId/reasoning-effort updates worker & coordinator effort, validates bounds, is idempotent, and persists across reads', async t => {
  const fx = await runtimeFixture(t, {
    coordinator: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    worker: [
      { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'high' },
    ],
  });

  const worker = await dispatchWorker(fx.loop, '你是测试 Worker，负责端到端完成长提示词任务。\n## 细节\n很多背景', {
    requestId: 'req-effort-worker',
    title: '短标题 Worker 任务',
    execution: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
  });
  assert.equal(worker.source.kind === 'dispatch' ? worker.source.title : null, '短标题 Worker 任务');

  const runningState = fx.loop.store.actors.task(worker.id);
  const expectedAppliesOn = runningState.executionStatus === 'running' ? 'next_turn' : 'next_interaction';
  const wRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${encodeURIComponent(worker.id)}/reasoning-effort`,
    { reasoningEffort: 'medium', idempotencyKey: 'eff-w-1' },
  );
  assert.equal(wRes.status, 200);
  assert.equal(wRes.body.ok, true);
  assert.equal(wRes.body.role, 'worker');
  assert.equal(wRes.body.appliesOn, expectedAppliesOn);
  assert.deepEqual(wRes.body.execution, {
    backend: 'codex',
    node: 'local',
    model: 'gpt-6.1-sol',
    reasoningEffort: 'medium',
    allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    placementStatus: 'bound',
    queuePriority: 'normal',
  });
  assert.equal(fx.loop.store.actors.task(worker.id).workerExecution?.capability.reasoningEffort, 'medium');

  const wRepeat = await postJson(
    `${fx.dashboard.url}/api/tasks/${encodeURIComponent(worker.id)}/reasoning-effort`,
    { reasoningEffort: 'medium', idempotencyKey: 'eff-w-1' },
  );
  assert.equal(wRepeat.status, 200);
  assert.equal((wRepeat.body.execution as Record<string, unknown>).reasoningEffort, 'medium');

  const cRes = await postJson(
    `${fx.dashboard.url}/api/tasks/${encodeURIComponent(fx.coordinatorTaskId)}/reasoning-effort`,
    { reasoningEffort: 'low', idempotencyKey: 'eff-c-1' },
  );
  assert.equal(cRes.status, 200);
  assert.equal(cRes.body.ok, true);
  assert.equal(cRes.body.role, 'coordinator');
  assert.deepEqual(cRes.body.execution, {
    backend: 'codex',
    node: 'local',
    model: 'gpt-6.1-sol',
    reasoningEffort: 'low',
    allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
  });
  assert.equal(fx.loop.projects.executionProfile(fx.coordinatorTaskId)?.reasoningEffort, 'low');

  const snapRes = await fetch(`${fx.dashboard.url}/api/snapshot`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json() as {
    tasks: Array<{
      id: string;
      displayTitle: string;
      rawPrompt?: string;
      execution: { reasoningEffort: string; allowedEfforts: string[] } | null;
    }>;
  };
  const coordCard = snap.tasks.find(item => item.id === fx.coordinatorTaskId);
  const workerCard = snap.tasks.find(item => item.id === worker.id);
  assert.equal(coordCard?.execution?.reasoningEffort, 'low');
  assert.deepEqual(coordCard?.execution?.allowedEfforts, ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
  assert.equal(workerCard?.execution?.reasoningEffort, 'medium');
  assert.equal(workerCard?.displayTitle, '短标题 Worker 任务');
  assert.equal('rawPrompt' in (workerCard ?? {}), false, 'dashboard task card must not expose raw delegation prompt');

  const invalidCodex = await postJson(
    `${fx.dashboard.url}/api/tasks/${encodeURIComponent(worker.id)}/reasoning-effort`,
    { reasoningEffort: 'default', idempotencyKey: 'eff-bad-1' },
  );
  assert.equal(invalidCodex.status, 400);
  assert.equal(fx.loop.store.actors.task(worker.id).workerExecution?.capability.reasoningEffort, 'medium');

  const agyWorker = fx.loop.store.actors.createWorker({
    id: 'worker-agy-3tier',
    projectId: fx.projectId,
    sourceId: 'project:fixture:dispatch:coord:agy-3tier',
    prompt: 'Three-tier agy worker',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'agy-3tier',
    dispatchedByActorId: fx.coordinatorTaskId,
    contextDirectory: join(fx.root, 'tasks', 'worker-agy-3tier'),
    skillPath: null,
    capability: { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
  });
  const invalidAgy = await postJson(
    `${fx.dashboard.url}/api/tasks/${encodeURIComponent(agyWorker.id)}/reasoning-effort`,
    { reasoningEffort: 'xhigh', idempotencyKey: 'eff-bad-agy' },
  );
  assert.equal(invalidAgy.status, 400);
  assert.equal(fx.loop.store.actors.task(agyWorker.id).workerExecution?.capability.reasoningEffort, 'high');

  const notFound = await postJson(
    `${fx.dashboard.url}/api/tasks/non-existent-task/reasoning-effort`,
    { reasoningEffort: 'high', idempotencyKey: 'eff-404' },
  );
  assert.equal(notFound.status, 404);
});

test('appendCompletionMilestones deduplicates latest completion across completion and completionHistory and uses clean actorTitle', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kanban-milestones-dedupe-'));
  const store = new ControlPlaneStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'p1', name: 'P1', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1:coordinator',
    prompt: 'Coordinate P1',
    contextDirectory: root,
    skillPath: null,
    createdAt: 100,
  });
  const worker = store.actors.createWorker({
    id: 'worker-1',
    projectId: 'p1',
    sourceId: 'project:p1:dispatch:coord-1:req-1',
    prompt: '你是 OpenTest 缺陷修复 Worker，负责端到端完成修复音频导出崩溃。\n## 验收\n回归通过',
    displayTitle: '修复音频导出崩溃',
    dispatchedAt: 200,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 200,
  });
  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '修复音频导出崩溃',
    source: { kind: 'manual', createdAt: 150 },
    now: 150,
  });
  store.projects.assignBusinessTask('p1', biz.id, worker.id, coord.id);

  store.actors.recordCompletion({
    taskId: worker.id,
    callerId: coord.id,
    projectId: 'p1',
    requestId: 'comp-1',
    outcome: 'delivered',
    summary: '首次修复已完成',
    deliveryReferences: [{ kind: 'commit', label: 'commit:aaa', ref: 'commit:aaa' }],
    inboxSequence: 1,
    pendingInputIds: [],
    at: 1_000,
  });
  store.actors.reopenCompletion(worker.id);
  store.actors.recordCompletion({
    taskId: worker.id,
    callerId: coord.id,
    projectId: 'p1',
    requestId: 'comp-2',
    outcome: 'delivered',
    summary: '补充边界单测并最终交付',
    deliveryReferences: [{ kind: 'commit', label: 'commit:bbb', ref: 'commit:bbb' }],
    inboxSequence: 2,
    pendingInputIds: [],
    at: 2_000,
  });

  const reader = new ProjectDashboardReader(store, undefined, undefined, undefined, testExecution.coordinator);
  const bizDetail = await reader.businessTaskDetail(biz.id);
  assert.ok(bizDetail);
  const deliveryMilestones = bizDetail.milestones.filter(m => m.kind === 'delivery');
  assert.equal(deliveryMilestones.length, 2, 'must have exactly 2 unique completions (latest not duplicated)');
  assert.deepEqual(
    deliveryMilestones.map(m => ({ at: m.createdAt, text: m.text, actorTitle: m.actorTitle })),
    [
      { at: 2_000, text: '补充边界单测并最终交付', actorTitle: '修复音频导出崩溃' },
      { at: 1_000, text: '首次修复已完成', actorTitle: '修复音频导出崩溃' },
    ],
  );

  const actorDetail = await reader.taskDetail(worker.id);
  assert.ok(actorDetail);
  const actorDelivery = actorDetail.milestones.filter(m => m.kind === 'delivery');
  assert.equal(actorDelivery.length, 2);
  assert.equal(actorDelivery[0]?.actorTitle, '修复音频导出崩溃');
});

test('directChats and directChat project chronological user follow-ups and assistant replies while excluding tool logs and internal prompts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kanban-direct-chat-'));
  const store = new ControlPlaneStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'p1', name: 'P1', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1:coordinator',
    prompt: 'Coordinate P1',
    contextDirectory: root,
    skillPath: null,
    createdAt: 100,
  });
  store.actors.saveTask({ ...coord, chatId: 'oc_group_1', threadId: 'thr-c', threadBackend: 'codex', threadNode: 'local', status: 'idle', executionStatus: 'idle', updatedAt: 150 });

  const worker = store.actors.createWorker({
    id: 'worker-1',
    projectId: 'p1',
    sourceId: 'project:p1:dispatch:coord-1:req-1',
    prompt: 'Run backend verification',
    displayTitle: '后端验证 Worker',
    dispatchedAt: 200,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 200,
  });
  store.actors.saveTask({ ...worker, threadId: 'thr-w', threadBackend: 'codex', threadNode: 'local', status: 'idle', executionStatus: 'idle', updatedAt: 250 });

  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '直接对话投影测试',
    source: { kind: 'manual', createdAt: 180 },
    now: 180,
  });
  store.projects.assignBusinessTask('p1', biz.id, worker.id, coord.id);

  store.mailbox.receive(worker.id, {
    id: 'internal-delegation',
    chatId: '',
    senderId: 'runtime:project',
    chatType: 'group',
    text: 'Internal delegation prompt that must NOT appear in direct chat',
    attachments: [],
    createdAt: 210,
  }, 'source', { kind: 'agent', projectId: 'p1', taskId: coord.id, eventId: 'req-1', category: 'delegation' });

  store.mailbox.receive(worker.id, {
    id: 'dashboard:u-1',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: '第一轮追问：目前单测跑完了吗？',
    attachments: [],
    createdAt: 1_000,
  }, 'user');

  store.mailbox.receive(worker.id, {
    id: 'dashboard:u-2',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: '第二轮追问：把迁移用例也补上。',
    attachments: [],
    createdAt: 3_000,
  }, 'user');

  const route = { backend: 'codex' as const, node: 'local' };
  store.actors.recordExecutionEvent(worker.id, route, {
    threadId: 'thr-w', turnId: 't1', itemId: 'tool-1', kind: 'tool_start', label: '命令', text: 'npm test', createdAt: 1_200,
  });
  store.actors.recordExecutionEvent(worker.id, route, {
    threadId: 'thr-w', turnId: 't1', itemId: 'tool-1', kind: 'tool_end', label: '命令 · completed', text: 'npm test', createdAt: 1_400,
  });
  store.actors.recordExecutionEvent(worker.id, route, {
    threadId: 'thr-w', turnId: 't1', itemId: null, kind: 'turn_status', label: '状态', text: 'running', createdAt: 1_500,
  });
  store.actors.recordExecutionEvent(worker.id, route, {
    threadId: 'thr-w', turnId: 't1', itemId: 'msg-1', kind: 'agent_message', label: '最终回答', text: '已完成全部核心单测，全部通过。', isFinalAnswer: true, createdAt: 2_000,
  });
  store.actors.recordExecutionEvent(worker.id, route, {
    threadId: 'thr-w', turnId: 't2', itemId: 'msg-2', kind: 'agent_message', label: '最终回答', text: '已补充 v7 到 v8 无损迁移测试。', isFinalAnswer: true, createdAt: 4_000,
  });

  store.mailbox.receive(coord.id, {
    id: 'om_feishu_1',
    chatId: 'oc_group_1',
    senderId: 'owner',
    chatType: 'group',
    text: '协调者请同步当前整体进度',
    attachments: [],
    createdAt: 1_500,
  }, 'user');
  store.outbox.enqueueGroupMessage(coord.id, '目前 1 个 Worker 正在收尾，稍后提交验收。', {
    project_id: 'p1',
    request_id: 'grp-1',
    chat_id: 'oc_group_1',
    generation: 0,
  });

  const reader = new ProjectDashboardReader(store, undefined, undefined, undefined, testExecution.coordinator);
  const bizDetail = await reader.businessTaskDetail(biz.id);
  assert.ok(bizDetail);

  const workerChat = bizDetail.directChats[worker.id];
  assert.ok(workerChat);
  assert.deepEqual(
    workerChat.map(m => ({ role: m.role, text: m.text, channel: m.channel, createdAt: m.createdAt })),
    [
      { role: 'user', text: '第一轮追问：目前单测跑完了吗？', channel: 'dashboard', createdAt: 1_000 },
      { role: 'assistant', text: '已完成全部核心单测，全部通过。', channel: undefined, createdAt: 2_000 },
      { role: 'user', text: '第二轮追问：把迁移用例也补上。', channel: 'dashboard', createdAt: 3_000 },
      { role: 'assistant', text: '已补充 v7 到 v8 无损迁移测试。', channel: undefined, createdAt: 4_000 },
    ],
  );

  const coordChat = bizDetail.directChats[coord.id];
  assert.ok(coordChat);
  assert.equal(coordChat.length, 2);
  assert.equal(coordChat[0]?.role, 'user');
  assert.equal(coordChat[0]?.channel, 'feishu');
  assert.equal(coordChat[0]?.text, '协调者请同步当前整体进度');
  assert.equal(coordChat[1]?.role, 'assistant');
  assert.equal(coordChat[1]?.channel, 'feishu');
  assert.equal(coordChat[1]?.text, '目前 1 个 Worker 正在收尾，稍后提交验收。');

  const taskFull = await reader.taskDetail(worker.id);
  const taskPaged = await reader.taskDetailPage(worker.id, { limit: 10 });
  assert.deepEqual(taskFull?.directChat, workerChat);
  assert.deepEqual(taskPaged?.directChat, workerChat);
});

test('milestones filter internal decision packets and worker direct workbench follow-ups, and map dashboard:operator to 工作台负责人', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kanban-milestones-noise-'));
  const store = new ControlPlaneStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'p1', name: 'P1', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1:coordinator',
    prompt: 'Coordinate P1',
    contextDirectory: root,
    skillPath: null,
    createdAt: 100,
  });
  const worker = store.actors.createWorker({
    id: 'worker-1',
    projectId: 'p1',
    sourceId: 'project:p1:dispatch:coord-1:req-1',
    prompt: '你是负责对 crysound/OpenTest-AutoTest#470（https://github.com/crysound/OpenTest-AutoTest/issues/470）做纯只读可行性评估。',
    dispatchedAt: 200,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 200,
  });
  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '时间线去噪测试任务',
    source: { kind: 'manual', createdAt: 150 },
    now: 150,
  });
  store.projects.assignBusinessTask('p1', biz.id, worker.id, coord.id);

  const dec1 = store.projects.createDecision({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    businessTaskId: biz.id,
    requestId: 'dec-req-1',
    title: '是否合并主干',
    summary: '测试全部通过',
    options: [{ id: 'yes', label: '同意合并', recommended: true }],
  });
  store.projects.resolveDecision({
    projectId: 'p1',
    decisionId: dec1.id,
    resolution: {
      kind: 'resolved',
      channel: 'dashboard',
      selectedOptionId: 'yes',
      selectedOptionLabel: '同意合并',
      note: '立即合入',
      actor: 'dashboard:operator',
      at: 600,
    },
  });

  const dec2 = store.projects.createDecision({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    businessTaskId: biz.id,
    requestId: 'dec-req-2',
    title: '是否开启灰度',
    summary: '可选灰度发布',
    options: [{ id: 'gray', label: '开启灰度' }],
  });
  store.projects.resolveDecision({
    projectId: 'p1',
    decisionId: dec2.id,
    resolution: {
      kind: 'dismissed',
      channel: 'dashboard',
      reason: '暂不需要',
      actor: 'dashboard:operator:alice',
      at: 700,
    },
  });

  store.mailbox.receive(coord.id, {
    id: 'dashboard:decision:dec-pkt-1',
    chatId: '',
    senderId: 'dashboard:operator',
    chatType: 'group',
    text: `[工作台拍板] 是否合并主干 (${biz.id})\n结论：同意合并`,
    attachments: [],
    createdAt: 600,
  }, 'user');

  store.mailbox.receive(coord.id, {
    id: 'dashboard:decision:dec-pkt-2',
    chatId: '',
    senderId: 'dashboard:operator',
    chatType: 'group',
    text: `[工作台拍板 · 已忽略] 是否开启灰度 (${biz.id})`,
    attachments: [],
    createdAt: 700,
  }, 'user');

  store.mailbox.receive(coord.id, {
    id: 'dashboard:coord-cmd-1',
    chatId: '',
    senderId: 'dashboard:operator',
    chatType: 'group',
    text: `协调者请优先打包发布说明 (${biz.id})`,
    attachments: [],
    createdAt: 800,
  }, 'user');

  store.mailbox.receive(worker.id, {
    id: 'dashboard:worker-qa-1',
    chatId: '',
    senderId: 'dashboard:operator',
    chatType: 'group',
    text: '这条发给执行者的直连追问不应出现在时间线里',
    attachments: [],
    createdAt: 900,
  }, 'user');

  store.mailbox.receive(worker.id, {
    id: 'om_feishu_worker_1',
    chatId: 'oc_task_1',
    senderId: 'owner',
    chatType: 'group',
    text: '飞书群里给执行者的补充约束应保留在时间线',
    attachments: [],
    createdAt: 950,
  }, 'user');

  const reader = new ProjectDashboardReader(store, undefined, undefined, undefined, testExecution.coordinator);
  const bizDetail = await reader.businessTaskDetail(biz.id);
  assert.ok(bizDetail);

  const decisionMilestones = bizDetail.milestones.filter(m => m.kind === 'decision');
  assert.equal(decisionMilestones.length, 2);
  for (const dm of decisionMilestones) {
    assert.equal(dm.actorTitle, '工作台负责人');
  }

  // 里程碑严格仅保留结构化事件（lifecycle / decision / delivery），不再混入自由聊天输入
  assert.ok(
    bizDetail.milestones.every(m => m.kind === 'lifecycle' || m.kind === 'decision' || m.kind === 'delivery'),
    'business milestones must only include structured lifecycle/decision/delivery events',
  );

  // 对话消息流（directChats / directChat）完整保留真实用户追问，同时排除内部拍板指令包
  const workerChat = bizDetail.directChats[worker.id] ?? [];
  assert.equal(workerChat.some(e => e.text.includes('飞书群里给执行者的补充约束应保留在时间线')), true);
  assert.equal(workerChat.some(e => e.text.includes('这条发给执行者的直连追问不应出现在时间线里')), true);

  const coordDetail = await reader.taskDetail(coord.id);
  assert.ok(coordDetail);
  assert.ok(
    coordDetail.milestones.every(m => m.kind === 'lifecycle' || m.kind === 'decision' || m.kind === 'delivery'),
    'actor milestones must only include structured lifecycle/decision/delivery events',
  );
  assert.equal(coordDetail.directChat.some(e => e.text.includes('协调者请优先打包发布说明')), true);
});

test('completed workers under active business task classify as queued_waiting/awaiting_coordinator with clean displayTitle and no acceptance inlineAction', async t => {
  const root = await mkdtemp(join(tmpdir(), 'kanban-acceptance-title-'));
  const store = new ControlPlaneStore(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'p1', name: 'OpenTest', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'coord:p1',
    prompt: 'Coordinate OpenTest',
    contextDirectory: root,
    skillPath: null,
    createdAt: 100,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', chatId: 'oc_p1', updatedAt: 100 });

  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '验收短标题测试',
    source: { kind: 'manual', createdAt: 100 },
    now: 100,
  });
  const longRawPrompt = '你是 OpenTest Worker。请严格按照 200 字以上机器派发提示词执行：先检查分支，再运行完整单元测试，不要修改其他无关目录，最后整理详细报告并汇报结果。RAW_DELEGATION_PROMPT_DUMP_MARKER';
  const worker = store.actors.createWorker({
    id: 'w-acc-1',
    projectId: 'p1',
    sourceId: 'w:acc:1',
    prompt: longRawPrompt,
    displayTitle: '串口驱动兼容修复',
    dispatchedAt: 200,
    dispatchRequestId: 'req-acc-1',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 200,
  });
  store.actors.saveTask({ ...worker, status: 'idle', executionStatus: 'completed', updatedAt: 500 });
  store.projects.assignBusinessTask('p1', biz.id, worker.id, coord.id);
  store.actors.recordCompletion({
    taskId: worker.id,
    callerId: coord.id,
    projectId: 'p1',
    requestId: 'comp-acc-1',
    outcome: 'delivered',
    summary: '已完成驱动兼容性修复并通过冒烟验证',
    deliveryReferences: [{
      kind: 'pr',
      label: 'PR #113',
      ref: 'https://github.com/mingtaojin/agent-loop/pull/113',
      url: 'https://github.com/mingtaojin/agent-loop/pull/113',
    }],
    inboxSequence: 1,
    pendingInputIds: [],
    at: 500,
  });

  const reader = new ProjectDashboardReader(store, undefined, undefined, undefined, testExecution.coordinator);
  const overview = reader.workbenchOverview();
  const accItem = overview.supervisory?.items.find(i => i.businessTaskId === biz.id);
  assert.ok(accItem);
  assert.equal(accItem.supervisory.status, 'queued_waiting');
  assert.equal(accItem.supervisory.subStatus, 'awaiting_coordinator');
  assert.equal(accItem.supervisory.subLabel, '待协调者推进');
  assert.equal(accItem.supervisory.requiresTriage, false);
  assert.equal(accItem.inlineAction, null);
  assert.equal(accItem.decisionSummary.sourceKind, 'completion');
  assert.equal(accItem.decisionSummary.sourceLabel, '已完工待收口');

  const detail = await reader.businessTaskDetail(biz.id);
  assert.ok(detail);
  assert.equal(detail.workers.length, 1);
  assert.equal(detail.workers[0]?.displayTitle, '串口驱动兼容修复');
  assert.doesNotMatch(detail.workers[0]?.displayTitle ?? '', /RAW_DELEGATION_PROMPT_DUMP_MARKER/);
});
