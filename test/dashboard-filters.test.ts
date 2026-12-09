import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { businessTaskIdSchema } from '../src/domain.js';
import type { BusinessTaskCard, BusinessWorkerRow, ProjectDashboard, ProjectTaskCard } from '../src/dashboard/reader.js';
import { deriveActorOperational, deriveBusinessRollup } from '../src/dashboard/view-model.js';
import { dashboardScript } from '../src/dashboard/page.js';

class Element {
  childNodes: Element[] = [];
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
  get textContent(): string {
    return this.childNodes.length ? this.childNodes.map(child => child.textContent).join('') : this._text;
  }
  set textContent(value: string) {
    this._text = String(value ?? '');
    this.childNodes = [];
  }
  get innerText(): string {
    return this.childNodes.length ? this.childNodes.map(child => child.innerText).join('\n') : this._text;
  }
  append(...children: Element[]) { this.childNodes.push(...children); }
  replaceChildren(...children: Element[]) { this._text = ''; this.childNodes = children; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  click() { for (const listener of this.listeners.get('click') ?? []) listener({}); }
  dispatch(name: string) { for (const listener of this.listeners.get(name) ?? []) listener({}); }
  descendants(): Element[] { return this.childNodes.flatMap(child => [child, ...child.descendants()]); }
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
}): ProjectTaskCard {
  const executionStatus = input.executionStatus ?? (input.status === 'running' ? 'running' : input.status === 'failed' ? 'failed' : 'idle');
  const formalCompletion = input.formalCompletion ?? 'open';
  const requests = input.requests ?? [];
  const reason = input.reason ?? null;
  const lifecycle: ProjectTaskCard['lifecycle'] = formalCompletion === 'open'
    ? { kind: 'open' }
    : { kind: 'completed', outcome: formalCompletion, summary: 'Done', deliveryReferences: [], at: 100, operationId: 'op', inboxSequence: 0, pendingInputIds: [] };
  const operational = deriveActorOperational({
    role: input.role,
    status: input.status,
    executionStatus,
    formalCompletion,
    reason,
    requests,
    recovery: { attempts: input.status === 'failed' ? 2 : 0, lastError: input.status === 'failed' ? 'Connection lost' : null },
    chatId: 'oc_' + input.id,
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
    workSummary: { kind: 'no-record' },
    threadId: 'thr-' + input.id,
    threadBackend: 'codex',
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
    execution: { backend: 'codex', model: 'gpt-5.4', reasoningEffort: 'high' },
    interruptCards: [],
    nextReminder: null,
    operational,
  };
}

function workerRowFromCard(card: ProjectTaskCard): BusinessWorkerRow {
  return {
    id: card.id,
    title: card.title,
    role: 'worker',
    status: card.status,
    executionStatus: card.executionStatus,
    formalCompletion: card.lifecycle.kind === 'completed' ? card.lifecycle.outcome : 'open',
    summary: { kind: 'no-record', source: '无可用记录', text: '', at: null },
    updatedAt: card.updatedAt,
    execution: card.execution,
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

async function browser() {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let value = elements.get(id);
    if (!value) { value = new Element('div'); value.id = id; elements.set(id, value); }
    return value;
  };
  const requests: string[] = [];
  const streams: string[] = [];

  const orchid = { id: 'proj-orchid', name: 'Orchid' };
  const maple = { id: 'proj-maple', name: 'Maple' };
  const coordOrchid = makeTaskCard({ id: 'coord-proj-orchid', projectId: orchid.id, role: 'coordinator', title: 'Orchid Coordinator', status: 'running', updatedAt: 400 });
  const coordMaple = makeTaskCard({ id: 'coord-proj-maple', projectId: maple.id, role: 'coordinator', title: 'Maple Coordinator', status: 'idle', updatedAt: 300 });

  const wAttn = makeTaskCard({ id: 'w-attn', projectId: orchid.id, role: 'worker', title: 'Run schema migration', status: 'paused', executionStatus: 'interrupted', requests: [{ kind: 'approval', prompt: 'Approve DDL' }], updatedAt: 500 });
  const wRunSib = makeTaskCard({ id: 'w-run-sib', projectId: orchid.id, role: 'worker', title: 'Implement renderer', status: 'running', updatedAt: 450 });
  const wRelease = makeTaskCard({ id: 'w-release', projectId: maple.id, role: 'worker', title: 'Publish release', status: 'running', updatedAt: 350 });
  const wReview = makeTaskCard({ id: 'w-review', projectId: maple.id, role: 'worker', title: 'Review runtime', status: 'idle', updatedAt: 320 });
  const legacyFailed = makeTaskCard({ id: 'legacy-failed', projectId: orchid.id, role: 'worker', title: 'Legacy cleanup job', status: 'failed', executionStatus: 'failed', updatedAt: 480 });

  const tasks = [coordOrchid, coordMaple, wAttn, wRunSib, wRelease, wReview, legacyFailed];
  const projects: ProjectDashboard[] = [
    { id: orchid.id, name: orchid.name, directory: '/orchid', coordinatorTaskId: coordOrchid.id, members: [], tasks: tasks.filter(t => t.projectId === orchid.id) },
    { id: maple.id, name: maple.name, directory: '/maple', coordinatorTaskId: coordMaple.id, members: [], tasks: tasks.filter(t => t.projectId === maple.id) },
  ];
  const businessTasks: BusinessTaskCard[] = [
    makeBusiness('urgent-biz', 'Migration goal', orchid, [wAttn, wRunSib]),
    makeBusiness('running-biz', 'Release goal', maple, [wRelease, wReview]),
    makeBusiness('empty-biz', 'Plan next goal', orchid, []),
    makeBusiness('done-biz', 'Archived delivery', maple, [], { kind: 'historical', outcome: 'delivered', summary: 'Shipped v1', at: 200, authorTaskId: coordMaple.id }),
  ];

  const context = createContext({
    document: {
      getElementById: element,
      createElement: (tag: string) => new Element(tag),
      createDocumentFragment: () => new Element('fragment'),
      querySelectorAll: () => [],
      addEventListener() {},
      activeElement: null,
    },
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
          json: async () => ({ tasks, projects, businessTasks, unassociatedWorkers: [legacyFailed], now: 1000, runtime: null, dataDir: '/test' }),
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
    laneById,
    laneTargets,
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
  assert.equal(page.streams.length, 0);

  const liveTab = page.element('drawer-tabs').descendants().find(el => el.dataset.drawerTab === 'live');
  assert.ok(liveTab);
  liveTab.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(page.requests.filter(url => url === '/api/tasks/w-release').length, 1);
  assert.equal(page.streams.length, 1);

  const coordPill = page.element('coordinator-strip-list').descendants().find(el => el.dataset.selectActor === 'coord-proj-orchid');
  assert.ok(coordPill);
  coordPill.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(page.requests.filter(url => url === '/api/tasks/coord-proj-orchid').length, 1);
  assert.equal(page.element('task-id').textContent, 'coord-proj-orchid');
});
