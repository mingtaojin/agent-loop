import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  deliverableInputSchema,
  deliverableSchema,
  normalizeLegacyDeliverable,
  projectConfigSchema,
} from '../src/domain.js';
import { coordinatorToolCallSchema } from '../src/tools.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { resolveStructuredActorTitle } from '../src/dashboard/view-model.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { dispatchWorker, testProject } from './coordinated-runtime.js';
import { testExecution } from './test-config.js';

test('v9 -> v10 migration converts all legacy string deliverables (including remote neo:/ paths) to structured Deliverable[] idempotently and upgrades idle coordinators to v3', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-to-v10-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Create a database with v10 DDL, seed rows, then stamp legacy string[] JSON & PRAGMA user_version = 9
  const initial = new ControlPlaneStore(dir);
  initial.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'p1',
    name: 'OpenTest',
    directory: join(dir, 'repo'),
    repositories: [],
  }));
  const coord = initial.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate OpenTest',
    contextDirectory: join(dir, 'coord'),
    skillPath: null,
    createdAt: 1_000,
  });
  initial.actors.saveTask({
    ...coord,
    status: 'idle',
    executionStatus: 'idle',
    threadId: 'thr-coord-old',
    threadBackend: 'codex',
    threadNode: 'local',
    updatedAt: 1_100,
  });
  const worker = initial.actors.createWorker({
    id: 'worker-legacy-1',
    projectId: 'p1',
    sourceId: 'project:p1:dispatch:coord-1:req-1',
    prompt: '你是 OpenTest 缺陷修复 Worker，负责不要从这里正则抠标题。',
    dispatchedAt: 1_200,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: coord.id,
    contextDirectory: join(dir, 'w1'),
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 1_200,
  });
  const { businessTask: biz } = initial.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '历史交付物迁移验证',
    source: { kind: 'manual', createdAt: 1_200 },
    now: 1_200,
  });
  initial.projects.assignBusinessTask('p1', biz.id, worker.id, coord.id);
  initial.actors.recordCompletion({
    taskId: worker.id,
    callerId: coord.id,
    projectId: 'p1',
    requestId: 'comp-legacy-1',
    outcome: 'delivered',
    summary: '完成迁移前测试',
    deliveryReferences: [],
    inboxSequence: 1,
    pendingInputIds: [],
    at: 1_500,
  });
  initial.close();

  const legacyBizDeliverables = [
    'https://github.com/crysound/OpenTest/pull/1582',
    'https://github.com/crysound/OpenTest/pull/1582', // duplicate must be deduped
    'https://github.com/crysound/OpenTest/issues/1482',
    'https://github.com/crysound/OpenTest/issues/1482#issuecomment-12345',
    'https://github.com/mingtaojin/agent-loop/actions/runs/50733832948',
    'https://github.com/mingtaojin/agent-loop/releases/tag/agent-loop-pr-118-4b9e4727',
    'https://docs.example.com/guide/verify',
    'OpenTest:origin/fix/main-1482@d2499651734f385169b8f1c4788503421473db1a',
    'crysound/OpenTest@4b9e4727e912c1a2271840061f86680c11e384fb',
    'neo:/Users/an/IdeaProjects/OpenTest/docs/report.md',
    '/Users/developer/IdeaProjects/agent-loop/dist/cli.js',
    '43b07fa0a72c09b9621701974c356797966cab73',
    '已完成 17 机实机回归',
  ];
  const legacyCompletionRefs = [
    'neo:/Users/an/artifacts/verification.png',
    'https://github.com/mingtaojin/agent-loop/pull/118',
  ];

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  raw.exec('DROP TABLE IF EXISTS project_watch_comments; DROP TABLE IF EXISTS business_task_watches; DROP TABLE IF EXISTS project_watch_targets;');
  raw.prepare('UPDATE actors SET tool_contract_version = 2 WHERE id = ?').run(coord.id);
  raw.prepare('UPDATE business_tasks SET deliverables_json = ? WHERE id = ?').run(JSON.stringify(legacyBizDeliverables), biz.id);
  raw.prepare('UPDATE actor_completions SET delivery_references_json = ? WHERE actor_id = ?').run(JSON.stringify(legacyCompletionRefs), worker.id);
  raw.exec('PRAGMA user_version = 9; COMMIT; PRAGMA foreign_keys = ON;');
  raw.close();

  const upgraded = new ControlPlaneStore(dir);
  const versionRow = upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 13);
  assert.equal(CURRENT_TOOL_CONTRACT_VERSION, 6);

  // Idle coordinator rotated to upgrade to current tool contract version
  assert.equal(upgraded.actors.toolContractVersion(coord.id), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(upgraded.actors.task(coord.id).threadId, null);

  const migratedBiz = upgraded.projects.findBusinessTask(biz.id);
  assert.ok(migratedBiz);
  assert.equal(migratedBiz.deliverables.length, 12, 'duplicate PR URL must be deduplicated during migration');
  for (const item of migratedBiz.deliverables) {
    assert.doesNotThrow(() => deliverableSchema.parse(item));
  }

  const byKind = (kind: string) => migratedBiz.deliverables.filter(d => d.kind === kind);
  assert.equal(byKind('pr').length, 1);
  assert.equal(byKind('pr')[0]?.label, '#1582');
  assert.equal(byKind('pr')[0]?.url, 'https://github.com/crysound/OpenTest/pull/1582');

  assert.equal(byKind('issue').length, 2);
  assert.equal(byKind('ci').length, 1);
  assert.equal(byKind('release').length, 1);
  assert.equal(byKind('link').length, 1);
  assert.equal(byKind('branch').length, 1);
  assert.equal(byKind('branch')[0]?.label, 'fix/main-1482');
  assert.equal(byKind('branch')[0]?.meta, 'd249965');
  assert.equal(byKind('commit').length, 2);

  const fileItems = byKind('file');
  assert.equal(fileItems.length, 2);
  const neoFile = fileItems.find(d => d.ref.startsWith('neo:/'));
  assert.ok(neoFile, 'remote neo:/ path must be classified as structured file');
  assert.equal(neoFile.meta, 'neo');
  assert.equal(neoFile.label, 'report.md');
  assert.equal(fileItems.some(d => d.label === 'cli.js'), true);

  assert.equal(byKind('note').length, 1);
  assert.equal(byKind('note')[0]?.ref, '已完成 17 机实机回归');

  const migratedComp = upgraded.actors.readCompletion(worker.id);
  assert.equal(migratedComp.lifecycle.kind, 'completed');
  assert.equal(migratedComp.lifecycle.deliveryReferences.length, 2);
  assert.equal(migratedComp.lifecycle.deliveryReferences[0]?.kind, 'file');
  assert.equal(migratedComp.lifecycle.deliveryReferences[0]?.meta, 'neo');
  assert.equal(migratedComp.lifecycle.deliveryReferences[1]?.kind, 'pr');

  // Helper sanity check: legacy parser handles whitespace/empty strings deterministically
  assert.deepEqual(normalizeLegacyDeliverable('   '), { kind: 'note', label: '交付项', ref: '-' });
  assert.equal(normalizeLegacyDeliverable('https://github.com/mingtaojin/agent-loop/pull/118').kind, 'pr');

  upgraded.close();

  // Re-opening read-only succeeds cleanly after migration
  const reopened = new ControlPlaneStore(dir, { readOnly: true });
  t.after(() => reopened.close());
  assert.equal(reopened.projects.findBusinessTask(biz.id)?.deliverables.length, 12);
});

test('tool contract v3 rejects raw string deliverables and accepts structured DeliverableInput objects', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-v3-deliverables-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [testProject(root)],
  });
  const loop = new ControlPlaneRuntime(config, { codex: new CodexFake(), feishu: new FeishuFake(), github: new GitHubFake() });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  await loop.projects.ensure();
  await loop.tick();
  const coordId = loop.store.projects.routing('fixture')!.coordinatorTaskId;

  // Tool contract schema rejects raw string deliverables at ingress
  const rejectedBizCreate = coordinatorToolCallSchema.safeParse({
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'reject-raw-str-1',
      title: '拒绝裸字符串交付物',
      deliverables: ['https://github.com/mingtaojin/agent-loop/pull/999'],
    },
  });
  assert.equal(rejectedBizCreate.success, false);

  // Tool contract schema accepts structured DeliverableInput (including omitted optional label) and normalizes label
  const parsedCreateCall = coordinatorToolCallSchema.parse({
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'accept-struct-1',
      title: '接受强类型交付物',
      deliverables: [
        { kind: 'pr', ref: 'https://github.com/mingtaojin/agent-loop/pull/999', url: 'https://github.com/mingtaojin/agent-loop/pull/999' },
        { kind: 'file', ref: 'neo:/Users/an/out.log', meta: 'neo' },
      ],
    },
  });
  assert.equal(deliverableInputSchema.parse({ kind: 'commit', ref: '43b07fa0a72c09b9621701974c356797966cab73' }).label, '43b07fa0a72c09b9621701974c356797966cab73');

  const created = z.object({ businessTask: z.object({ id: z.string(), deliverables: z.array(deliverableSchema) }) }).parse(
    await loop.projectCall(coordId, parsedCreateCall),
  );
  assert.equal(created.businessTask.deliverables.length, 2);
  assert.equal(created.businessTask.deliverables[0]?.kind, 'pr');
  assert.ok(created.businessTask.deliverables[0]!.label.length > 0, 'omitted label auto-populates deterministically');
  assert.equal(created.businessTask.deliverables[1]?.kind, 'file');
  assert.equal(created.businessTask.deliverables[1]?.meta, 'neo');

  const worker = await dispatchWorker(loop, 'Finish structured work', { requestId: 'disp-struct-w1', title: '结构化交付执行者' });
  const rejectedWorkerFinish = coordinatorToolCallSchema.safeParse({
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'reject-worker-str',
      workerTaskId: worker.id,
      outcome: 'delivered',
      summary: '完成',
      deliverables: ['commit:deadbeef'],
    },
  });
  assert.equal(rejectedWorkerFinish.success, false);
});

test('dashboard strips all free-text fallback, prompt-regex titles, rawPrompt, taskRecords, and text-regex WAITING while preserving full direct chat streams', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-strict-dashboard-'));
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
    createdAt: 1_000,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', chatId: 'oc_p1', updatedAt: 1_100 });

  // Legacy worker WITHOUT display_title, with noisy long prompt & free-text final summary
  const legacyWorker = store.actors.createWorker({
    id: 'w-legacy-9999',
    projectId: 'p1',
    sourceId: 'w:legacy:9999',
    prompt: '你是 OpenTest 缺陷修复 Worker，负责请使用 poteto-mode 修复串口重连崩溃。SECRET_PROMPT_TEXT',
    dispatchedAt: 1_200,
    dispatchRequestId: 'req-legacy',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 1_200,
  });
  store.actors.saveTask({
    ...legacyWorker,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-legacy',
    threadBackend: 'codex',
    threadNode: 'local',
    updatedAt: 2_000,
  });
  store.db.prepare('UPDATE actors SET last_final_summary = ? WHERE id = ?').run(
    'FREE_TEXT_FINAL_SUMMARY_SHOULD_NOT_LEAK',
    legacyWorker.id,
  );

  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '严格结构化验证任务',
    source: { kind: 'manual', createdAt: 1_200 },
    now: 1_200,
  });
  store.projects.assignBusinessTask('p1', biz.id, legacyWorker.id, coord.id);

  // Seed all 4 former free-text fallback sources that must NO LONGER feed decisionSummary
  store.outbox.enqueueGroupMessage(coord.id, 'FREE_TEXT_GROUP_REPORT_SHOULD_NOT_LEAK', {
    chat_id: 'oc_p1',
    generation: 0,
    project_id: 'p1',
    request_id: 'out-rep-1',
  });
  store.projects.upsertProjectNote('p1', {
    key: 'legacy-note',
    kind: 'note',
    text: 'FREE_TEXT_TASK_RECORD_SHOULD_NOT_LEAK',
    authorTaskId: coord.id,
    requestId: 'rec-legacy-1',
    scope: { kind: 'task', taskId: legacyWorker.id },
  });
  store.mailbox.receive(coord.id, {
    id: 'msg-worker-rep',
    chatId: '',
    senderId: legacyWorker.id,
    chatType: 'p2p',
    text: 'FREE_TEXT_WORKER_REPORT_SHOULD_NOT_LEAK',
    attachments: [],
    createdAt: 2_200,
  }, 'source', {
    kind: 'agent_message',
    projectId: 'p1',
    fromTaskId: legacyWorker.id,
    toTaskId: coord.id,
    requestId: 'am-legacy-1',
    references: [],
    sources: [],
  });

  // Seed real user/assistant conversation messages (MUST be preserved in directChat / directChats)
  store.mailbox.receive(legacyWorker.id, {
    id: 'dashboard:chat-u1',
    chatId: '',
    senderId: 'dashboard:operator',
    chatType: 'group',
    text: '请问当前进度是否阻塞？',
    attachments: [],
    createdAt: 2_300,
  }, 'user');
  store.actors.recordExecutionEvent(legacyWorker.id, { backend: 'codex', node: 'local' }, {
    threadId: 'thr-legacy',
    turnId: 'turn-1',
    itemId: 'msg-a1',
    kind: 'agent_message',
    label: '回复',
    text: '没有阻塞，正在等待单元测试跑完，预计 2 分钟。',
    isFinalAnswer: true,
    createdAt: 2_400,
  });

  const reader = new ProjectDashboardReader(store, undefined, undefined, undefined, testExecution.coordinator);
  const overview = reader.workbenchOverview();
  const supItem = overview.supervisory.items.find(i => i.businessTaskId === biz.id);
  assert.ok(supItem);

  // 1. decisionSummary must NOT leak any of the 4 free-text sources
  assert.equal(supItem.decisionSummary.sourceKind, 'fallback');
  assert.doesNotMatch(supItem.decisionSummary.text, /FREE_TEXT_/);

  // 2. Legacy worker without display_title gets deterministic structured fallback title, never regex-mined prompt
  assert.equal(
    resolveStructuredActorTitle({ id: legacyWorker.id, role: 'worker', explicitTitle: null }),
    '历史执行者 · w-legacy',
  );
  const bizDetail = await reader.businessTaskDetail(biz.id);
  assert.ok(bizDetail);
  assert.equal(bizDetail.workers[0]?.displayTitle, '历史执行者 · w-legacy');
  assert.equal('rawPrompt' in bizDetail.workers[0]!, false);

  // 3. Milestones strictly structured only (no user_input/report/record)
  assert.ok(bizDetail.milestones.every(m => m.kind === 'lifecycle' || m.kind === 'decision' || m.kind === 'delivery'));
  assert.equal(bizDetail.milestones.some(m => m.text.includes('FREE_TEXT_')), false);

  // 4. Direct chat stream is fully preserved with both user & assistant turns
  const workerDirect = bizDetail.directChats[legacyWorker.id] ?? [];
  assert.equal(workerDirect.length, 2);
  assert.equal(workerDirect[0]?.role, 'user');
  assert.equal(workerDirect[0]?.text, '请问当前进度是否阻塞？');
  assert.equal(workerDirect[1]?.role, 'assistant');
  assert.equal(workerDirect[1]?.text, '没有阻塞，正在等待单元测试跑完，预计 2 分钟。');

  // 5. eventType no longer regex-guesses WAITING from text words like '等待'/'阻塞'
  const agentTimelineEntry = bizDetail.timeline.find(e => e.text.includes('没有阻塞，正在等待单元测试跑完'));
  assert.ok(agentTimelineEntry);
  assert.equal(agentTimelineEntry.type, 'NARRATIVE', 'agent_message containing 等待/阻塞 must stay NARRATIVE, not regex-guessed WAITING');

  // 6. HTTP /api/tasks/:id omits retired taskRecords
  const server = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(() => server.close());
  const taskRes = await fetch(`${server.url}/api/tasks/${encodeURIComponent(legacyWorker.id)}`);
  assert.equal(taskRes.status, 200);
  const taskJson = await taskRes.json() as Record<string, unknown>;
  assert.equal('taskRecords' in taskJson, false, '/api/tasks/:id must not expose retired taskRecords');
  assert.equal(Array.isArray(taskJson.directChat), true);
  assert.equal((taskJson.directChat as unknown[]).length, 2);

  // 7. Frontend bundle parses cleanly and contains zero legacy regex guessing helpers
  assert.doesNotThrow(() => new Function(dashboardScript), 'dashboardScript must be valid JavaScript');
  assert.equal(dashboardScript.includes('classifyDeliveryRef'), false);
  assert.equal(dashboardScript.includes('isSameStreamContent'), false);
  assert.equal(dashboardScript.includes('deriveCleanActorTitle'), false);
});
