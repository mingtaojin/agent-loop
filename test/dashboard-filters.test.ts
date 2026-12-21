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
  disabled = false;
  checked = true;
  open = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  placeholder = '';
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
  focus() {}
  click() { for (const listener of this.listeners.get('click') ?? []) listener({}); }
  dispatch(name: string, event: unknown = {}) { for (const listener of this.listeners.get(name) ?? []) listener(event); }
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
  threadBackend?: string | null;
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
    threadBackend: input.threadBackend !== undefined ? input.threadBackend : 'codex',
    threadNode: input.threadNode !== undefined ? input.threadNode : 'local',
    turnId: null,
    chatId: 'oc_' + input.id,
    currentTurn: null,
    latestActivity: null,
    waitingReason: null,
    requests,
    pendingRequests: requests.map((r, i) => ({
      id: `req-${input.id}-${i}`,
      kind: r.kind as 'approval',
      prompt: r.prompt,
      threadId: 'thr-' + input.id,
      turnId: 'turn-1',
      connectionEpoch: 'ep-1',
      isBlocking: true,
    })),
    uncertainBarrierCount: 0,
    failedInputCount: 0,
    filteredOutboxCount: 0,
    recovery: { attempts: input.status === 'failed' ? 2 : 0, nextAttemptAt: null, lastError: input.status === 'failed' ? 'Connection lost' : null, interruptedTurnId: null, lastUserInputSeq: null },
    createdAt: 0,
    updatedAt: input.updatedAt ?? 100,
    completion: lifecycle,
    completionHistory: [],
    execution: input.execution !== undefined ? input.execution : { backend: 'codex', node: 'local', model: 'gpt-5.4', reasoningEffort: 'high' },
    interruptCards: [],
    openDecisions: [],
    nextReminder,
    watchdog: null,
    currentPlan: null,
    operational,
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
    openDecisions: [],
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
  const initialOption = new Element('option');
  initialOption.value = '';
  initialOption.textContent = '全部项目';
  initialSelect.append(initialOption);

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
      documentElement: new Element('html'),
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
          json: async () => ({ interactive: true, tasks, projects, businessTasks, unassociatedWorkers: [legacyFailed], now, runtime: null, dataDir: '/test' }),
        };
      }
      if (url.startsWith('/api/business-tasks/')) {
        const bid = decodeURIComponent(url.replace('/api/business-tasks/', ''));
        const biz = businessTasks.find(b => b.id === bid)!;
        const coord = tasks.find(t => t.id === biz.owner.taskId) ?? null;
        const workers = biz.workers.map(w => tasks.find(t => t.id === w.id)!).filter(Boolean);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            businessTask: biz,
            coordinator: coord,
            workers,
            cursor: 'ep:1',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [],
          }),
        };
      }
      const id = decodeURIComponent(url.replace('/api/tasks/', ''));
      const task = tasks.find(t => t.id === id) ?? null;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task,
          threadId: task?.threadId ?? null,
          cursor: 'ep:1',
          history: { kind: 'available' },
          timeline: [],
          inputs: [],
          outputs: [],
          messages: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
          diagnostics: [],
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const navGroup = (id: string) => element('sidebar-list').descendants().find(el => el.id === id);
  const groupBusinessIds = (id: string) => (navGroup(id)?.descendants() ?? [])
    .map(el => el.dataset.selectBusiness)
    .filter((bid): bid is string => Boolean(bid));
  const groupActorIds = (id: string) => (navGroup(id)?.descendants() ?? [])
    .map(el => el.dataset.selectActor)
    .filter((aid): aid is string => Boolean(aid));

  return {
    context,
    element,
    requests,
    streams,
    tasks,
    businessTasks,
    navGroup,
    groupBusinessIds,
    groupActorIds,
    async refresh(elapsed = 0) {
      now += elapsed;
      await runInContext('refresh()', context);
    },
    setProject(projectId: string) {
      element('project-filter').value = projectId;
      element('project-filter').dispatch('change');
    },
    openCmdk(query = '') {
      runInContext('openCmdk()', context);
      element('cmdk-input').value = query;
      element('cmdk-input').dispatch('input');
    },
  };
}

test('two-pane sidebar groups business tasks by urgency, collapses archived by default, and surfaces unassociated workers', async () => {
  const page = await browser();

  assert.deepEqual(page.groupBusinessIds('nav-group-urgent'), ['urgent-biz']);
  assert.deepEqual(page.groupBusinessIds('nav-group-running'), ['running-biz']);
  assert.deepEqual(page.groupBusinessIds('nav-group-idle'), ['empty-biz']);
  assert.deepEqual(page.groupBusinessIds('nav-group-archived'), []);
  assert.deepEqual(page.groupActorIds('nav-group-unassociated'), ['legacy-failed']);

  const toggleArch = page.navGroup('nav-group-archived')?.descendants().find(el => el.id === 'toggle-archived');
  assert.ok(toggleArch);
  toggleArch.click();
  assert.deepEqual(page.groupBusinessIds('nav-group-archived'), ['done-biz']);
});

test('multi-project selector filters sidebar coordinators, business tasks, and unassociated workers while keeping option nodes stable', async () => {
  const page = await browser();

  const projectOptionsBefore = Array.from(page.element('project-filter').childNodes);
  assert.deepEqual(projectOptionsBefore.map(opt => opt.value), ['', 'proj-orchid', 'proj-maple']);
  await page.refresh(1000);
  assert.deepEqual(Array.from(page.element('project-filter').childNodes), projectOptionsBefore);

  page.setProject('proj-maple');
  assert.deepEqual(page.groupBusinessIds('nav-group-urgent'), []);
  assert.deepEqual(page.groupBusinessIds('nav-group-running'), ['running-biz']);
  assert.deepEqual(page.groupBusinessIds('nav-group-idle'), []);
  assert.deepEqual(page.groupActorIds('nav-group-unassociated'), []);

  page.setProject('proj-orchid');
  assert.deepEqual(page.groupBusinessIds('nav-group-urgent'), ['urgent-biz']);
  assert.deepEqual(page.groupBusinessIds('nav-group-idle'), ['empty-biz']);
  assert.deepEqual(page.groupActorIds('nav-group-unassociated'), ['legacy-failed']);
});

test('idle polling preserves sidebar and transcript DOM node identity and updates cleanly on snapshot change', async () => {
  const page = await browser();

  const bizBtn = page.navGroup('nav-group-running')!.descendants().find(el => el.dataset.selectBusiness === 'running-biz');
  assert.ok(bizBtn);
  bizBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const sidebarBefore = Array.from(page.element('sidebar-list').childNodes);
  const outputBefore = Array.from(page.element('output').childNodes);
  assert.ok(sidebarBefore.length > 0);
  assert.ok(outputBefore.length > 0);

  await page.refresh(1000);
  await page.refresh(1000);
  assert.deepEqual(Array.from(page.element('sidebar-list').childNodes), sidebarBefore);
  assert.deepEqual(Array.from(page.element('output').childNodes), outputBefore);

  const wRelease = page.tasks.find(t => t.id === 'w-release')!;
  wRelease.status = 'failed';
  wRelease.executionStatus = 'failed';
  wRelease.operational = deriveActorOperational({
    role: 'worker',
    status: 'failed',
    executionStatus: 'failed',
    formalCompletion: 'open',
    reason: 'Build crashed',
    requests: [],
    recovery: { attempts: 1, lastError: 'Build crashed' },
    chatId: wRelease.chatId,
  });
  const runningBiz = page.businessTasks.find(b => b.id === 'running-biz')!;
  runningBiz.rollup = deriveBusinessRollup(runningBiz.lifecycle, [wRelease.operational]);
  await page.refresh(1000);
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.notDeepEqual(Array.from(page.element('sidebar-list').childNodes), sidebarBefore);
  assert.ok(page.groupBusinessIds('nav-group-urgent').includes('running-biz'));
});

test('command palette searches across titles, IDs, and remote backend@node execution identities and inspector displays backend@node', async () => {
  const orchid = { id: 'proj-orchid', name: 'Orchid' };
  const wRemote = makeTaskCard({
    id: 'w-remote-neo',
    projectId: 'proj-orchid',
    role: 'worker',
    title: 'Remote worker task',
    status: 'running',
    executionStatus: 'running',
    threadBackend: 'agy',
    threadNode: 'neo',
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
    updatedAt: 500,
  });
  const wLocal = makeTaskCard({
    id: 'w-local-agy',
    projectId: 'proj-orchid',
    role: 'worker',
    title: 'Local worker task',
    status: 'running',
    executionStatus: 'running',
    threadBackend: 'agy',
    threadNode: 'local',
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    updatedAt: 490,
  });
  const mixedBiz = makeBusiness(
    'mixed-node-biz',
    'Cross-node business task',
    orchid,
    [wRemote, wLocal],
    { kind: 'active', summary: 'Coordinating local and remote workers', at: 500, authorTaskId: 'coord-proj-orchid' },
  );

  const page = await browser({
    extraTasks: [wRemote, wLocal],
    extraBusinessTasks: [mixedBiz],
  });

  for (const query of ['neo', 'agy@neo']) {
    page.openCmdk(query);
    const items = page.element('cmdk-list').descendants().filter(el => el.classList.contains('cmdk-item'));
    assert.equal(items.length, 1, `query "${query}" should match only remote-node business task`);
    assert.match(items[0]!.textContent, /Cross-node business task/);
  }

  const matched = page.element('cmdk-list').descendants().find(el => el.classList.contains('cmdk-item'));
  assert.ok(matched);
  matched.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  runInContext('openInspector()', page.context);
  const inspectorText = page.element('ins-body').innerText;
  assert.match(inspectorText, /agy@neo · gemini-4-neon \(high\)/);
  assert.match(inspectorText, /agy · gemini-4-neon \(high\)/);
});
