import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardScript } from '../src/dashboard/page.js';
import { deriveActorOperational, deriveBusinessRollup } from '../src/dashboard/view-model.js';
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
  href = '';
  target = '';
  rel = '';
  placeholder = '';
  scrollTop = 0;
  clientHeight = 200;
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

  get scrollHeight(): number {
    if (this.id === 'composer-input') {
      if (!this.value) return 24;
      const lines = this.value.split('\n').length;
      return Math.max(24, lines * 24);
    }
    return 500;
  }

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
  get innerText(): string { return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text; }
  append(...children: DomEl[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: DomEl[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(name: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  focus() {}
  scrollTo(opts: { top: number }) { this.scrollTop = opts.top; }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({}); }
  dispatch(name: string, event: unknown = {}) { for (const fn of this.listeners.get(name) ?? []) fn(event); }
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(selector: string): DomEl[] {
    const classes = selector.split('.').filter(Boolean);
    return this.descendants().filter(el => classes.every(cls => el.classList.contains(cls)));
  }
}

class FakeEventSource {
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 0;
  closed = false;
  onopen = () => {};
  onerror = () => {};
  listeners = new Map<string, (msg: { data: string }) => void>();
  constructor(readonly url: string, registry: FakeEventSource[]) { registry.push(this); }
  close() { this.closed = true; this.readyState = FakeEventSource.CLOSED; }
  open() { this.readyState = FakeEventSource.OPEN; this.onopen(); }
  addEventListener(name: string, fn: (msg: { data: string }) => void) { this.listeners.set(name, fn); }
  emit(name: string, payload: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(payload) }); }
}

interface DeferredResponse {
  ok: boolean;
  status: number;
  data: Record<string, unknown>;
}

interface PendingPost {
  url: string;
  body: Record<string, unknown>;
  resolve: (resp: DeferredResponse) => void;
  reject: (err: Error) => void;
}

async function flushMicrotasks(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function makeActor(input: {
  id: string;
  projectId: string;
  role: 'coordinator' | 'worker';
  title: string;
  chatId?: string | null;
  status?: 'pending' | 'running' | 'idle' | 'paused' | 'failed';
  executionStatus?: 'unknown' | 'completed' | 'running' | 'idle' | 'failed' | 'unbound' | 'interrupted';
  formalCompletion?: 'open' | 'delivered' | 'terminated';
  uncertainBarrierCount?: number;
  updatedAt?: number;
}) {
  const status = input.status ?? 'running';
  const executionStatus = input.executionStatus ?? 'running';
  const formalCompletion = input.formalCompletion ?? 'open';
  const uncertainBarrierCount = input.uncertainBarrierCount ?? 0;
  const chatId = input.chatId !== undefined
    ? input.chatId
    : (input.role === 'coordinator' ? ('oc_' + input.projectId) : null);
  return {
    id: input.id,
    projectId: input.projectId,
    role: input.role,
    title: input.title,
    status,
    executionStatus,
    lifecycle: formalCompletion === 'delivered'
      ? { kind: 'completed', outcome: 'delivered', summary: 'done', deliveryReferences: [], at: 900, operationId: 'op-' + input.id, inboxSequence: 1, pendingInputIds: [] }
      : { kind: 'open' },
    formalCompletion,
    threadId: 'thr-' + input.id,
    turnId: 'turn-' + input.id,
    chatId,
    updatedAt: input.updatedAt ?? 1000,
    pendingRequests: [],
    openDecisions: [],
    uncertainBarrierCount,
    filteredOutboxCount: 0,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: input.role,
      status,
      executionStatus,
      formalCompletion,
      reason: null,
      requests: [],
      recovery: { attempts: 0, lastError: null },
      chatId,
      uncertainBarrierCount,
    }),
  };
}

async function createMultiTargetHarness(options?: {
  deferMessagePosts?: boolean;
  messageResponder?: (url: string, body: Record<string, unknown>) => Promise<DeferredResponse> | DeferredResponse;
  snapshotMode?: 'normal' | 'not-modified-after-first';
  decisions?: Record<string, unknown>[];
  biz1WorkerChatId?: string | null;
}) {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : (id === 'composer-input' ? 'textarea' : 'div'));
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      if (id === 'composer-feedback') el.hidden = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const streams: FakeEventSource[] = [];
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const pendingPosts: PendingPost[] = [];

  const decisions = options?.decisions ?? [];
  const coord1 = makeActor({ id: 'coord-1', projectId: 'proj-1', role: 'coordinator', title: 'Alpha 协调者' });
  const coord2 = makeActor({ id: 'coord-2', projectId: 'proj-2', role: 'coordinator', title: 'Beta 协调者' });
  coord2.openDecisions = decisions.filter(d => d.projectId === 'proj-2') as never[];
  const workerA = makeActor({ id: 'worker-a', projectId: 'proj-1', role: 'worker', title: '独立 Worker A', status: 'paused', executionStatus: 'interrupted', updatedAt: 1100 });
  const workerB = makeActor({ id: 'worker-b', projectId: 'proj-1', role: 'worker', title: '独立 Worker B', status: 'failed', executionStatus: 'failed', uncertainBarrierCount: 1, updatedAt: 1200 });
  const biz1Worker = makeActor({ id: 'worker-biz-1', projectId: 'proj-1', role: 'worker', title: '任务1执行者', chatId: options?.biz1WorkerChatId ?? null, status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered', updatedAt: 1300 });
  const biz2Worker = makeActor({ id: 'worker-biz-2', projectId: 'proj-2', role: 'worker', title: '任务2执行者', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered', updatedAt: 1400 });

  const biz1Lifecycle = { kind: 'active' as const, summary: 'Alpha feature', at: 900, authorTaskId: 'coord-1' };
  const biz2Lifecycle = { kind: 'active' as const, summary: 'Beta feature', at: 910, authorTaskId: 'coord-2' };

  const buildBiz = (id: 'biz-1' | 'biz-2') => {
    if (id === 'biz-1') {
      return {
        id: 'biz-1',
        projectId: 'proj-1',
        title: 'Alpha 结单任务',
        version: 2,
        source: { kind: 'issue', repository: 'org/alpha', number: 101, title: 'Alpha 101', url: 'https://github.com/org/alpha/issues/101' },
        lifecycle: biz1Lifecycle,
        owner: { taskId: 'coord-1', title: 'Alpha 协调者' },
        project: { id: 'proj-1', name: 'Alpha', directory: '/alpha' },
        workers: [biz1Worker],
        openDecisions: [],
        rollup: deriveBusinessRollup(biz1Lifecycle as never, [biz1Worker.operational], 0),
        updatedAt: 1300,
      };
    }
    return {
      id: 'biz-2',
      projectId: 'proj-2',
      title: 'Beta 结单任务',
      version: 3,
      source: { kind: 'issue', repository: 'org/beta', number: 202, title: 'Beta 202', url: 'https://github.com/org/beta/issues/202' },
      lifecycle: biz2Lifecycle,
      owner: { taskId: 'coord-2', title: 'Beta 协调者' },
      project: { id: 'proj-2', name: 'Beta', directory: '/beta' },
      workers: [biz2Worker],
      openDecisions: [],
      rollup: deriveBusinessRollup(biz2Lifecycle as never, [biz2Worker.operational], 0),
      updatedAt: 1400,
    };
  };

  let snapshotSeq = 0;
  let snapshotEtagVersion = 1;
  const allActors = [coord1, coord2, workerA, workerB, biz1Worker, biz2Worker];

  const context = createContext({
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
    document: {
      documentElement: docRoot,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      querySelectorAll: () => new MockNodeList<DomEl>(),
      addEventListener: () => {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource {
      constructor(url: string) { super(url, streams); }
    },
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        posts.push({ url, body });
        if (url.endsWith('/messages')) {
          if (options?.deferMessagePosts) {
            const resp = await new Promise<DeferredResponse>((resolve, reject) => {
              pendingPosts.push({ url, body, resolve, reject });
            });
            return { ok: resp.ok, status: resp.status, json: async () => resp.data };
          }
          if (options?.messageResponder) {
            const resp = await options.messageResponder(url, body);
            return { ok: resp.ok, status: resp.status, json: async () => resp.data };
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              accepted: true,
              duplicate: false,
              interrupted: Boolean(body.interruptCurrentTurn),
              mirrored: Boolean(body.mirrorToFeishu),
            }),
          };
        }
        if (url.endsWith('/control')) {
          const targetId = decodeURIComponent(url.split('/api/tasks/')[1]!.replace(/\/control$/, ''));
          const actor = allActors.find(a => a.id === targetId);
          if (actor) {
            actor.status = 'running';
            actor.uncertainBarrierCount = 0;
            actor.updatedAt += 10;
          }
          return { ok: true, status: 200, json: async () => ({ ok: true, taskId: targetId, action: body.action }) };
        }
        if (url.endsWith('/lifecycle')) {
          return { ok: true, status: 200, json: async () => ({ ok: true, mirrored: Boolean(body.mirrorToFeishu) }) };
        }
        if (url.endsWith('/respond')) {
          return { ok: true, status: 200, json: async () => ({ accepted: true, duplicate: false }) };
        }
      }

      if (url === '/api/snapshot') {
        snapshotSeq += 1;
        const ifNoneMatch = init?.headers?.['If-None-Match'];
        const currentEtag = '"snap-v' + snapshotEtagVersion + '"';
        if (options?.snapshotMode === 'not-modified-after-first' && snapshotSeq > 1 && ifNoneMatch === currentEtag) {
          return {
            ok: false,
            status: 304,
            headers: { get: (k: string) => (k.toLowerCase() === 'x-dashboard-now' ? String(2000 + snapshotSeq) : null) },
            json: async () => ({}),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (k: string) => (k.toLowerCase() === 'etag' ? currentEtag : null) },
          json: async () => ({
            now: 2000 + snapshotSeq,
            interactive: true,
            dataDir: '/tmp/test-data',
            runtime: { pid: 1001, status: 'running', lastSeenAt: 2000 },
            projects: [
              { id: 'proj-1', name: 'Alpha', directory: '/alpha', coordinatorTaskId: 'coord-1' },
              { id: 'proj-2', name: 'Beta', directory: '/beta', coordinatorTaskId: 'coord-2' },
            ],
            businessTasks: [buildBiz('biz-1'), buildBiz('biz-2')],
            unassociatedWorkers: [workerA, workerB],
            tasks: allActors,
            decisions,
            diagnostics: [],
          }),
        };
      }

      if (url.startsWith('/api/tasks/')) {
        const cleanUrl = url.split('?')[0]!;
        const id = decodeURIComponent(cleanUrl.slice('/api/tasks/'.length));
        const task = allActors.find(a => a.id === id) ?? coord1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            task,
            threadId: task.threadId,
            messages: [],
            inputs: [],
            events: [],
            decisions: decisions.filter(d => d.projectId === task.projectId),
            cursor: '1',
            history: { kind: 'ready' },
            pagination: { hasMore: false, nextCursor: null },
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            diagnostics: [],
          }),
        };
      }

      if (url.startsWith('/api/business-tasks/')) {
        const cleanUrl = url.split('?')[0]!;
        const id = decodeURIComponent(cleanUrl.slice('/api/business-tasks/'.length)) as 'biz-1' | 'biz-2';
        const biz = buildBiz(id);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            businessTask: biz,
            coordinator: id === 'biz-1' ? coord1 : coord2,
            workers: biz.workers,
            timeline: [],
            decisions: [],
            cursor: '1',
            pagination: { hasMore: false, nextCursor: null },
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
          }),
        };
      }

      return { ok: false, status: 404, json: async () => ({}) };
    },
    setTimeout,
    clearTimeout,
    Date,
    Math,
    JSON,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    console,
  });

  runInContext(dashboardScript, context);
  await flushMicrotasks();

  const typeComposer = (value: string) => {
    const input = getEl('composer-input');
    input.value = value;
    input.dispatch('input');
  };

  return {
    context,
    getEl,
    streams,
    posts,
    pendingPosts,
    typeComposer,
    bumpSnapshotVersion: () => { snapshotEtagVersion += 1; },
    bumpActorUpdatedAt: (id: string) => {
      const actor = allActors.find(a => a.id === id);
      if (actor) actor.updatedAt += 100;
      snapshotEtagVersion += 1;
    },
    getSnapshotSeq: () => snapshotSeq,
  };
}

test('composer isolates drafts across coordinators, workers, and business tasks and restores each target draft', async () => {
  const wb = await createMultiTargetHarness();

  // Default initial view is coord-1 (proj-1)
  wb.typeComposer('给 Alpha 协调者的未发送草稿');
  assert.equal(wb.getEl('composer-input').value, '给 Alpha 协调者的未发送草稿');

  // Switch to another project coordinator (proj-2)
  await runInContext('selectCoordinator("proj-2")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  wb.typeComposer('给 Beta 协调者的草稿');

  // Switch to independent worker A (same project proj-1 as coord-1!)
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  wb.typeComposer('Worker A 调试笔记\n第二行\n第三行');

  // Switch to independent worker B (also proj-1!)
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  wb.typeComposer('Worker B 专属草稿');

  // Switch to business task 1 and business task 2
  await runInContext('selectBusinessTask("biz-1")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  wb.typeComposer('Biz-1 验收补充');

  await runInContext('selectBusinessTask("biz-2")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');

  // Switch back to every target and verify exact draft restoration
  await runInContext('selectCoordinator("proj-1")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '给 Alpha 协调者的未发送草稿');

  await runInContext('selectCoordinator("proj-2")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '给 Beta 协调者的草稿');

  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, 'Worker A 调试笔记\n第二行\n第三行');

  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, 'Worker B 专属草稿');

  await runInContext('selectBusinessTask("biz-1")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, 'Biz-1 验收补充');

  await runInContext('selectBusinessTask("biz-2")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
});

test('switching targets syncs textarea height, send button enabled state, composer options, and error feedback', async () => {
  let shouldFail = true;
  const wb = await createMultiTargetHarness({
    messageResponder: () => {
      if (shouldFail) {
        return { ok: false, status: 503, data: { error: '协调者通道暂时繁忙' } };
      }
      return { ok: true, status: 200, data: { accepted: true, duplicate: false, interrupted: false, mirrored: true } };
    },
  });

  // Initial empty target has disabled send button and auto height
  assert.equal(wb.getEl('composer-send').disabled, true);
  assert.equal(wb.getEl('composer-feedback').hidden, true);

  // Whitespace-only input keeps send button disabled
  wb.typeComposer('   \n  ');
  assert.equal(wb.getEl('composer-send').disabled, true);

  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('第一行\n第二行\n第三行\n第四行');
  assert.equal(wb.getEl('composer-input').style.height, '96px');
  assert.equal(wb.getEl('composer-send').disabled, false);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);

  wb.getEl('interrupt-toggle').click();
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'true');

  wb.getEl('composer-send').click();
  await flushMicrotasks();
  assert.equal(wb.posts.at(-1)?.url, '/api/tasks/worker-a/messages');
  assert.equal(wb.posts.at(-1)?.body.mirrorToFeishu, false);
  assert.equal('businessTaskId' in (wb.posts.at(-1)?.body ?? {}), false);
  assert.equal(wb.getEl('composer-input').value, '第一行\n第二行\n第三行\n第四行');
  assert.equal(wb.getEl('composer-feedback').hidden, false);
  assert.match(wb.getEl('composer-feedback').textContent, /协调者通道暂时繁忙/);

  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-input').style.height, 'auto');
  assert.equal(wb.getEl('composer-send').disabled, true);
  assert.equal(wb.getEl('composer-feedback').hidden, true);
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'false');
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);

  await runInContext('selectCoordinator("proj-1")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);
  wb.getEl('mirror-chk').checked = false;
  wb.getEl('mirror-chk').dispatch('change');

  await runInContext('selectCoordinator("proj-2")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);

  await runInContext('selectCoordinator("proj-1")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').checked, false);

  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '第一行\n第二行\n第三行\n第四行');
  assert.equal(wb.getEl('composer-input').style.height, '96px');
  assert.equal(wb.getEl('composer-send').disabled, false);
  assert.equal(wb.getEl('composer-feedback').hidden, false);
  assert.match(wb.getEl('composer-feedback').textContent, /协调者通道暂时繁忙/);
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);

  // Editing clears stale error feedback on worker-a
  wb.typeComposer('修正后的单行指令');
  assert.equal(wb.getEl('composer-feedback').hidden, true);
  assert.equal(wb.getEl('composer-input').style.height, '24px');

  // Sending succeeds and clears only worker-a draft
  shouldFail = false;
  wb.getEl('composer-send').click();
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-input').style.height, 'auto');
  assert.equal(wb.getEl('composer-send').disabled, true);
});

test('in-flight send followed by switching targets never clears or corrupts the new target draft on success or failure', async () => {
  const wb = await createMultiTargetHarness({ deferMessagePosts: true });

  // Draft and send on worker-a (in-flight)
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('发给 A 的重要指令');
  wb.getEl('composer-send').click();
  await flushMicrotasks(2);

  assert.equal(wb.pendingPosts.length, 1);
  assert.equal(wb.getEl('composer-input').disabled, true);
  assert.equal(wb.getEl('composer-send').disabled, true);
  assert.equal(wb.getEl('composer-send').textContent, '发送中…');

  // Switch to worker-b while worker-a is still sending
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').disabled, false);
  assert.equal(wb.getEl('composer-send').textContent, '发送');
  wb.typeComposer('正在 B 输入的长草稿\n千万不能被清空');
  assert.equal(wb.getEl('composer-send').disabled, false);

  // Resolve worker-a send with success while viewing worker-b
  wb.pendingPosts[0]!.resolve({
    ok: true,
    status: 200,
    data: { accepted: true, duplicate: false, interrupted: false, mirrored: true },
  });
  await flushMicrotasks();

  // worker-b draft and height remain intact
  assert.equal(wb.getEl('composer-input').value, '正在 B 输入的长草稿\n千万不能被清空');
  assert.equal(wb.getEl('composer-input').style.height, '48px');
  assert.equal(wb.getEl('composer-send').disabled, false);

  // Switching back to worker-a shows worker-a was cleanly cleared
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-input').style.height, 'auto');
  assert.equal(wb.getEl('composer-send').disabled, true);

  // Now send on worker-b (in-flight), switch to coord-2, and fail worker-b
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '正在 B 输入的长草稿\n千万不能被清空');
  wb.getEl('composer-send').click();
  await flushMicrotasks(2);
  assert.equal(wb.pendingPosts.length, 2);

  await runInContext('selectCoordinator("proj-2")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('协调者 2 正在编辑');

  wb.pendingPosts[1]!.resolve({
    ok: false,
    status: 500,
    data: { error: '上游服务超时' },
  });
  await flushMicrotasks();

  // coord-2 stays clean without worker-b error or text overwrite
  assert.equal(wb.getEl('composer-input').value, '协调者 2 正在编辑');
  assert.equal(wb.getEl('composer-feedback').hidden, true);

  // Switching back to worker-b restores its draft and its error message
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '正在 B 输入的长草稿\n千万不能被清空');
  assert.equal(wb.getEl('composer-feedback').hidden, false);
  assert.match(wb.getEl('composer-feedback').textContent, /上游服务超时/);
});

test('background polling (304 and 200) and live SSE events preserve active composer draft', async () => {
  const wb = await createMultiTargetHarness({ snapshotMode: 'not-modified-after-first' });

  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('轮询和 SSE 期间正在编辑的草稿\n第二行');
  assert.equal(wb.getEl('composer-input').style.height, '48px');

  // 304 Not Modified poll
  await runInContext('refresh()', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '轮询和 SSE 期间正在编辑的草稿\n第二行');
  assert.equal(wb.getEl('composer-send').disabled, false);

  // 200 new snapshot poll
  wb.bumpSnapshotVersion();
  await runInContext('refresh()', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '轮询和 SSE 期间正在编辑的草稿\n第二行');
  assert.equal(wb.getEl('composer-input').style.height, '48px');

  // Live SSE execution event
  const activeStream = wb.streams[wb.streams.length - 1];
  assert.ok(activeStream);
  activeStream.open();
  activeStream.emit('execution', {
    id: 'ev-live-1',
    taskId: 'worker-a',
    kind: 'agent_message',
    text: '后台实时输出消息',
    createdAt: 2500,
    cursor: '2',
  });
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '轮询和 SSE 期间正在编辑的草稿\n第二行');
  assert.equal(wb.getEl('composer-send').disabled, false);
});

test('control gate notes and business lifecycle summary inputs are isolated per target and survive refreshes', async () => {
  const wb = await createMultiTargetHarness();

  // worker-a has a paused control gate; worker-b has a barrier control gate
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  const noteA = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(noteA);
  noteA.value = '确认继续执行 worker A';
  noteA.dispatch('input');

  // Switch to worker-b: must not inherit worker-a note
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  const noteB = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(noteB);
  assert.equal(noteB.value, '');
  noteB.value = '已核查远端无重复副作用';
  noteB.dispatch('input');

  // Trigger a refresh that re-renders the stream on worker-b; noteB must survive
  wb.bumpActorUpdatedAt('worker-b');
  await runInContext('refresh()', wb.context);
  await flushMicrotasks();
  const noteBAfterRefresh = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(noteBAfterRefresh);
  assert.equal(noteBAfterRefresh.value, '已核查远端无重复副作用');

  // Switch back to worker-a: noteA must be restored
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  const noteARestored = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(noteARestored);
  assert.equal(noteARestored.value, '确认继续执行 worker A');

  // Submit worker-a resume: clears its stored control note
  const resumeBtn = wb.getEl('output').descendants().find(el => el.dataset.gateAction === 'resume');
  assert.ok(resumeBtn);
  resumeBtn.click();
  await flushMicrotasks();
  assert.equal(wb.posts.at(-1)?.body.reason, '确认继续执行 worker A');

  // Business lifecycle summary drafts are isolated between biz-1 and biz-2 and survive re-renders
  await runInContext('selectBusinessTask("biz-1")', wb.context);
  await flushMicrotasks();
  const summary1 = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(summary1);
  summary1.value = 'Alpha 验收通过：单测与真机均绿';
  summary1.dispatch('input');

  await runInContext('selectBusinessTask("biz-2")', wb.context);
  await flushMicrotasks();
  const summary2 = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(summary2);
  assert.notEqual(summary2.value, 'Alpha 验收通过：单测与真机均绿');
  assert.match(summary2.value, /Beta 结单任务/);

  await runInContext('selectBusinessTask("biz-1")', wb.context);
  await flushMicrotasks();
  const summary1Restored = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(summary1Restored);
  assert.equal(summary1Restored.value, 'Alpha 验收通过：单测与真机均绿');
});

test('concurrent sends across targets and switching back mid-flight isolate sending state, drafts, and errors', async () => {
  const wb = await createMultiTargetHarness({ deferMessagePosts: true });

  // Start sending on worker-a
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('A 并发消息');
  wb.getEl('composer-send').click();
  await flushMicrotasks(2);
  assert.equal(wb.pendingPosts.length, 1);

  // Switch to worker-b and send concurrently
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('B 并发消息');
  wb.getEl('composer-send').click();
  await flushMicrotasks(2);
  assert.equal(wb.pendingPosts.length, 2);
  assert.equal(wb.getEl('composer-send').textContent, '发送中…');

  // Switch back to worker-a while both are still in flight: worker-a still shows its own sending state and text
  await runInContext('selectTask("worker-a")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, 'A 并发消息');
  assert.equal(wb.getEl('composer-input').disabled, true);
  assert.equal(wb.getEl('composer-send').textContent, '发送中…');

  // Resolve worker-b (background) with success; must NOT clear worker-a
  wb.pendingPosts[1]!.resolve({
    ok: true,
    status: 200,
    data: { accepted: true, duplicate: false, interrupted: false, mirrored: true },
  });
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, 'A 并发消息');
  assert.equal(wb.getEl('composer-input').disabled, true);

  // Fail worker-a (active) with network error; worker-a keeps draft and shows error
  wb.pendingPosts[0]!.reject(new Error('network reset'));
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, 'A 并发消息');
  assert.equal(wb.getEl('composer-input').disabled, false);
  assert.equal(wb.getEl('composer-feedback').hidden, false);
  assert.match(wb.getEl('composer-feedback').textContent, /network reset/);

  // Switch to worker-b: worker-b was cleanly cleared and has no error from worker-a
  await runInContext('selectTask("worker-b")', wb.context);
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-feedback').hidden, true);
  assert.equal(wb.getEl('composer-send').disabled, true);
});

test('switching coordinator via project filter dropdown isolates drafts cleanly', async () => {
  const wb = await createMultiTargetHarness();

  // Initial view is coord-1 (proj-1)
  wb.typeComposer('proj-1 专属计划');
  assert.equal(wb.getEl('composer-input').value, 'proj-1 专属计划');

  const projSelect = wb.getEl('project-filter');
  projSelect.value = 'proj-2';
  projSelect.dispatch('change');
  await flushMicrotasks();

  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-send').disabled, true);
  wb.typeComposer('proj-2 专属计划');

  projSelect.value = 'proj-1';
  projSelect.dispatch('change');
  await flushMicrotasks();

  assert.equal(wb.getEl('composer-input').value, 'proj-1 专属计划');
  assert.equal(wb.getEl('composer-send').disabled, false);
});

test('unchecking mirror-chk on target A does not leak into target B decision gate hint on view switch', async () => {
  const wb = await createMultiTargetHarness({
    decisions: [{
      id: 'dec-beta-1',
      projectId: 'proj-2',
      businessTaskId: null,
      status: 'open',
      title: 'Beta 发布窗口确认',
      summary: '选择发布时间窗口',
      options: [{ id: 'now', label: '立即发布', recommended: true }],
      createdAt: 1500,
      updatedAt: 1500,
    }],
  });

  // On initial proj-1 coordinator, uncheck mirror-chk
  wb.getEl('mirror-chk').checked = false;
  wb.getEl('mirror-chk').dispatch('change');

  // Switch to clean proj-2 coordinator that has an open decision
  await runInContext('selectCoordinator("proj-2")', wb.context);
  await flushMicrotasks();

  assert.equal(wb.getEl('mirror-chk').checked, true);
  const decisionCard = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(decisionCard);
  const hint = decisionCard.descendants().find(el => el.classList.contains('gate-hint'));
  assert.ok(hint);
  assert.match(hint.textContent, /同步飞书群/);

  // Refreshing keeps the accurate hint
  await runInContext('refresh()', wb.context);
  await flushMicrotasks();
  const cardAfterRefresh = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(cardAfterRefresh);
  const hintAfterRefresh = cardAfterRefresh.descendants().find(el => el.classList.contains('gate-hint'));
  assert.ok(hintAfterRefresh);
  assert.match(hintAfterRefresh.textContent, /同步飞书群/);
});

test('switching between coordinator and worker scopes inside the same business task isolates drafts, height, options, errors, scroll position, and in-flight sends', async () => {
  const wb = await createMultiTargetHarness({
    deferMessagePosts: true,
    biz1WorkerChatId: 'oc_worker_biz_1',
  });

  await runInContext('selectBusinessTask("biz-1", "all")', wb.context);
  await flushMicrotasks();
  wb.typeComposer('协调者总体方案补充\n第二行');
  assert.equal(wb.getEl('composer-input').style.height, '48px');
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);

  const workerTab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-biz-1');
  assert.ok(workerTab);
  workerTab.click();
  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-input').style.height, 'auto');
  assert.equal(wb.getEl('composer-send').disabled, true);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);

  wb.typeComposer('追问 Worker #1 细节\n日志第2行\n日志第3行');
  assert.equal(wb.getEl('composer-input').style.height, '72px');
  wb.getEl('interrupt-toggle').click();
  wb.getEl('composer-send').click();
  await flushMicrotasks(2);

  assert.equal(wb.pendingPosts.length, 1);
  assert.equal(wb.pendingPosts[0]!.url, '/api/tasks/worker-biz-1/messages');
  assert.deepEqual(wb.pendingPosts[0]!.body, {
    text: '追问 Worker #1 细节\n日志第2行\n日志第3行',
    mirrorToFeishu: false,
    interruptCurrentTurn: true,
  });
  assert.equal(wb.getEl('composer-input').disabled, true);
  assert.equal(wb.getEl('composer-send').textContent, '发送中…');

  const coordTab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'coordinator');
  assert.ok(coordTab);
  coordTab.click();
  assert.equal(wb.getEl('composer-input').value, '协调者总体方案补充\n第二行');
  assert.equal(wb.getEl('composer-input').style.height, '48px');
  assert.equal(wb.getEl('composer-input').disabled, false);
  assert.equal(wb.getEl('composer-send').textContent, '发送');
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'false');
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);

  wb.pendingPosts[0]!.resolve({
    ok: false,
    status: 409,
    data: { error: '该 Worker 已暂停，请先恢复运行后再发送追问' },
  });
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '协调者总体方案补充\n第二行');
  assert.equal(wb.getEl('composer-feedback').hidden, true);

  wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-biz-1')!.click();
  assert.equal(wb.getEl('composer-input').value, '追问 Worker #1 细节\n日志第2行\n日志第3行');
  assert.equal(wb.getEl('composer-input').style.height, '72px');
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);
  assert.equal(wb.getEl('composer-feedback').hidden, false);
  assert.match(wb.getEl('composer-feedback').textContent, /该 Worker 已暂停/);

  wb.getEl('composer-send').click();
  await flushMicrotasks(2);
  assert.equal(wb.pendingPosts.length, 2);
  wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'coordinator')!.click();
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);
  const scroller = wb.getEl('stream-scroll');
  scroller.scrollTop = 40;
  scroller.dispatch('scroll');
  wb.pendingPosts[1]!.resolve({
    ok: true,
    status: 200,
    data: { accepted: true, duplicate: false, projectId: 'proj-1', taskId: 'worker-biz-1', businessTaskId: 'biz-1', inputId: 'w-1', status: 'pending', interrupted: true, mirrored: false },
  });
  await flushMicrotasks();
  assert.equal(wb.getEl('composer-input').value, '协调者总体方案补充\n第二行');
  assert.equal(scroller.scrollTop, 40);

  wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-biz-1')!.click();
  assert.equal(wb.getEl('composer-input').value, '');
  assert.equal(wb.getEl('composer-input').style.height, 'auto');
  assert.equal(wb.getEl('composer-feedback').hidden, true);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
});

test('coordinator view composer options govern business-linked decision cards rendered on the coordinator page', async () => {
  const wb = await createMultiTargetHarness({
    decisions: [{
      id: 'dec-beta-biz',
      projectId: 'proj-2',
      businessTaskId: 'biz-2',
      status: 'open',
      title: 'Beta 业务拍板',
      summary: '在协调者总览页直接拍板',
      options: [{ id: 'go', label: '批准推进', recommended: true }],
      createdAt: 1600,
      updatedAt: 1600,
    }],
  });

  await runInContext('selectCoordinator("proj-2")', wb.context);
  await flushMicrotasks();

  wb.getEl('mirror-chk').checked = false;
  wb.getEl('mirror-chk').dispatch('change');
  wb.getEl('interrupt-toggle').click();

  const card = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(card);
  const hint = card.descendants().find(el => el.classList.contains('gate-hint'));
  assert.ok(hint);
  assert.doesNotMatch(hint.textContent, /同步飞书群/);
  assert.match(hint.textContent, /将打断当前回合/);

  const confirmBtn = card.descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.ok(confirmBtn);
  confirmBtn.click();
  await flushMicrotasks();
  const post = wb.posts.at(-1);
  assert.ok(post);
  assert.equal(post.url, '/api/projects/proj-2/decisions/dec-beta-biz/respond');
  assert.equal(post.body.mirrorToFeishu, false);
  assert.equal(post.body.interruptCurrentTurn, true);
});

