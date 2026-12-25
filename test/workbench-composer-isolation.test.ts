import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardScript } from '../src/dashboard/page.js';
import { MockNodeList } from './helpers/dom-node-list.js';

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
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} }); }
  dispatch(name: string, ev: unknown = {}) { for (const fn of this.listeners.get(name) ?? []) fn(ev); }
  contains(target: DomEl): boolean { return target === this || this._children.some(c => c.contains(target)); }
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r));
}

test('drawer quick-command composer isolates drafts, options, and sends cleanly per target across coordinator and direct worker without poll clobbering', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new DomEl('div'); el.id = id; elements.set(id, el); }
    return el;
  };
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  let activeEl: DomEl | null = null;
  let snapCount = 0;

  const biz1 = {
    id: 'biz-1', projectId: 'proj-1', title: 'Alpha 任务', goal: '', version: 1,
    source: { kind: 'manual', createdAt: 100 },
    declaredStatus: 'open', derivedSubStatus: 'in_progress', closureOutcome: null, statusNote: '', summary: 'Alpha',
    deliverables: [], issueIds: [], dependencies: [], statusUpdatedAt: 100, statusAuthorTaskId: 'coord-1',
    owner: { taskId: 'coord-1', title: 'Alpha 协调者' },
    project: { id: 'proj-1', name: 'Alpha', directory: '/a' },
    workers: [{ id: 'w-1', title: '执行者 W1', role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'active', updatedAt: 200 }],
    openDecisions: [],
    updatedAt: 200,
  };
  const biz2 = {
    id: 'biz-2', projectId: 'proj-2', title: 'Beta 任务', goal: '', version: 1,
    source: { kind: 'manual', createdAt: 100 },
    declaredStatus: 'open', derivedSubStatus: 'in_progress', closureOutcome: null, statusNote: '', summary: 'Beta',
    deliverables: [], issueIds: [], dependencies: [], statusUpdatedAt: 100, statusAuthorTaskId: 'coord-2',
    owner: { taskId: 'coord-2', title: 'Beta 协调者' },
    project: { id: 'proj-2', name: 'Beta', directory: '/b' },
    workers: [{ id: 'w-2', title: '执行者 W2', role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'active', updatedAt: 200 }],
    openDecisions: [],
    updatedAt: 200,
  };

  const doc = {
    documentElement: new DomEl('html'),
    getElementById: getEl,
    createElement: (tag: string) => new DomEl(tag),
    createDocumentFragment: () => new DomEl('fragment'),
    addEventListener() {},
    get activeElement() { return activeEl; },
  };

  const context = createContext({
    document: doc,
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        posts.push({ url, body });
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ accepted: true, status: 'delivered', mirrored: Boolean(body.mirrorToFeishu) }) };
      }
      if (url.startsWith('/api/snapshot')) {
        snapCount++;
        return {
          ok: true, status: 200, headers: new Map([['etag', `"v${snapCount}"`]]),
          json: async () => ({
            now: 10_000 + snapCount * 2000, interactive: true,
            runtime: { pid: 1, status: 'running', lastSeenAt: 9_500, intervalMs: 2000 },
            projects: [
              { id: 'proj-1', name: 'Alpha', directory: '/a', coordinatorTaskId: 'coord-1', members: [], tasks: [] },
              { id: 'proj-2', name: 'Beta', directory: '/b', coordinatorTaskId: 'coord-2', members: [], tasks: [] },
            ],
            tasks: [],
            businessTasks: [biz1, biz2],
            unassociatedWorkers: [],
            decisions: [],
          }),
        };
      }
      if (url.startsWith('/api/business-tasks/biz-1')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ businessTask: biz1, workers: biz1.workers, milestones: [], taskRecords: [], deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] }, cursor: 'ep:1', timeline: [] }) };
      }
      return { ok: true, status: 200, headers: new Map(), json: async () => ({ businessTask: biz2, workers: biz2.workers, milestones: [], taskRecords: [], deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] }, cursor: 'ep:2', timeline: [] }) };
    },
    URLSearchParams, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
  });

  runInContext(dashboardScript, context);
  await flush();

  const biz1Row = getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-1')!.descendants().find(el => el.classList.contains('m-row'))!;
  biz1Row.click();
  await flush();

  assert.ok(getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-input'), 'composer input is immediately ready without expand click');

  const coordChip = getEl('dr-body').descendants().find(el => el.dataset.targetKey === 'coord:proj-1:biz-1')!;
  assert.ok(coordChip, 'coordinator target chip is available in unified stream header');
  coordChip.click();

  // Type coordinator draft for biz-1
  const coordTa = getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-input')!;
  coordTa.value = '给 Alpha 协调者的草稿';
  coordTa.dispatch('input');

  const workerChip = getEl('dr-body').descendants().find(el => el.dataset.targetKey === 'worker:w-1')!;
  assert.ok(workerChip, 'current worker target chip is available');
  workerChip.click();
  const workerTa = getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-input')!;
  assert.equal(workerTa.value, '', 'worker target must not inherit coordinator draft');
  workerTa.value = '直连 W1 追问进度';
  workerTa.dispatch('input');

  // Polling while focused inside #dr-foot must NOT clobber active textarea input
  activeEl = workerTa;
  await runInContext('refreshSnapshot(false)', context);
  const workerTaAfterPoll = getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-input')!;
  assert.equal(workerTaAfterPoll.value, '直连 W1 追问进度');
  activeEl = null;

  // Send direct worker follow-up -> posts to /api/tasks/w-1/messages with mirrorToFeishu: false
  const sendBtn = getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-send')!;
  sendBtn.click();
  await flush();
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.url, '/api/tasks/w-1/messages');
  assert.equal(posts[0]!.body.text, '直连 W1 追问进度');
  assert.equal(posts[0]!.body.mirrorToFeishu, false);

  const coordChip2 = getEl('dr-body').descendants().find(el => el.dataset.targetKey === 'coord:proj-1:biz-1')!;
  coordChip2.click();
  const restoredCoordTa = getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-input')!;
  assert.equal(restoredCoordTa.value, '给 Alpha 协调者的草稿');

  // Switch drawer to biz-2 -> does NOT leak biz-1 coordinator draft
  const biz2Row = getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-2')!.descendants().find(el => el.classList.contains('m-row'))!;
  biz2Row.click();
  await flush();
  const biz2Ta = getEl('dr-foot').descendants().find(el => el.id === 'drawer-composer-input')!;
  assert.equal(biz2Ta.value, '');
});
