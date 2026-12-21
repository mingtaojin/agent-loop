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
