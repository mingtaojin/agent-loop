import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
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
import { dashboardScript } from '../src/dashboard/page.js';
import { ProjectDashboardReader, dashboardEvent } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import { manageBusinessTaskArgsSchema, manageWorkerArgsSchema } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { testExecution } from './test-config.js';

class DomEl {
  private _children: DomEl[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  disabled = false;
  checked = true;
  open = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  placeholder = '';
  rows = 2;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, ((ev?: unknown) => void)[]>();
  classList = {
    add: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(n); this.className = [...s].join(' '); },
    remove: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(n); this.className = [...s].join(' '); },
    toggle: (n: string, f?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = f !== undefined ? f : !s.has(n);
      if (next) s.add(n); else s.delete(n);
      this.className = [...s].join(' ');
    },
    contains: (n: string) => this.className.split(/\s+/).filter(Boolean).includes(n),
  };
  constructor(readonly tagName = '') {}
  private flatten(children: DomEl[]): DomEl[] {
    const out: DomEl[] = [];
    for (const c of children) {
      if (c.tagName === 'fragment') { out.push(...c._children); c._children = []; }
      else out.push(c);
    }
    return out;
  }
  get childNodes(): MockNodeList<DomEl> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  append(...children: DomEl[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: DomEl[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  focus() {}
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} }); }
  dispatch(name: string, ev: unknown = {}) { for (const fn of this.listeners.get(name) ?? []) fn(ev); }
  contains(target: DomEl): boolean { return target === this || this._children.some(c => c.contains(target)); }
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r));
}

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
  assert.equal(SCHEMA_VERSION, 12);
  assert.equal(CURRENT_TOOL_CONTRACT_VERSION, 5);

  // Idle coordinator upgraded to current tool contract and rotated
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

test('workbench UI renders structured waiting labels, concise waiting summaries, active dependency titles, category filter pills, board card badges, and drawer progress separation while keeping legacy waiting untouched', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-waiting-ui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  store.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'opentest',
    name: 'OpenTest 项目协调者',
    directory: join(dir, 'repo'),
    repositories: [],
  }));
  const coord = store.actors.createCoordinator({
    id: 'coord-ot',
    projectId: 'opentest',
    sourceId: 'project:opentest',
    prompt: 'Coordinate OpenTest',
    contextDirectory: join(dir, 'coord'),
    skillPath: null,
    createdAt: 1_000,
  });

  const { businessTask: prereqTask } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: '#2103 工程导入警告修复',
    status: 'open',
    source: { kind: 'manual', createdAt: 1_050 },
    now: 1_050,
  });
  const { businessTask: tResource } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: 'AutoTest#952 计权标签修复',
    status: 'waiting',
    waitingCategory: 'resource',
    waitingSummary: '等 test-perf 实机两轮验收',
    summary: '阶段一离线修改与 35/35 单测全绿，分支已推送',
    statusNote: '详细背景：需独立实例连跑两轮零重试。',
    source: { kind: 'manual', createdAt: 1_100 },
    now: 1_100,
  });
  const { businessTask: tMerge } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: 'OpenTest#2087 色标输入失焦修复',
    status: 'waiting',
    waitingCategory: 'merge_batch',
    waitingSummary: '已验通，等并入主仓第 11 批大 PR',
    summary: '前后端门禁与隔离实机五场景验通',
    source: { kind: 'manual', createdAt: 1_200 },
    now: 1_200,
  });
  const { businessTask: tExternal } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: 'AutoTest#909 双虚拟设备托管',
    status: 'waiting',
    waitingCategory: 'external',
    waitingSummary: '等上游 OpenTest#2052 修复合入',
    source: { kind: 'manual', createdAt: 1_300 },
    now: 1_300,
  });
  const { businessTask: tDep } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: 'AutoTest#940 导出未受管停监视',
    status: 'waiting',
    waitingCategory: 'dependency',
    waitingSummary: '等 #2103 合入后复测关单',
    waitForTaskIds: [prereqTask.id],
    source: { kind: 'manual', createdAt: 1_400 },
    now: 1_400,
  });
  // Legacy waiting task (no waitingCategory / waitingSummary)
  const { businessTask: tLegacy } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: '历史老等待任务 #866',
    status: 'waiting',
    statusNote: '老任务原始长说明，不应被正则提炼',
    source: { kind: 'manual', createdAt: 1_500 },
    now: 1_500,
  });

  const server = await startDashboard({ dataDir: dir, port: 0, host: '127.0.0.1' });
  t.after(() => server.close());

  const snapRes = await fetch(`${server.url}/api/snapshot?view=workbench`);
  assert.equal(snapRes.status, 200);
  const snapJson = await snapRes.json() as Record<string, unknown>;
  const detailResResource = await fetch(`${server.url}/api/business-tasks/${encodeURIComponent(tResource.id)}`);
  const detailResource = await detailResResource.json() as Record<string, unknown>;
  const detailResLegacy = await fetch(`${server.url}/api/business-tasks/${encodeURIComponent(tLegacy.id)}`);
  const detailLegacy = await detailResLegacy.json() as Record<string, unknown>;

  // Boot real dashboardScript in VM DOM harness
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id.includes('input') ? 'input' : 'div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const ctx = createContext({
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    Error,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: () => 1,
    clearInterval: () => {},
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState: () => {} },
    EventSource: class { close() {} },
    document: {
      documentElement: docRoot,
      activeElement: null,
      hidden: false,
      getElementById: (id: string) => getEl(id),
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      addEventListener: () => {},
    },
    window: { innerWidth: 1440, addEventListener: () => {} },
    fetch: async (url: string) => {
      if (url.startsWith('/api/snapshot')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => snapJson };
      }
      if (url.includes(encodeURIComponent(tResource.id))) {
        return { ok: true, status: 200, headers: new Map(), json: async () => detailResource };
      }
      if (url.includes(encodeURIComponent(tLegacy.id))) {
        return { ok: true, status: 200, headers: new Map(), json: async () => detailLegacy };
      }
      return { ok: true, status: 200, headers: new Map(), json: async () => ({}) };
    },
  });
  runInContext(dashboardScript, ctx);
  await flush();

  const boardHost = getEl('board-host');
  const listText = boardHost.textContent;

  // 1. Structured labels & concise waiting summaries appear in L1 list; legacy stays 等待中
  assert.match(listText, /等环境\/槽位/);
  assert.match(listText, /等 test-perf 实机两轮验收/);
  assert.match(listText, /等合流发版/);
  assert.match(listText, /已验通，等并入主仓第 11 批大 PR/);
  assert.match(listText, /等外部\/同事/);
  assert.match(listText, /等上游 OpenTest#2052 修复合入/);
  assert.match(listText, /等前置任务/);
  assert.match(listText, /等前置：#2103 工程导入警告修复/);
  assert.match(listText, /老任务原始长说明，不应被正则提炼/);

  // 2. Waiting subfilter bar groups by business waiting reasons (plus legacy 等待中 & 待派发)
  const filterPills = boardHost.descendants().filter(el => el.dataset.waitingSubfilter);
  const pillLabels = filterPills.map(p => p.textContent);
  assert.ok(pillLabels.includes('全部等待 (6)'), `expected 全部等待 (6), got ${pillLabels.join(', ')}`);
  assert.ok(pillLabels.includes('等环境/槽位 (1)'));
  assert.ok(pillLabels.includes('等合流发版 (1)'));
  assert.ok(pillLabels.includes('等外部/同事 (1)'));
  assert.ok(pillLabels.includes('等前置任务 (1)'));
  assert.ok(pillLabels.includes('待派发 (1)'));
  assert.ok(pillLabels.includes('等待中 (1)'));

  // Clicking 等环境/槽位 filter narrows list to only tResource
  const resourcePill = filterPills.find(p => p.dataset.waitingSubfilter === 'cat:resource');
  assert.ok(resourcePill);
  resourcePill.click();
  await flush();
  const resourceFilteredText = boardHost.textContent;
  assert.match(resourceFilteredText, /AutoTest#952 计权标签修复/);
  assert.doesNotMatch(resourceFilteredText, /OpenTest#2087 色标输入失焦修复/);
  assert.doesNotMatch(resourceFilteredText, /历史老等待任务 #866/);

  // Clicking 等待中 filter shows only legacy uncategorized task
  const legacyPill = boardHost.descendants().find(el => el.dataset.waitingSubfilter === 'unclassified');
  assert.ok(legacyPill);
  legacyPill.click();
  await flush();
  const legacyFilteredText = boardHost.textContent;
  assert.match(legacyFilteredText, /历史老等待任务 #866/);
  assert.doesNotMatch(legacyFilteredText, /AutoTest#952 计权标签修复/);

  // Reset to all waiting
  const allPill = boardHost.descendants().find(el => el.dataset.waitingSubfilter === 'all');
  allPill?.click();
  await flush();

  // 3. Board view renders specific waiting sub-labels on every card
  getEl('view-board-btn').click();
  await flush();
  const boardSubBadges = boardHost.descendants().filter(el => el.className.includes('b-card-sub')).map(el => el.textContent);
  assert.ok(boardSubBadges.includes('等环境/槽位'));
  assert.ok(boardSubBadges.includes('等合流发版'));
  assert.ok(boardSubBadges.includes('等外部/同事'));
  assert.ok(boardSubBadges.includes('等前置任务'));
  assert.ok(boardSubBadges.includes('等待中'));

  // 4. Opening L2 drawer on structured waiting task separates waitingSummary (headline), summary (当前进展), and statusNote (等待补充)
  const resourceCard = boardHost.descendants().find(el => el.dataset.itemId === `biz:${tResource.id}`);
  assert.ok(resourceCard);
  resourceCard.click();
  await flush();
  const drawerBodyText = getEl('dr-body').textContent;
  assert.match(drawerBodyText, /当前态势 · 等环境\/槽位/);
  assert.match(drawerBodyText, /等 test-perf 实机两轮验收/);
  assert.match(drawerBodyText, /当前进展/);
  assert.match(drawerBodyText, /阶段一离线修改与 35\/35 单测全绿，分支已推送/);
  assert.match(drawerBodyText, /等待补充/);
  assert.match(drawerBodyText, /详细背景：需独立实例连跑两轮零重试/);

  // 5. Opening L2 drawer on legacy waiting task preserves 等待中 + 等待说明
  const legacyCard = boardHost.descendants().find(el => el.dataset.itemId === `biz:${tLegacy.id}`);
  assert.ok(legacyCard);
  legacyCard.click();
  await flush();
  const legacyDrawerText = getEl('dr-body').textContent;
  assert.match(legacyDrawerText, /当前态势 · 等待中/);
  assert.match(legacyDrawerText, /等待说明/);
  assert.match(legacyDrawerText, /老任务原始长说明，不应被正则提炼/);

  // 6. Search input matches waitingSummary and active dependency title
  getEl('view-list-btn').click();
  await flush();
  const searchInput = getEl('search-input');
  searchInput.value = 'OpenTest#2052';
  searchInput.dispatch('input');
  await flush();
  assert.match(boardHost.textContent, /AutoTest#909 双虚拟设备托管/);
  assert.doesNotMatch(boardHost.textContent, /AutoTest#952 计权标签修复/);

  searchInput.value = '#2103';
  searchInput.dispatch('input');
  await flush();
  assert.match(boardHost.textContent, /AutoTest#940 导出未受管停监视/);

  // Also ensure unused bindings referenced
  assert.ok(tMerge.id && tExternal.id && tDep.id);
});
