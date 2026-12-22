import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { businessTaskIdSchema } from '../src/domain.js';
import type { BusinessTaskCard, BusinessWorkerRow, ProjectDashboard, ProjectTaskCard } from '../src/dashboard/reader.js';
import { deriveActorOperational, deriveBusinessRollup } from '../src/dashboard/view-model.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { MockNodeList } from './helpers/dom-node-list.js';

class Element {
  private _children: Element[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  open = false;
  type = '';
  title = '';
  href = '';
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, ((event?: unknown) => void)[]>();
  classList = {
    add: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(name); this.className = [...s].join(' '); },
    remove: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(name); this.className = [...s].join(' '); },
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name); else s.delete(name);
      this.className = [...s].join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
  };
  constructor(readonly tagName = '') {}
  private flatten(children: Element[]): Element[] {
    const result: Element[] = [];
    for (const child of children) {
      if (child.tagName === 'fragment') {
        result.push(...child._children);
        child._children = [];
      } else {
        result.push(child);
      }
    }
    return result;
  }
  get childNodes(): MockNodeList<Element> {
    return new MockNodeList(this._children);
  }
  get textContent(): string {
    return this._children.length ? this._children.map(child => child.textContent).join('') : this._text;
  }
  set textContent(value: string) {
    this._text = String(value ?? '');
    this._children = [];
  }
  get innerText(): string {
    return this._children.length ? this._children.map(child => child.innerText).join('\n') : this._text;
  }
  append(...children: Element[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: Element[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  click() { for (const listener of this.listeners.get('click') ?? []) listener({}); }
  dispatch(name: string) { for (const listener of this.listeners.get(name) ?? []) listener({}); }
  descendants(): Element[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
}

function makeTaskCard(input: {
  id: string;
  projectId: string;
  role: 'coordinator' | 'worker';
  title: string;
  status: ProjectTaskCard['status'];
  executionStatus?: ProjectTaskCard['executionStatus'];
  requests?: { kind: string; prompt: string }[];
  reason?: string | null;
  updatedAt?: number;
  formalCompletion?: 'open' | 'delivered' | 'terminated';
  nextReminder?: ProjectTaskCard['nextReminder'];
  workSummary?: ProjectTaskCard['workSummary'];
  threadNode?: string | null;
  execution?: ProjectTaskCard['execution'];
}): ProjectTaskCard {
  const executionStatus = input.executionStatus ?? (input.status === 'running' ? 'running' : input.status === 'failed' ? 'failed' : 'idle');
  const formalCompletion = input.formalCompletion ?? 'open';
  const requests = input.requests ?? [];
  const reason = input.reason ?? null;
  const nextReminder = input.nextReminder ?? null;
  const lifecycle: ProjectTaskCard['lifecycle'] = formalCompletion === 'open'
    ? { kind: 'open' }
    : { kind: 'completed', outcome: formalCompletion, deliveryReady: false, summary: 'Done', deliveryReferences: [], at: 100, operationId: 'op', inboxSequence: 0, pendingInputIds: [] };
  const operational = deriveActorOperational({
    role: input.role,
    status: input.status,
    executionStatus,
    formalCompletion,
    reason,
    requests,
    recovery: { attempts: input.status === 'failed' ? 2 : 0, lastError: input.status === 'failed' ? 'Connection lost' : null },
    chatId: 'oc_' + input.id,
    nextReminder,
  });
  return {
    id: input.id,
    projectId: input.projectId,
    role: input.role,
    title: input.title,
    sourceLabel: input.role === 'coordinator' ? '协调者' : '派单',
    sourceKind: input.role === 'coordinator' ? 'coordinator' : 'dispatch',
    sourceUrl: null,
    repository: null,
    issueId: null,
    status: input.status,
    executionStatus,
    reason,
    lifecycle,
    workSummary: input.workSummary ?? { kind: 'no-record' },
    threadId: 'thr-' + input.id,
    threadBackend: input.execution?.backend ?? 'codex',
    threadNode: input.threadNode !== undefined ? input.threadNode : (input.execution?.node ?? 'local'),
    turnId: null,
    chatId: 'oc_' + input.id,
    currentTurn: null,
    latestActivity: null,
    waitingReason: null,
    requests,
    recovery: { attempts: input.status === 'failed' ? 2 : 0, nextAttemptAt: null, lastError: input.status === 'failed' ? 'Connection lost' : null, interruptedTurnId: null, lastUserInputSeq: null },
    createdAt: 0,
    updatedAt: input.updatedAt ?? 100,
    completion: lifecycle,
    completionHistory: [],
    execution: input.execution !== undefined ? input.execution : { backend: 'codex', node: 'local', model: 'gpt-5.4', reasoningEffort: 'high', allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
    interruptCards: [],
    nextReminder,
    watchdog: null,
    currentPlan: null,
    operational,
    displayTitle: input.title,
  };
}

function workerRowFromCard(card: ProjectTaskCard): BusinessWorkerRow {
  const work = card.workSummary;
  const summary: BusinessWorkerRow['summary'] = work.kind === 'event'
    ? { kind: work.kind, source: '最近可见事件 · ' + work.event.label, text: work.event.text, at: work.event.createdAt }
    : work.kind === 'waiting'
      ? { kind: work.kind, source: '等待或阻塞原因', text: work.text, at: null }
      : { kind: work.kind, source: '无可用记录', text: '', at: null };
  return {
    id: card.id,
    title: card.title,
    displayTitle: card.displayTitle,
    role: 'worker',
    status: card.status,
    executionStatus: card.executionStatus,
    formalCompletion: card.lifecycle.kind === 'completed' ? card.lifecycle.outcome : 'open',
    summary,
    updatedAt: card.updatedAt,
    threadNode: card.threadNode,
    execution: card.execution,
    watchdog: card.watchdog,
    currentPlan: card.currentPlan,
    operational: card.operational,
  };
}

function makeBusiness(
  id: string,
  title: string,
  project: { id: string; name: string },
  workers: ProjectTaskCard[],
  lifecycle: BusinessTaskCard['lifecycle'] = { kind: 'active', summary: title, at: 100, authorTaskId: 'coord-' + project.id },
): BusinessTaskCard {
  const rows = workers.map(workerRowFromCard);
  return {
    id: businessTaskIdSchema.parse(id),
    projectId: project.id,
    title,
    version: 1,
    source: { kind: 'coordinator-goal', coordinatorTaskId: 'coord-' + project.id, version: 1, key: id, text: title, createdAt: 10 },
    lifecycle,
    owner: { taskId: 'coord-' + project.id, title: project.name + ' Coordinator' },
    project: { id: project.id, name: project.name, directory: '/' + project.id },
    workers: rows,
    counts: {
      taskStatus: {
        pending: rows.filter(v => v.status === 'pending').length,
        running: rows.filter(v => v.status === 'running').length,
        idle: rows.filter(v => v.status === 'idle').length,
        paused: rows.filter(v => v.status === 'paused').length,
        failed: rows.filter(v => v.status === 'failed').length,
      },
      executionStatus: {
        unbound: rows.filter(v => v.executionStatus === 'unbound').length,
        idle: rows.filter(v => v.executionStatus === 'idle').length,
        running: rows.filter(v => v.executionStatus === 'running').length,
        completed: rows.filter(v => v.executionStatus === 'completed').length,
        interrupted: rows.filter(v => v.executionStatus === 'interrupted').length,
        failed: rows.filter(v => v.executionStatus === 'failed').length,
        unknown: rows.filter(v => v.executionStatus === 'unknown').length,
      },
      formalCompletion: {
        open: rows.filter(v => v.formalCompletion === 'open').length,
        delivered: rows.filter(v => v.formalCompletion === 'delivered').length,
        terminated: rows.filter(v => v.formalCompletion === 'terminated').length,
      },
    },
    rollup: deriveBusinessRollup(lifecycle, rows.map(v => v.operational)),
    updatedAt: Math.max(100, ...rows.map(v => v.updatedAt)),
  };
}

async function browser(options?: {
  extraTasks?: ProjectTaskCard[];
  extraBusinessTasks?: BusinessTaskCard[];
}) {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let value = elements.get(id);
    if (!value) { value = new Element('div'); value.id = id; elements.set(id, value); }
    return value;
  };
  const initialSelect = element('project-filter');
  const initialWhitespace = new Element('#text');
  (initialWhitespace as unknown as { value?: string }).value = undefined;
  const initialOption = new Element('option');
  initialOption.value = '';
  initialOption.textContent = '全部项目';
  initialSelect.append(initialWhitespace, initialOption);

  const requests: string[] = [];
  const streams: string[] = [];
  let now = 1000;

  const orchid = { id: 'proj-orchid', name: 'Orchid' };
  const maple = { id: 'proj-maple', name: 'Maple' };
  const coordOrchid = makeTaskCard({ id: 'coord-proj-orchid', projectId: orchid.id, role: 'coordinator', title: 'Orchid Coordinator', status: 'running', updatedAt: 400 });
  const coordMaple = makeTaskCard({ id: 'coord-proj-maple', projectId: maple.id, role: 'coordinator', title: 'Maple Coordinator', status: 'idle', updatedAt: 300 });

  const wAttn = makeTaskCard({ id: 'w-attn', projectId: orchid.id, role: 'worker', title: 'Run schema migration', status: 'paused', executionStatus: 'interrupted', requests: [{ kind: 'approval', prompt: 'Approve DDL' }], updatedAt: 500 });
  const wRunSib = makeTaskCard({ id: 'w-run-sib', projectId: orchid.id, role: 'worker', title: 'Implement renderer', status: 'running', updatedAt: 450 });
  const wRelease = makeTaskCard({ id: 'w-release', projectId: maple.id, role: 'worker', title: 'Publish release', status: 'running', updatedAt: 350 });
  const wReview = makeTaskCard({ id: 'w-review', projectId: maple.id, role: 'worker', title: 'Review runtime', status: 'idle', updatedAt: 320 });
  const legacyFailed = makeTaskCard({ id: 'legacy-failed', projectId: orchid.id, role: 'worker', title: 'Legacy cleanup job', status: 'failed', executionStatus: 'failed', updatedAt: 480 });

  const tasks = [coordOrchid, coordMaple, wAttn, wRunSib, wRelease, wReview, legacyFailed, ...(options?.extraTasks ?? [])];
  const projects: ProjectDashboard[] = [
    { id: orchid.id, name: orchid.name, directory: '/orchid', coordinatorTaskId: coordOrchid.id, members: [], tasks: tasks.filter(t => t.projectId === orchid.id) },
    { id: maple.id, name: maple.name, directory: '/maple', coordinatorTaskId: coordMaple.id, members: [], tasks: tasks.filter(t => t.projectId === maple.id) },
  ];
  const businessTasks: BusinessTaskCard[] = [
    makeBusiness('urgent-biz', 'Migration goal', orchid, [wAttn, wRunSib]),
    makeBusiness('running-biz', 'Release goal', maple, [wRelease, wReview]),
    makeBusiness('empty-biz', 'Plan next goal', orchid, []),
    makeBusiness('done-biz', 'Archived delivery', maple, [], { kind: 'historical', outcome: 'delivered', summary: 'Shipped v1', at: 200, authorTaskId: coordMaple.id }),
    ...(options?.extraBusinessTasks ?? []),
  ];

  const context = createContext({
    document: {
      getElementById: element,
      createElement: (tag: string) => new Element(tag),
      createDocumentFragment: () => new Element('fragment'),
      querySelectorAll: () => new MockNodeList<Element>(),
      addEventListener() {},
      activeElement: null,
    },
    Date: class extends Date { static override now() { return now; } },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class {
      static readonly OPEN = 1;
      readyState = 0;
      constructor(url: string) { streams.push(url); }
      close() {}
      addEventListener() {}
    },
    fetch: async (url: string) => {
      requests.push(url);
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ tasks, projects, businessTasks, unassociatedWorkers: [legacyFailed], now, runtime: null, dataDir: '/test' }),
        };
      }
      const id = decodeURIComponent(url.replace('/api/tasks/', ''));
      const task = tasks.find(t => t.id === id) ?? null;
      return {
        ok: true,
        status: 200,
        json: async () => ({ task, threadId: task?.threadId ?? null, cursor: 'ep:1', history: { kind: 'available' }, timeline: [], inputs: [], outputs: [], diagnostics: [] }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));

  const laneById = (id: string) => element('primary-pane').descendants().find(el => el.id === id);
  const laneTargets = (id: string) => (laneById(id)?.descendants() ?? [])
    .filter(el => el.dataset.selectActor || el.dataset.selectBusiness)
    .map(el => el.dataset.selectActor ? 'actor:' + el.dataset.selectActor : 'biz:' + el.dataset.selectBusiness);

  return {
    element,
    requests,
    streams,
    tasks,
    businessTasks,
    laneById,
    laneTargets,
    async refresh(elapsed = 0) {
      now += elapsed;
      await runInContext('refresh()', context);
    },
    setSearch(query: string) {
      element('search').value = query;
      element('search').dispatch('input');
    },
    setProject(projectId: string) {
      element('project-filter').value = projectId;
      element('project-filter').dispatch('change');
    },
    clickStatusFilter(status: string) {
      const btn = element('kpi-filters').descendants().find(el => el.dataset.statusFilter === status);
      assert.ok(btn, 'missing KPI filter ' + status);
      btn.click();
    },
    toggleArchived() {
      element('toggle-archived').click();
    },
  };
}

test('Scheme B tiers urgent actors by severity, retains running siblings, and collapses archived tasks by default', async () => {
  const page = await browser();
  assert.deepEqual(page.laneTargets('lane-urgent'), ['actor:w-attn', 'actor:legacy-failed']);
  assert.deepEqual(page.laneTargets('lane-running'), ['actor:w-run-sib', 'biz:running-biz']);
  assert.deepEqual(page.laneTargets('lane-idle'), ['biz:empty-biz']);
  const archived = page.laneById('lane-archived');
  assert.ok(archived);
  assert.equal(archived.open, false);
  assert.deepEqual(page.laneTargets('lane-archived'), ['biz:done-biz']);

  page.toggleArchived();
  assert.equal(page.laneById('lane-archived')?.open, true);
});

test('KPI status filters, project filter, and text search narrow Scheme B lanes without leaking unrelated siblings', async () => {
  const page = await browser();

  page.clickStatusFilter('attention');
  assert.deepEqual(page.laneTargets('lane-urgent'), ['actor:w-attn']);
  assert.deepEqual(page.laneTargets('lane-running'), []);
  assert.deepEqual(page.laneTargets('lane-idle'), []);

  page.clickStatusFilter('failed');
  assert.deepEqual(page.laneTargets('lane-urgent'), ['actor:legacy-failed']);

  page.clickStatusFilter('completed');
  assert.equal(page.laneById('lane-archived')?.open, true);
  assert.deepEqual(page.laneTargets('lane-archived'), ['biz:done-biz']);
  assert.deepEqual(page.laneTargets('lane-urgent'), []);

  page.clickStatusFilter('all');
  page.setProject('proj-maple');
  assert.deepEqual(page.laneTargets('lane-urgent'), []);
  assert.deepEqual(page.laneTargets('lane-running'), ['biz:running-biz']);
  assert.deepEqual(page.laneTargets('lane-idle'), []);

  page.setProject('');
  page.setSearch('Review runtime');
  assert.deepEqual(page.laneTargets('lane-running'), ['biz:running-biz']);
  assert.deepEqual(page.laneTargets('lane-urgent'), []);
  assert.deepEqual(page.laneTargets('lane-idle'), []);

  page.setSearch('Plan next goal');
  assert.deepEqual(page.laneTargets('lane-idle'), ['biz:empty-biz']);
  page.clickStatusFilter('running');
  assert.deepEqual(page.laneTargets('lane-idle'), []);
  assert.deepEqual(page.laneTargets('lane-running'), []);
});

test('business task overview opens without fetching task detail until a Worker or live tab is opened, and coordinator pills inspect coordinators', async () => {
  const page = await browser();
  const bizRow = page.laneById('lane-running')!.descendants().find(el => el.dataset.selectBusiness === 'running-biz');
  assert.ok(bizRow);
  bizRow.click();

  assert.equal(page.element('inspector-drawer').hidden, false);
  assert.equal(page.element('business-overview').hidden, false);
  assert.equal(page.requests.filter(url => url.startsWith('/api/tasks/')).length, 0);
  assert.equal(page.streams.filter(url => url.includes('taskId=')).length, 0);

  const liveTab = page.element('drawer-tabs').descendants().find(el => el.dataset.drawerTab === 'live');
  assert.ok(liveTab);
  liveTab.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(page.requests.filter(url => url === '/api/tasks/w-release').length, 1);
  assert.equal(page.streams.filter(url => url.includes('taskId=')).length, 1);

  const coordPill = page.element('coordinator-strip-list').descendants().find(el => el.dataset.selectActor === 'coord-proj-orchid');
  assert.ok(coordPill);
  coordPill.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(page.requests.filter(url => url === '/api/tasks/coord-proj-orchid').length, 1);
  assert.equal(page.element('task-id').textContent, 'coord-proj-orchid');
});

test('idle polling preserves DOM node identity across drawer sub-regions and updates when snapshot data changes', async () => {
  const page = await browser();

  const projectOptionsBefore = Array.from(page.element('project-filter').childNodes);
  assert.deepEqual(projectOptionsBefore.map(opt => opt.value), ['', 'proj-orchid', 'proj-maple']);
  await page.refresh(1000);
  assert.deepEqual(Array.from(page.element('project-filter').childNodes), projectOptionsBefore);

  const bizRow = page.laneById('lane-running')!.descendants().find(el => el.dataset.selectBusiness === 'running-biz');
  assert.ok(bizRow);
  bizRow.click();

  const overviewNodesBefore = Array.from(page.element('business-overview').childNodes);
  const bizTabsBefore = Array.from(page.element('drawer-tabs').childNodes);
  const bizCrumbsBefore = Array.from(page.element('drawer-crumbs').childNodes);
  const bizBadgeBefore = Array.from(page.element('task-badge').childNodes);
  assert.ok(overviewNodesBefore.length > 0);
  assert.ok(bizTabsBefore.length > 0);

  await page.refresh(1000);
  await page.refresh(15000);

  assert.deepEqual(Array.from(page.element('business-overview').childNodes), overviewNodesBefore);
  assert.deepEqual(Array.from(page.element('drawer-tabs').childNodes), bizTabsBefore);
  assert.deepEqual(Array.from(page.element('drawer-crumbs').childNodes), bizCrumbsBefore);
  assert.deepEqual(Array.from(page.element('task-badge').childNodes), bizBadgeBefore);
  assert.match(page.element('updated-at').textContent, /秒前/);

  const workerCard = page.element('business-overview').descendants().find(el => el.dataset.selectActor === 'w-release');
  assert.ok(workerCard);
  workerCard.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  const metaTab = page.element('drawer-tabs').descendants().find(el => el.dataset.drawerTab === 'meta');
  assert.ok(metaTab);
  metaTab.click();
  assert.equal(page.element('meta-view').hidden, false);

  const metaNodesBefore = Array.from(page.element('meta-view').childNodes);
  const actorTabsBefore = Array.from(page.element('drawer-tabs').childNodes);
  const memberNodesBefore = Array.from(page.element('drawer-member-slot').childNodes);
  const filterNodesBefore = Array.from(page.element('stream-filters').childNodes);
  const actorCrumbsBefore = Array.from(page.element('drawer-crumbs').childNodes);
  assert.ok(metaNodesBefore.length > 0);
  assert.ok(memberNodesBefore.length > 0);

  await page.refresh(1000);
  await page.refresh(1000);

  assert.deepEqual(Array.from(page.element('meta-view').childNodes), metaNodesBefore);
  assert.deepEqual(Array.from(page.element('drawer-tabs').childNodes), actorTabsBefore);
  assert.deepEqual(Array.from(page.element('drawer-member-slot').childNodes), memberNodesBefore);
  assert.deepEqual(Array.from(page.element('stream-filters').childNodes), filterNodesBefore);
  assert.deepEqual(Array.from(page.element('drawer-crumbs').childNodes), actorCrumbsBefore);

  const wRelease = page.tasks.find(t => t.id === 'w-release');
  assert.ok(wRelease);
  wRelease.status = 'idle';
  wRelease.executionStatus = 'completed';
  wRelease.operational = deriveActorOperational({
    role: 'worker',
    status: 'idle',
    executionStatus: 'completed',
    formalCompletion: 'open',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: wRelease.chatId,
  });
  await page.refresh(1000);

  assert.notDeepEqual(Array.from(page.element('meta-view').childNodes), metaNodesBefore);
  assert.match(page.element('meta-view').innerText, /completed · 本轮结束/);
  assert.notDeepEqual(Array.from(page.element('drawer-member-slot').childNodes), memberNodesBefore);
});

test('idle business rows surface scheduled reminder and Chinese fallbacks while preserving raw lifecycle summary in overview', async () => {
  const orchid = { id: 'proj-orchid', name: 'Orchid' };
  const dueAt = new Date(2026, 5, 1, 14, 30, 0).getTime();

  const wReminder = makeTaskCard({
    id: 'w-reminder',
    projectId: orchid.id,
    role: 'worker',
    title: 'CI watch worker',
    status: 'idle',
    updatedAt: 260,
    nextReminder: { dueAt, text: '复查 PR 门禁结果' },
  });
  const wIdleSummary = makeTaskCard({
    id: 'w-idle-summary',
    projectId: orchid.id,
    role: 'worker',
    title: 'Release prep worker',
    status: 'idle',
    updatedAt: 250,
    workSummary: {
      kind: 'event',
      event: {
        key: 'ev-1',
        seq: 1,
        taskId: 'w-idle-summary',
        threadId: 'thr-w-idle-summary',
        turnId: null,
        itemId: null,
        kind: 'agent_message',
        type: 'NARRATIVE',
        label: 'Agent',
        text: '等待上游依赖发布后继续',
        createdAt: 250,
      },
    },
  });
  const wIdleBlank = makeTaskCard({
    id: 'w-idle-blank',
    projectId: orchid.id,
    role: 'worker',
    title: 'Standby worker',
    status: 'idle',
    updatedAt: 240,
  });

  const reminderBiz = makeBusiness(
    'reminder-biz',
    'Scheduled reminder task',
    orchid,
    [wReminder],
    { kind: 'active', summary: 'Registered by coordinator', at: 260, authorTaskId: 'coord-proj-orchid' },
  );
  const idleSummaryBiz = makeBusiness(
    'idle-summary-biz',
    'Idle summary task',
    orchid,
    [wIdleSummary],
    { kind: 'active', summary: 'Registered by coordinator', at: 250, authorTaskId: 'coord-proj-orchid' },
  );
  const idleBlankBiz = makeBusiness(
    'idle-blank-biz',
    'Idle standby task',
    orchid,
    [wIdleBlank],
    { kind: 'active', summary: 'Registered by coordinator', at: 240, authorTaskId: 'coord-proj-orchid' },
  );
  const rollupReminderOnlyBiz = makeBusiness(
    'rollup-reminder-biz',
    'Rollup reminder task',
    orchid,
    [],
    { kind: 'active', summary: 'Registered by coordinator', at: 230, authorTaskId: 'coord-proj-orchid' },
  );
  rollupReminderOnlyBiz.rollup = {
    status: 'idle',
    subLabel: '定时唤醒 09:45',
    rank: 2,
    counts: { attention: 0, failed: 0, running: 0, idle: 1, completed: 0 },
    note: '',
  };

  const page = await browser({
    extraTasks: [wReminder, wIdleSummary, wIdleBlank],
    extraBusinessTasks: [reminderBiz, idleSummaryBiz, idleBlankBiz, rollupReminderOnlyBiz],
  });

  const idleRowText = (bizId: string) => {
    const row = page.laneById('lane-idle')!.descendants().find(el => el.dataset.selectBusiness === bizId);
    assert.ok(row, 'missing idle row for ' + bizId);
    const sub = row.descendants().find(el => el.classList.contains('compact-row-sub'));
    assert.ok(sub, 'missing summary span for ' + bizId);
    return { row, summary: sub.textContent };
  };

  const reminderEntry = idleRowText('reminder-biz');
  assert.equal(reminderEntry.summary, '定时唤醒 14:30 · 复查 PR 门禁结果');
  assert.doesNotMatch(reminderEntry.summary, /Registered by coordinator/);

  assert.equal(idleRowText('idle-summary-biz').summary, '等待上游依赖发布后继续');

  const blankEntry = idleRowText('idle-blank-biz');
  assert.equal(blankEntry.summary, '运行等待');
  assert.doesNotMatch(blankEntry.summary, /Registered by coordinator/);

  assert.equal(idleRowText('rollup-reminder-biz').summary, '定时唤醒 09:45');

  reminderEntry.row.click();
  assert.match(page.element('business-overview').innerText, /Registered by coordinator/);
});

test('remote execution node badges render on list rows, worker cards, drawer header, and metadata while search matches node and backend@node', async () => {
  const orchid = { id: 'proj-orchid', name: 'Orchid' };
  const remoteWorker = makeTaskCard({
    id: 'w-mac-ydk',
    projectId: orchid.id,
    role: 'worker',
    title: 'Run macOS build on mac-ydk',
    status: 'running',
    executionStatus: 'running',
    updatedAt: 500,
    threadNode: 'mac-ydk',
    execution: { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high', allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
  });
  const localWorker = makeTaskCard({
    id: 'w-local-win',
    projectId: orchid.id,
    role: 'worker',
    title: 'Run local Windows check',
    status: 'running',
    executionStatus: 'running',
    updatedAt: 450,
    threadNode: 'local',
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high', allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
  });
  const remoteBiz = makeBusiness(
    'biz-remote-mac',
    'Mac remote verification',
    orchid,
    [remoteWorker],
    { kind: 'active', summary: 'Dispatch to mac-ydk', at: 500, authorTaskId: 'coord-proj-orchid' },
  );
  const localBiz = makeBusiness(
    'biz-local-win',
    'Local check',
    orchid,
    [localWorker],
    { kind: 'active', summary: 'Run locally', at: 450, authorTaskId: 'coord-proj-orchid' },
  );

  const page = await browser({
    extraTasks: [remoteWorker, localWorker],
    extraBusinessTasks: [remoteBiz, localBiz],
  });

  // Running lane shows distinct remote node badge on remote business row and keeps local row uncluttered.
  const remoteRow = page.laneById('lane-running')!.descendants().find(el => el.dataset.selectBusiness === 'biz-remote-mac');
  assert.ok(remoteRow, 'missing remote business row');
  const remoteRowBadges = remoteRow.descendants().filter(el => el.classList.contains('node-badge-remote'));
  assert.equal(remoteRowBadges.length, 1);
  assert.equal(remoteRowBadges[0]!.textContent, 'mac-ydk');
  assert.equal(remoteRowBadges[0]!.dataset.node, 'mac-ydk');

  const localRow = page.laneById('lane-running')!.descendants().find(el => el.dataset.selectBusiness === 'biz-local-win');
  assert.ok(localRow, 'missing local business row');
  assert.equal(localRow.descendants().filter(el => el.classList.contains('node-badge')).length, 0);

  // Business drawer displays remote node badge in header and worker article card with backend@node identity.
  remoteRow.click();
  const headerBadge = page.element('task-node-badge');
  assert.equal(headerBadge.hidden, false);
  assert.equal(headerBadge.textContent, 'mac-ydk');
  assert.ok(headerBadge.classList.contains('node-badge-remote'));

  const overviewBadges = page.element('business-overview').descendants().filter(el => el.classList.contains('node-badge-remote'));
  assert.equal(overviewBadges.length, 1);
  assert.equal(overviewBadges[0]!.textContent, 'mac-ydk');
  assert.match(page.element('business-overview').innerText, /agy@mac-ydk · gemini-4-neon \(high\)/);

  // Clicking into the worker actor updates drawer header badge, identity chip, and metadata node row.
  const openWorkerBtn = page.element('business-overview').descendants().find(el => el.dataset.selectActor === 'w-mac-ydk');
  assert.ok(openWorkerBtn, 'missing worker live log button');
  openWorkerBtn.click();
  assert.equal(page.element('task-node-badge').hidden, false);
  assert.equal(page.element('task-node-badge').textContent, 'mac-ydk');
  assert.equal(page.element('task-identity').textContent, 'agy@mac-ydk · gemini-4-neon (high)');

  // Search filter matches both bare node name and backend@node route key.
  page.element('search').value = 'mac-ydk';
  page.element('search').dispatch('input');
  const runningIdsByNode = page.laneById('lane-running')!.descendants().map(el => el.dataset.selectBusiness).filter(Boolean);
  assert.deepEqual(runningIdsByNode, ['biz-remote-mac']);

  page.element('search').value = 'agy@mac-ydk';
  page.element('search').dispatch('input');
  const runningIdsByRoute = page.laneById('lane-running')!.descendants().map(el => el.dataset.selectBusiness).filter(Boolean);
  assert.deepEqual(runningIdsByRoute, ['biz-remote-mac']);
});
