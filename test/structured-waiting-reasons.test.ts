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
  WAITING_SUMMARY_MAX_LENGTH,
  businessTaskIdSchema,
  projectConfigSchema,
  waitingCategoryLabel,
} from '../src/domain.js';
import { ProjectDashboardReader, dashboardEvent } from '../src/dashboard/reader.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import { manageBusinessTaskArgsSchema, manageWorkerArgsSchema } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

const V10_BUSINESS_TASKS_DDL = `CREATE TABLE business_tasks__v10 (
  id                      TEXT    PRIMARY KEY,
  project_id              TEXT    NOT NULL REFERENCES projects(id),
  coordinator_actor_id    TEXT    NOT NULL REFERENCES actors(id),
  title                   TEXT    NOT NULL CHECK (length(trim(title)) > 0),
  goal                    TEXT    NOT NULL DEFAULT '',
  source_kind             TEXT    NOT NULL CHECK (source_kind IN ('issue', 'user_input', 'worker_report', 'manual')),
  source_json             TEXT    NOT NULL,
  declared_status         TEXT    NOT NULL DEFAULT 'open' CHECK (declared_status IN ('open', 'waiting', 'blocked', 'closed')),
  status_note             TEXT    NOT NULL DEFAULT '',
  closure_outcome         TEXT    CHECK (closure_outcome IS NULL OR closure_outcome IN ('delivered', 'handed_off', 'not_needed', 'abandoned')),
  summary                 TEXT    NOT NULL DEFAULT '',
  deliverables_json       TEXT    NOT NULL DEFAULT '[]',
  status_updated_at       INTEGER NOT NULL,
  status_author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  CHECK (
    (declared_status = 'closed' AND closure_outcome IS NOT NULL AND length(trim(summary)) > 0)
    OR (declared_status != 'closed' AND closure_outcome IS NULL)
  ),
  CHECK (
    declared_status NOT IN ('waiting', 'blocked') OR length(trim(status_note)) > 0
  )
) STRICT;`;

test('v10 -> v11 migration adds structured waiting columns, keeps legacy waiting tasks unextracted as 等待中, and upgrades idle coordinator contract to v4', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v10-to-v11-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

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
    threadId: 'thr-coord-v10',
    threadBackend: 'codex',
    threadNode: 'local',
    updatedAt: 1_100,
  });
  initial.close();

  const legacyLongNote = '已完成阶段一纯离线修复、先红后绿单测与全量门禁，推送分支 origin/fix/demo@1234567。排入 test-perf 队列待释机开展阶段二两轮验收。';
  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  raw.exec('DROP TABLE IF EXISTS project_watch_comments; DROP TABLE IF EXISTS business_task_watches; DROP TABLE IF EXISTS project_watch_targets;');
  raw.exec(V10_BUSINESS_TASKS_DDL);
  raw.exec('DROP TABLE business_tasks; ALTER TABLE business_tasks__v10 RENAME TO business_tasks;');
  raw.exec('CREATE INDEX idx_business_tasks_project ON business_tasks (project_id, declared_status, updated_at DESC);');
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
      declared_status, status_note, closure_outcome, summary, deliverables_json,
      status_updated_at, status_author_actor_id, version, created_at, updated_at
    ) VALUES (?, 'p1', ?, ?, '', 'manual', '{"kind":"manual","createdAt":1200}',
      'waiting', ?, NULL, '', '[]', 1200, ?, 1, 1200, 1200)
  `).run('business:legacy-wait-1', coord.id, '历史老等待任务（不应提炼）', legacyLongNote, coord.id);
  raw.prepare('UPDATE actors SET tool_contract_version = 3 WHERE id = ?').run(coord.id);
  raw.exec('PRAGMA user_version = 10; COMMIT; PRAGMA foreign_keys = ON;');
  raw.close();

  const upgraded = new ControlPlaneStore(dir);
  t.after(() => upgraded.close());

  const versionRow = upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 13);
  assert.equal(CURRENT_TOOL_CONTRACT_VERSION, 6);

  assert.equal(upgraded.actors.toolContractVersion(coord.id), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(upgraded.actors.task(coord.id).threadId, null);

  // Legacy waiting task stays unextracted
  const legacyTask = upgraded.projects.findBusinessTask('business:legacy-wait-1');
  assert.ok(legacyTask);
  assert.equal(legacyTask.declaredStatus, 'waiting');
  assert.equal(legacyTask.waitingCategory, null);
  assert.equal(legacyTask.waitingSummary, '');
  assert.equal(legacyTask.statusNote, legacyLongNote);

  // Dashboard keeps legacy waiting task as 等待中 without heuristic extraction
  const reader = new ProjectDashboardReader(upgraded, undefined, undefined, undefined, testExecution.coordinator);
  const overview = reader.workbenchOverview();
  const supItem = overview.supervisory.items.find(it => it.businessTaskId === legacyTask.id);
  assert.ok(supItem);
  assert.equal(supItem.supervisory.status, 'queued_waiting');
  assert.equal(supItem.supervisory.subLabel, '等待中');
  assert.equal(supItem.waitingCategory, null);
  assert.equal(supItem.waitingSummary, null);
  assert.equal(supItem.decisionSummary.sourceLabel, '等待说明');
  assert.ok(supItem.decisionSummary.text.startsWith('已完成阶段一纯离线修复'));

  // Updating unrelated fields on a legacy waiting task still succeeds without forcing status rewrite
  const updatedLegacy = upgraded.projects.updateBusinessTask({
    projectId: 'p1',
    businessTaskId: legacyTask.id,
    authorTaskId: coord.id,
    addDeliverables: [{ kind: 'branch', ref: 'origin/fix/demo@1234567' }],
  });
  assert.equal(updatedLegacy.declaredStatus, 'waiting');
  assert.equal(updatedLegacy.waitingCategory, null);
  assert.equal(updatedLegacy.waitingSummary, '');
  assert.equal(updatedLegacy.deliverables.length, 1);
});

test('structured waiting tool contract enforces waitingCategory + <=80-char waitingSummary and clears them on status transitions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-structured-waiting-'));
  const repoDir = join(dir, 'repo');
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Schema rejections
  const invalidPayloads: unknown[] = [
    { action: 'create', requestId: 'r1', title: 'T', status: 'waiting' },
    { action: 'create', requestId: 'r2', title: 'T', status: 'waiting', statusNote: 'only note' },
    { action: 'create', requestId: 'r3', title: 'T', status: 'waiting', waitingCategory: 'resource' },
    { action: 'create', requestId: 'r4', title: 'T', status: 'waiting', waitingSummary: '等实机' },
    { action: 'create', requestId: 'r5', title: 'T', status: 'waiting', waitingCategory: 'resource', waitingSummary: '   ' },
    { action: 'create', requestId: 'r6', title: 'T', status: 'waiting', waitingCategory: 'resource', waitingSummary: '等'.repeat(WAITING_SUMMARY_MAX_LENGTH + 1) },
    { action: 'create', requestId: 'r7', title: 'T', status: 'open', waitingCategory: 'resource', waitingSummary: 'not allowed' },
    { action: 'update', requestId: 'r8', businessTaskId: 'business:1', status: 'waiting', statusNote: 'missing category' },
    { action: 'reopen', requestId: 'r9', businessTaskId: 'business:1', status: 'waiting', summary: 'reopen', statusNote: 'missing category' },
  ];
  for (const payload of invalidPayloads) {
    assert.equal(manageBusinessTaskArgsSchema.safeParse(payload).success, false, JSON.stringify(payload));
  }
  assert.equal(manageWorkerArgsSchema.safeParse({
    action: 'finish',
    requestId: 'fw-bad',
    workerTaskId: 'w-1',
    outcome: 'delivered',
    summary: 'done',
    taskUpdate: { status: 'waiting', statusNote: 'no structured waiting fields' },
  }).success, false);

  // Runtime lifecycle + dashboard projection + host-tool event formatting
  const config = configSchema.parse({
    dataDir: join(dir, 'data'),
    projects: [{ id: 'app', name: 'OpenTest 项目协调者', directory: repoDir, repositories: [] }],
    feishu: { userOpenId: 'owner-1' },
    execution: testExecution,
  });
  await import('node:fs/promises').then(fs => fs.mkdir(repoDir, { recursive: true }));
  const loop = new ControlPlaneRuntime(config, {
    codex: new CodexFake(),
    feishu: new FeishuFake(),
    github: new GitHubFake(),
  });
  t.after(() => loop.close());
  await loop.projects.ensure();
  const coordId = loop.store.projects.routing('app')!.coordinatorTaskId;

  // Create prerequisite + waiting tasks with newline collapsing on waitingSummary
  const prereqId = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'c-pre', title: 'OpenTest#2103 工程导入警告修复', status: 'open', source: { kind: 'manual' } },
  })).businessTask.id;

  const waitRes = z.object({
    businessTask: z.object({
      id: businessTaskIdSchema,
      waitingCategory: z.string().nullable(),
      waitingSummary: z.string(),
      statusNote: z.string(),
    }),
  }).parse(await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'c-wait',
      title: 'AutoTest#940 导出停监视修复',
      status: 'waiting',
      waitingCategory: 'resource',
      waitingSummary: '  等 test-perf 实机\n两轮真窗验收  ',
      summary: '阶段一离线修改与全量门禁已全绿',
      statusNote: '详细背景：需要隔离实例验证 2 轮零重试。',
      source: { kind: 'manual' },
    },
  }));
  assert.equal(waitRes.businessTask.waitingCategory, 'resource');
  assert.equal(waitRes.businessTask.waitingSummary, '等 test-perf 实机 两轮真窗验收');

  // Hot context & active board surface waitingCategory + waitingSummary
  const ctx = loop.projects.context(coordId);
  assert.match(ctx, /"waitingCategory":"resource"/);
  assert.match(ctx, /"waitingSummary":"等 test-perf 实机 两轮真窗验收"/);

  const board = z.object({ items: z.array(z.record(z.string(), z.unknown())) }).parse(await loop.projectCall(coordId, {
    tool: 'project_board',
    arguments: { view: 'active', status: 'active', offset: 0, limit: 20 },
  }));
  const waitBoardItem = board.items.find(it => it.id === waitRes.businessTask.id);
  assert.equal(waitBoardItem?.waitingCategory, 'resource');
  assert.equal(waitBoardItem?.waitingSummary, '等 test-perf 实机 两轮真窗验收');

  // Host tool trace formats waitingCategory + waitingSummary cleanly
  const traceEvent = dashboardEvent({
    key: 'trace-wait',
    seq: 1,
    taskId: coordId,
    threadId: 'thr-1',
    turnId: 'turn-1',
    itemId: 'host-tool:mcp:wait-1',
    kind: 'tool_end',
    label: 'manage_business_task.update · completed',
    text: JSON.stringify({
      ok: true,
      tool: 'manage_business_task',
      action: 'update',
      args: {
        action: 'update',
        status: 'waiting',
        waitingCategory: 'merge_batch',
        waitingSummary: '已验通，等并入主仓第 11 批大 PR',
      },
      result: { businessTask: { title: 'OpenTest#2087 色标输入修复' } },
    }),
    createdAt: 5_000,
  });
  assert.match(traceEvent?.text ?? '', /状态：等合流发版/);
  assert.match(traceEvent?.text ?? '', /已验通，等并入主仓第 11 批大 PR/);

  // Update waiting task to wait on prereqId -> dependency category
  await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'u-dep',
      businessTaskId: waitRes.businessTask.id,
      status: 'waiting',
      waitingCategory: 'dependency',
      waitingSummary: '等 #2103 修复合入后再复测',
      waitForTaskIds: [prereqId],
    },
  });

  // Closing prereqId auto-unblocks downstream task and clears waitingCategory/waitingSummary
  await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'close-pre',
      businessTaskId: prereqId,
      outcome: 'delivered',
      summary: '#2103 已合入主干',
      autoFinishWorkers: false,
    },
  });
  const unblocked = loop.store.projects.getBusinessTask('app', waitRes.businessTask.id);
  assert.equal(unblocked.declaredStatus, 'open');
  assert.equal(unblocked.waitingCategory, null);
  assert.equal(unblocked.waitingSummary, '');
  assert.equal(unblocked.statusNote, '');

  // Transition waiting -> blocked clears waitingCategory/waitingSummary
  await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'u-wait-2',
      businessTaskId: waitRes.businessTask.id,
      status: 'waiting',
      waitingCategory: 'external',
      waitingSummary: '等上游 OpenTest#2052 修复合入',
    },
  });
  await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'u-block-2',
      businessTaskId: waitRes.businessTask.id,
      status: 'blocked',
      statusNote: '测试机磁盘不足',
    },
  });
  const blocked = loop.store.projects.getBusinessTask('app', waitRes.businessTask.id);
  assert.equal(blocked.declaredStatus, 'blocked');
  assert.equal(blocked.waitingCategory, null);
  assert.equal(blocked.waitingSummary, '');

  // Finish worker with structured waiting update -> then close clears waiting fields
  const dispatched = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'd-w1',
      title: '阶段一离线修复',
      prompt: 'Fix offline tests.',
      execution: testExecution.worker,
      businessTaskId: waitRes.businessTask.id,
    },
  }));
  await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'f-w1',
      workerTaskId: dispatched.taskId,
      outcome: 'delivered',
      summary: '阶段一离线门禁全绿',
      deliverables: [],
      taskUpdate: {
        status: 'waiting',
        waitingCategory: 'merge_batch',
        waitingSummary: '已验通，等并入主仓第 11 批大 PR',
      },
    },
  });
  const afterFinish = loop.store.projects.getBusinessTask('app', waitRes.businessTask.id);
  assert.equal(afterFinish.declaredStatus, 'waiting');
  assert.equal(afterFinish.waitingCategory, 'merge_batch');
  assert.equal(afterFinish.waitingSummary, '已验通，等并入主仓第 11 批大 PR');
  assert.equal(waitingCategoryLabel(afterFinish.waitingCategory!), '等合流发版');
});

