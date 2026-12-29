import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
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
  checked = false;
  open = false;
  type = '';
  title = '';
  placeholder = '';
  scrollTop = 0;
  scrollHeight = 500;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  listeners = new Map<string, ((ev?: unknown) => void)[]>();
  classList = {
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name); else s.delete(name);
      this.className = [...s].join(' ');
    },
    add: (name: string) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      s.add(name);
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
  get childNodes(): MockNodeList<Element> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(child => child.textContent).join('') : this._text; }
  set textContent(value: string) { this._text = String(value ?? ''); this._children = []; }
  append(...children: Element[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: Element[]) { this._text = ''; this._children = this.flatten(children); }
  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} }); }
  setAttribute() {}
  removeAttribute() {}
  scrollTo(opts: { top: number }) { this.scrollTop = opts.top; }
  descendants(): Element[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  get innerText(): string { return this._children.length ? this._children.map(child => child.innerText).join('\n') : this._text; }
}

async function browser(options: { threadId: string | null; runtime?: { pid: number; lastSeenAt: number; intervalMs: number; status: 'running' | 'stopped' } }) {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) { result = new Element('div'); result.id = id; elements.set(id, result); }
    return result;
  };
  const requests: string[] = [];
  const streams: Stream[] = [];
  class Stream {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = Stream.CONNECTING;
    closed = false;
    onopen = () => {};
    onerror = () => {};
    listeners = new Map<string, (message: { data: string }) => void>();
    constructor(readonly url: string) { streams.push(this); }
    close() { this.closed = true; this.readyState = Stream.CLOSED; }
    open() { this.readyState = Stream.OPEN; this.onopen(); }
    disconnect() { this.readyState = Stream.CONNECTING; this.onerror(); }
    addEventListener(name: string, listener: (message: { data: string }) => void) { this.listeners.set(name, listener); }
    emit(name: string, value: unknown = {}) { this.listeners.get(name)?.({ data: JSON.stringify(value) }); }
  }
  let now = 10_000;
  let snapshotUnavailable = false;
  const task = { id: 'task', title: 'Task', threadId: options.threadId, status: 'running', executionStatus: 'running', role: 'worker', updatedAt: 1000, pendingRequests: [], uncertainBarrierCount: 0 };
  const context = createContext({
    document: {
      documentElement: new Element('html'),
      getElementById: element,
      createElement: (tag = '') => new Element(tag),
      createDocumentFragment: () => new Element('fragment'),
      querySelectorAll: () => new MockNodeList<Element>(),
      addEventListener() {},
      activeElement: null,
    },
    EventSource: Stream,
    Date: class extends Date { static override now() { return now; } },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {} },
    fetch: async (url: string) => {
      requests.push(url);
      if (url.startsWith('/api/snapshot') && snapshotUnavailable) throw new Error('Snapshot unavailable');
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => url.startsWith('/api/snapshot')
          ? { tasks: [task], projects: [], businessTasks: [], unassociatedWorkers: [task], now, runtime: options.runtime ?? null, dataDir: '/test', interactive: false }
          : {
              task,
              threadId: task.threadId,
              cursor: 'epoch:0',
              history: { kind: 'available' },
              timeline: [{ id: 'historical', type: 'NARRATIVE', label: 'Agent', text: 'Recovered answer', createdAt: 1000 }],
              inputs: [],
              outputs: [],
              messages: [{ id: 'in-1', seq: 1, direction: 'in', kind: 'user_input', channel: 'feishu', disposition: 'delivered', fromActorId: null, fromActorTitle: null, toActorId: 'task', toActorTitle: 'Task', status: 'delivered', error: null, createdAt: 900, text: 'Business input' }],
              milestones: [{ id: 'ms-1', kind: 'user_input', badge: '飞书输入', tone: 'calm', actorId: 'task', actorTitle: '负责人', text: 'Business input', createdAt: 900 }],
              taskRecords: [],
              deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
              diagnostics: [],
            },
      };
    },
  });
  runInContext(dashboardScript, context);
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  await settle();
  return {
    streams, requests, element, settle,
    async openL2() { runInContext('openActorDrawer("task", "overview")', context); await settle(); },
    async openL3() { runInContext('openActorDrawer("task", "diagnostics")', context); await settle(); },
    closeDrawer() { runInContext('closeDrawer()', context); },
    failSnapshot() { snapshotUnavailable = true; },
    recoverSnapshot() { snapshotUnavailable = false; },
    async refresh(elapsed = 0) { now += elapsed; await runInContext('refreshSnapshot(true)', context); },
  };
}

test('L1 overview and L2 drawer never open SSE; L3 connects on demand and closes cleanly on exit', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.refresh(1000);
  await page.refresh(1000);
  assert.equal(page.streams.length, 0);
  assert.equal(page.requests.filter(url => url.startsWith('/api/tasks/')).length, 0);

  await page.openL2();
  assert.equal(page.streams.length, 0, 'L2 overview must not open SSE');
  assert.equal(page.requests.filter(url => url.startsWith('/api/tasks/task')).length, 1);

  await page.openL3();
  assert.equal(page.streams.length, 1, 'L3 diagnostics connects SSE on demand');
  page.streams[0]!.open();
  assert.match(page.element('dr-body').innerText, /Recovered answer/);

  page.closeDrawer();
  assert.equal(page.streams[0]!.closed, true, 'closing drawer immediately closes SSE');
});

test('L3 stream reset closes stale stream, ignores late events from closed stream, and reloads cleanly', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.openL3();
  const first = page.streams[0]!;
  first.open();

  first.emit('reset');
  await page.settle();
  assert.equal(first.closed, true);
  assert.equal(page.streams.length, 2);

  first.emit('execution', { taskId: 'task', threadId: 'thread', key: 'late', turnId: 'turn', kind: 'agent_message', text: 'Closed stream ghost', createdAt: 9999 });
  assert.doesNotMatch(page.element('dr-body').innerText, /Closed stream ghost/);
  assert.match(page.element('dr-body').innerText, /Recovered answer/);
});

test('L3 live event upserts retain at most 500 entries and update same-key items in place', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.openL3();
  const stream = page.streams[0]!;
  stream.open();
  for (let i = 0; i < 510; i++) {
    stream.emit('execution', { taskId: 'task', threadId: 'thread', key: 'k-' + i, turnId: 'turn', kind: 'agent_message', text: 'Msg ' + i, createdAt: 2000 + i });
  }
  assert.match(page.element('dr-body').textContent, /实时事件流与工具明细 \(500\)/);
  stream.emit('execution', { taskId: 'task', threadId: 'thread', key: 'k-509', turnId: 'turn', kind: 'agent_message', text: 'Msg 509 updated', createdAt: 2509 });
  assert.match(page.element('dr-body').textContent, /实时事件流与工具明细 \(500\)/);
  assert.match(page.element('dr-body').innerText, /Msg 509 updated/);
});

test('snapshot failures show disconnect notice and stale heartbeat while recovery clears alerts without disrupting active views', async () => {
  const page = await browser({ threadId: 'thread', runtime: { pid: 10, status: 'running', lastSeenAt: 9_000, intervalMs: 2000 } });
  assert.match(page.element('runtime-status').textContent, /控制面正常 \(PID 10\)/);
  assert.equal(page.element('notice-bar').hidden, true);

  page.failSnapshot();
  await page.refresh(50_000);
  assert.equal(page.element('notice-bar').hidden, false);
  assert.match(page.element('connection-text').textContent, /断连/);
  assert.match(page.element('runtime-status').textContent, /滞后/);

  page.recoverSnapshot();
  await page.refresh(1000);
  assert.equal(page.element('notice-bar').hidden, true);
  assert.match(page.element('connection-text').textContent, /在线/);
});

test('304 snapshot polls refresh runtime.lastSeenAt from x-dashboard-runtime-last-seen so topbar stays healthy past 45s', async () => {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) { result = new Element('div'); result.id = id; elements.set(id, result); }
    return result;
  };
  let now = 10_000;
  let serverLastSeen = 9_500;
  let freezeHeartbeat = false;
  const context = createContext({
    document: {
      documentElement: new Element('html'),
      getElementById: element,
      createElement: (tag = '') => new Element(tag),
      createDocumentFragment: () => new Element('fragment'),
      querySelectorAll: () => new MockNodeList<Element>(),
      addEventListener() {},
      activeElement: null,
    },
    Date: class extends Date { static override now() { return now; } },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {} },
    fetch: async (url: string, init?: { headers?: Record<string, string> }) => {
      assert.ok(url.startsWith('/api/snapshot'));
      if (!freezeHeartbeat) serverLastSeen = now - 500;
      const inm = init?.headers?.['if-none-match'];
      if (inm === '"snap:workbench:v1"') {
        return {
          ok: true,
          status: 304,
          headers: new Map([
            ['etag', '"snap:workbench:v1"'],
            ['x-dashboard-now', String(now)],
            ['x-dashboard-runtime-last-seen', String(serverLastSeen)],
          ]),
          json: async () => { throw new Error('304 has no body'); },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([
          ['etag', '"snap:workbench:v1"'],
          ['x-dashboard-now', String(now)],
          ['x-dashboard-runtime-last-seen', String(serverLastSeen)],
        ]),
        json: async () => ({
          tasks: [],
          projects: [],
          businessTasks: [],
          unassociatedWorkers: [],
          decisions: [],
          supervisory: { counts: { needs_decision: 0, blocked: 0, in_progress: 0, queued_waiting: 0, archived: 0 }, items: [], coordinators: [], workerSlots: [], recentReceipts: [] },
          now,
          runtime: { pid: 77, status: 'running', lastSeenAt: serverLastSeen, intervalMs: 2_000 },
          dataDir: '/test',
          interactive: false,
        }),
      };
    },
  });
  runInContext(dashboardScript, context);
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  await settle();
  assert.match(element('runtime-status').textContent, /控制面正常 \(PID 77\)/);

  // Advance 60 seconds across 304 polls: topbar must remain healthy because x-dashboard-runtime-last-seen updates runtime.lastSeenAt.
  for (let i = 0; i < 30; i++) {
    now += 2_000;
    await runInContext('refreshSnapshot(false)', context);
  }
  assert.match(element('runtime-status').textContent, /控制面正常 \(PID 77\)/);
  assert.equal(element('connection-dot').classList.contains('ok'), true);

  // If the server stops advancing x-dashboard-runtime-last-seen for >45s, topbar correctly flags stale heartbeat.
  freezeHeartbeat = true;
  now += 50_000;
  await runInContext('refreshSnapshot(false)', context);
  assert.match(element('runtime-status').textContent, /心跳陈旧/);
  assert.equal(element('connection-dot').classList.contains('warn'), true);
});

test('opening an archived business task or archived worker from slimmed workbench snapshot shows item title immediately and loads full detail', async () => {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    let result = elements.get(id);
    if (!result) { result = new Element('div'); result.id = id; elements.set(id, result); }
    return result;
  };
  const gates: { releaseBizDetail: (() => void) | null; releaseWorkerDetail: (() => void) | null } = {
    releaseBizDetail: null,
    releaseWorkerDetail: null,
  };
  const archivedBizItem = {
    id: 'biz:biz-arch-1',
    kind: 'business_task',
    projectId: 'p1',
    projectName: 'Core',
    businessTaskId: 'biz-arch-1',
    actorId: 'w-arch-biz',
    coordinatorTaskId: 'coord-1',
    title: '历史结单业务任务',
    sourceLabel: '手动建档',
    sourceUrl: null,
    version: 3,
    supervisory: { status: 'archived', subStatus: 'delivered', subLabel: '已交付', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 1000, detail: '已交付并归档' },
    decisionSummary: { text: '已交付并归档', sourceKind: 'archive', sourceLabel: '归档结论', updatedAt: 1000 },
    node: 'local',
    backend: 'codex',
    model: 'gpt-5',
    planProgress: null,
    workersCount: 1,
    activeWorkerCount: 0,
    idleActiveWorkerCount: 0,
    declaredStatus: 'closed',
    derivedSubStatus: null,
    waitingCategory: null,
    waitingSummary: null,
    waitingReason: null,
    unsatisfiedDependencyCount: 0,
    activeDependencyTitles: [],
    openDecisionCount: 0,
    updatedAt: 1000,
    inlineAction: null,
  };
  const archivedWorkerItem = {
    id: 'worker:w-arch-solo',
    kind: 'standalone_worker',
    projectId: 'p1',
    projectName: 'Core',
    businessTaskId: null,
    actorId: 'w-arch-solo',
    coordinatorTaskId: 'coord-1',
    title: '历史独立归档执行者',
    sourceLabel: '派单',
    sourceUrl: null,
    version: null,
    supervisory: { status: 'archived', subStatus: 'delivered', subLabel: '已交付', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 900, detail: '独立任务已完工' },
    decisionSummary: { text: '独立任务已完工', sourceKind: 'archive', sourceLabel: '归档结论', updatedAt: 900 },
    node: 'local',
    backend: 'codex',
    model: 'gpt-5',
    planProgress: null,
    workersCount: 1,
    activeWorkerCount: 0,
    idleActiveWorkerCount: 0,
    declaredStatus: null,
    derivedSubStatus: null,
    waitingCategory: null,
    waitingSummary: null,
    waitingReason: null,
    unsatisfiedDependencyCount: 0,
    activeDependencyTitles: [],
    openDecisionCount: 0,
    updatedAt: 900,
    inlineAction: null,
  };

  const context = createContext({
    document: {
      documentElement: new Element('html'),
      getElementById: element,
      createElement: (tag = '') => new Element(tag),
      createDocumentFragment: () => new Element('fragment'),
      querySelectorAll: () => new MockNodeList<Element>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    fetch: async (url: string) => {
      if (url.startsWith('/api/snapshot')) {
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            now: 10_000,
            runtime: { pid: 10, status: 'running', lastSeenAt: 9_500, intervalMs: 2000 },
            dataDir: '/test',
            interactive: false,
            projects: [{ id: 'p1', name: 'Core', directory: '/core', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
            tasks: [],
            businessTasks: [],
            unassociatedWorkers: [],
            decisions: [],
            supervisory: {
              counts: { needs_decision: 0, blocked: 0, in_progress: 0, queued_waiting: 0, archived: 2 },
              items: [archivedBizItem, archivedWorkerItem],
              coordinators: [],
              workerSlots: [],
              recentReceipts: [],
            },
          }),
        };
      }
      if (url.startsWith('/api/business-tasks/biz-arch-1')) {
        await new Promise<void>(resolve => { gates.releaseBizDetail = resolve; });
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            businessTask: {
              id: 'biz-arch-1',
              projectId: 'p1',
              title: '历史结单业务任务',
              declaredStatus: 'closed',
              closureOutcome: 'delivered',
              summary: '完整归档交付结论',
              deliverables: [],
              dependencies: [],
              dependents: [],
              version: 3,
              project: { id: 'p1', name: 'Core', directory: '/core' },
              supervisory: archivedBizItem.supervisory,
              decisionSummary: { text: '完整归档交付结论', sourceKind: 'archive', sourceLabel: '归档结论', updatedAt: 1000 },
              updatedAt: 1000,
            },
            workers: [],
            decisions: [],
            milestones: [],
            directChats: {},
            cursor: '0:0',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [],
          }),
        };
      }
      if (url.startsWith('/api/tasks/w-arch-solo')) {
        await new Promise<void>(resolve => { gates.releaseWorkerDetail = resolve; });
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({
            task: {
              id: 'w-arch-solo',
              projectId: 'p1',
              role: 'worker',
              title: '历史独立归档执行者',
              displayTitle: '历史独立归档执行者',
              status: 'idle',
              executionStatus: 'completed',
              lifecycle: { kind: 'completed', outcome: 'delivered', summary: '独立任务交付完成', deliveryReferences: [], at: 900, pendingInputIds: [] },
              completion: { kind: 'completed', outcome: 'delivered', summary: '独立任务交付完成', deliveryReferences: [], at: 900, pendingInputIds: [] },
              supervisory: archivedWorkerItem.supervisory,
              decisionSummary: { text: '独立任务交付完成', sourceKind: 'archive', sourceLabel: '归档结论', updatedAt: 900 },
              updatedAt: 900,
            },
            threadId: null,
            cursor: '0:0',
            history: { kind: 'available' },
            timeline: [],
            inputs: [],
            outputs: [],
            messages: [],
            directChat: [],
            decisions: [],
            milestones: [],
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            diagnostics: [],
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  runInContext(dashboardScript, context);
  const settle = async () => { for (let i = 0; i < 4; i++) await new Promise<void>(resolve => setImmediate(resolve)); };
  await settle();

  // Open archived business task drawer: while loading, header title must immediately use supervisory item title (not raw ID).
  runInContext('openItemDrawer(snapshotIndex.itemById.get("biz:biz-arch-1"), "overview")', context);
  await settle();
  assert.match(element('dr-head').textContent, /历史结单业务任务/);
  assert.doesNotMatch(element('dr-head').textContent, /biz-arch-1/);
  assert.ok(gates.releaseBizDetail);
  gates.releaseBizDetail();
  await settle();
  assert.match(element('dr-body').textContent, /完整归档交付结论/);

  // Open archived standalone worker drawer: while loading, header title must immediately use supervisory item title (not raw ID).
  runInContext('openItemDrawer(snapshotIndex.itemById.get("worker:w-arch-solo"), "overview")', context);
  await settle();
  assert.match(element('dr-head').textContent, /历史独立归档执行者/);
  assert.doesNotMatch(element('dr-head').textContent, /w-arch-solo/);
  assert.ok(gates.releaseWorkerDetail);
  gates.releaseWorkerDetail();
  await settle();
  assert.match(element('dr-body').textContent, /独立任务交付完成/);
});
