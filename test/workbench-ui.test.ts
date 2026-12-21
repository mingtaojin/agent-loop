import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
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
  scrollHeight = 500;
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

interface RecordedPost {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

async function createWorkbenchHarness(options?: {
  interactive?: boolean;
  approvalStatus?: number;
  decisionStatus?: number;
  readyForArchive?: boolean;
  withBarrier?: boolean;
  withoutApproval?: boolean;
  coordMessages?: Record<string, unknown>[];
  coordChatId?: string | null;
  coordPendingRequest?: Record<string, unknown>;
  decisions?: Record<string, unknown>[];
  worker1ChatId?: string | null;
  worker2ChatId?: string | null;
  standaloneWorker?: Record<string, unknown>;
  extraTimelineEntries?: Record<string, unknown>[];
  workerMessageStatus?: number;
  workerMessageError?: string;
  initialStorage?: Record<string, string>;
}) {
  const interactive = options?.interactive ?? true;
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const docListeners = new Map<string, ((event: unknown) => void)[]>();
  const winListeners = new Map<string, ((event: unknown) => void)[]>();
  const storage = new Map<string, string>(Object.entries(options?.initialStorage ?? {}));
  const streams: FakeEventSource[] = [];
  const posts: RecordedPost[] = [];
  const decisionsState: Record<string, unknown>[] = (options?.decisions ?? []).map(d => ({ ...d }));
  const openDecisions = () => decisionsState.filter(d => d.status === 'open');
  const openBizDecisions = (bizId: string) => openDecisions().filter(d => d.businessTaskId === bizId);

  const coordPendingRequests = options?.coordPendingRequest ? [options.coordPendingRequest] : [];
  const coordChatId = options?.coordChatId !== undefined ? options.coordChatId : 'oc_coord';

  const buildCoord = () => {
    const open = openDecisions();
    return {
      id: 'coord-1',
      projectId: 'proj-1',
      role: 'coordinator',
      title: '项目协调者',
      status: 'running',
      executionStatus: 'running',
      threadId: 'thr-coord',
      turnId: 'turn-c1',
      chatId: coordChatId,
      updatedAt: 1000,
      pendingRequests: coordPendingRequests.slice(),
      openDecisions: open,
      uncertainBarrierCount: 0,
      filteredOutboxCount: 0,
      failedInputCount: 0,
      execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
      operational: deriveActorOperational({
        role: 'coordinator',
        status: 'running',
        executionStatus: 'running',
        formalCompletion: 'open',
        reason: null,
        requests: coordPendingRequests.map(r => ({ kind: String(r.kind ?? 'approval'), prompt: String(r.prompt ?? '') })),
        recovery: { attempts: 0, lastError: null },
        chatId: coordChatId,
        openDecisionCount: open.length,
        firstOpenDecisionTitle: typeof open[0]?.title === 'string' ? open[0].title : null,
      }),
    };
  };

  const noApproval = Boolean(options?.readyForArchive || options?.withBarrier || options?.withoutApproval);
  const w1 = {
    id: 'worker-1',
    projectId: 'proj-1',
    role: 'worker',
    title: '后端修复',
    status: options?.readyForArchive ? 'idle' : (options?.withBarrier ? 'failed' : (options?.withoutApproval ? 'running' : 'paused')),
    executionStatus: options?.readyForArchive ? 'completed' : (options?.withoutApproval ? 'running' : 'interrupted'),
    lifecycle: options?.readyForArchive
      ? { kind: 'completed', outcome: 'delivered', summary: 'done', deliveryReferences: [], at: 900, operationId: 'op1', inboxSequence: 1, pendingInputIds: [] }
      : { kind: 'open' },
    formalCompletion: options?.readyForArchive ? 'delivered' : 'open',
    threadId: 'thr-w1',
    turnId: 'turn-w1',
    chatId: options?.worker1ChatId ?? null,
    updatedAt: 1100,
    pendingRequests: noApproval ? [] : [{
      id: 'req-perm-77',
      kind: 'permissions',
      prompt: 'Allow restarting QA USB device',
      threadId: 'thr-w1',
      turnId: 'turn-w1',
      connectionEpoch: 'epoch-9',
      isBlocking: true,
    }],
    uncertainBarrierCount: options?.withBarrier ? 2 : 0,
    filteredOutboxCount: 34,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'win-qa', model: 'gemini-4-neon', reasoningEffort: 'medium' },
    operational: deriveActorOperational({
      role: 'worker',
      status: options?.readyForArchive ? 'idle' : (options?.withBarrier ? 'failed' : (options?.withoutApproval ? 'running' : 'paused')),
      executionStatus: options?.readyForArchive ? 'completed' : (options?.withoutApproval ? 'running' : 'interrupted'),
      formalCompletion: options?.readyForArchive ? 'delivered' : 'open',
      reason: null,
      requests: noApproval ? [] : [{ kind: 'permissions', prompt: 'Allow restarting QA USB device' }],
      recovery: { attempts: 0, lastError: null },
      chatId: options?.worker1ChatId ?? null,
      uncertainBarrierCount: options?.withBarrier ? 2 : 0,
    }),
  };

  const w2 = {
    id: 'worker-2',
    projectId: 'proj-1',
    role: 'worker',
    title: '回归单测',
    status: options?.readyForArchive ? 'idle' : 'running',
    executionStatus: options?.readyForArchive ? 'completed' : 'running',
    lifecycle: options?.readyForArchive
      ? { kind: 'completed', outcome: 'delivered', summary: 'done', deliveryReferences: [], at: 910, operationId: 'op2', inboxSequence: 2, pendingInputIds: [] }
      : { kind: 'open' },
    formalCompletion: options?.readyForArchive ? 'delivered' : 'open',
    threadId: 'thr-w2',
    turnId: 'turn-w2',
    chatId: options?.worker2ChatId ?? null,
    updatedAt: 1050,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    filteredOutboxCount: 12,
    failedInputCount: 0,
    execution: { backend: 'codex', node: 'local', model: 'gpt-5.4', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker',
      status: options?.readyForArchive ? 'idle' : 'running',
      executionStatus: options?.readyForArchive ? 'completed' : 'running',
      formalCompletion: options?.readyForArchive ? 'delivered' : 'open',
      reason: null,
      requests: [],
      recovery: { attempts: 0, lastError: null },
      chatId: options?.worker2ChatId ?? null,
    }),
  };

  const bizLifecycle: { kind: 'active' | 'historical'; outcome?: 'delivered' | 'terminated'; summary: string; at: number; authorTaskId: string } = {
    kind: 'active',
    summary: 'Fix RT60 disconnect',
    at: 900,
    authorTaskId: 'coord-1',
  };

  const buildBiz = () => {
    const bizOpen = openBizDecisions('biz-rt60');
    return {
      id: 'biz-rt60',
      projectId: 'proj-1',
      title: '[RT60] USB 断连未能收口恢复',
      version: 4,
      source: { kind: 'issue', repository: 'org/opentest', number: 842, title: 'RT60 disconnect', url: 'https://github.com/org/opentest/issues/842' },
      lifecycle: bizLifecycle,
      owner: { taskId: 'coord-1', title: '项目协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      workers: [w1, w2],
      openDecisions: bizOpen,
      rollup: deriveBusinessRollup(bizLifecycle as never, [w1.operational, w2.operational], bizOpen.length),
      updatedAt: 1100,
    };
  };

  const timeline = [
    { id: 'biz:biz-rt60:v1', kind: 'lifecycle', actorId: 'coord-1', actorTitle: '项目协调者', actorRole: 'coordinator', type: 'PHASE', eventKind: 'created', label: '创建业务任务', text: 'RT60 断连问题', turnId: null, createdAt: 900, seq: 1 },
    { id: 'input:u-1', kind: 'user_input', actorId: 'coord-1', actorTitle: '项目协调者', actorRole: 'coordinator', type: 'INPUT', eventKind: 'user', label: '工作台输入', text: '优先排查 0.2s 断连', turnId: null, createdAt: 920, seq: 2, meta: { channel: 'dashboard', status: 'delivered', disposition: 'delivered' } },
    { id: 'exec:worker-1:thr-w1:t1', kind: 'execution', actorId: 'worker-1', actorTitle: '后端修复', actorRole: 'worker', type: 'TOOL_CALL', eventKind: 'tool_end', label: '命令 · completed', text: 'mvn test -Dtest=Rt60Test', turnId: 'turn-w1', createdAt: 950, seq: 3 },
    { id: 'exec:worker-1:thr-w1:n1', kind: 'execution', actorId: 'worker-1', actorTitle: '后端修复', actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: '后端已锁定 `WaitingTrigger` 泄漏路径。', turnId: 'turn-w1', createdAt: 960, seq: 4 },
    { id: 'exec:worker-2:thr-w2:n2', kind: 'execution', actorId: 'worker-2', actorTitle: '回归单测', actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: '单测夹具已补齐 180ms 断连场景。', turnId: 'turn-w2', createdAt: 970, seq: 5 },
    ...(options?.extraTimelineEntries ?? []),
  ];

  const deliveryAudit = {
    filteredNoGroupCount: 46,
    retiredBindingCount: 3,
    uncertainBarrierCount: options?.withBarrier ? 2 : 0,
    failedCount: 1,
    releasedBarrierCount: 0,
    items: [
      { id: 'out-1', direction: 'out', disposition: 'filtered_no_group', kind: 'explicit_group', status: 'dropped', reason: '无任务群', textPreview: 'Worker 常规进展同步', createdAt: 955 },
      { id: 'in-9', direction: 'in', disposition: 'failed', kind: 'user', status: 'failed', reason: 'socket reset', textPreview: '补充指令', createdAt: 958 },
    ],
  };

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
      addEventListener: (name: string, fn: (event: unknown) => void) => {
        const list = docListeners.get(name) ?? [];
        list.push(fn);
        docListeners.set(name, list);
      },
      activeElement: null,
    },
    window: {
      addEventListener: (name: string, fn: (event: unknown) => void) => {
        const list = winListeners.get(name) ?? [];
        list.push(fn);
        winListeners.set(name, list);
      },
      removeEventListener() {},
      setInterval() {},
      setTimeout() {},
      clearTimeout() {},
      innerWidth: 1440,
    },
    EventSource: class extends FakeEventSource {
      constructor(url: string) { super(url, streams); }
    },
    fetch: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        posts.push({ url, headers: init.headers ?? {}, body });
        if (url.endsWith('/approvals')) {
          const status = options?.approvalStatus ?? 200;
          const targetId = decodeURIComponent(url.slice('/api/tasks/'.length).replace(/\/approvals$/, ''));
          if (targetId === 'coord-1') coordPendingRequests.length = 0;
          else w1.pendingRequests = [];
          if (status === 200) {
            return { ok: true, status: 200, json: async () => ({ accepted: true, duplicate: false, taskId: targetId, requestId: body.requestId, decision: body.decision, status: 'running' }) };
          }
          return { ok: false, status, json: async () => ({ error: '审批请求已失效或被其他端处理' }) };
        }
        if (url.endsWith('/control')) {
          w1.uncertainBarrierCount = 0;
          w1.status = 'running';
          return { ok: true, status: 200, json: async () => ({ ok: true, taskId: 'worker-1', action: body.action, status: 'running', executionStatus: 'running', releasedCount: 2 }) };
        }
        if (url.endsWith('/lifecycle')) {
          const lc = body.lifecycle as { kind: 'active' | 'historical'; outcome?: 'delivered' | 'terminated'; summary: string };
          bizLifecycle.kind = lc.kind;
          bizLifecycle.outcome = lc.outcome;
          bizLifecycle.summary = lc.summary;
          return { ok: true, status: 200, json: async () => ({ ok: true, businessTask: buildBiz(), mirrored: Boolean(body.mirrorToFeishu) }) };
        }
        if (url.endsWith('/messages')) {
          if (url.startsWith('/api/tasks/')) {
            const taskId = decodeURIComponent(url.slice('/api/tasks/'.length).replace(/\/messages$/, ''));
            const status = options?.workerMessageStatus ?? 200;
            if (status !== 200) {
              return { ok: false, status, json: async () => ({ error: options?.workerMessageError ?? '该 Worker 已暂停，请先恢复运行后再发送追问' }) };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({
                accepted: true,
                duplicate: false,
                projectId: 'proj-1',
                taskId,
                businessTaskId: taskId === 'worker-1' || taskId === 'worker-2' ? 'biz-rt60' : null,
                inputId: 'dashboard:w1',
                status: 'pending',
                interrupted: Boolean(body.interruptCurrentTurn),
                mirrored: Boolean(body.mirrorToFeishu),
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ accepted: true, duplicate: false, projectId: 'proj-1', coordinatorTaskId: 'coord-1', businessTaskId: body.businessTaskId ?? null, inputId: 'dashboard:1', status: 'pending', interrupted: Boolean(body.interruptCurrentTurn), mirrored: Boolean(body.mirrorToFeishu) }) };
        }
        if (url.includes('/decisions/') && url.endsWith('/respond')) {
          const decisionId = decodeURIComponent(url.split('/decisions/')[1]!.replace(/\/respond$/, ''));
          const status = options?.decisionStatus ?? 200;
          const target = decisionsState.find(d => d.id === decisionId);
          if (status === 200) {
            if (target) {
              target.status = body.outcome === 'dismissed' ? 'dismissed' : 'resolved';
              target.updatedAt = 2100;
              const opts = (target.options as { id: string; label: string }[] | undefined) ?? [];
              const chosen = opts.find(o => o.id === body.selectedOptionId);
              target.resolution = body.outcome === 'dismissed'
                ? { kind: 'dismissed', channel: 'dashboard', reason: String(body.note || '暂不处理'), actor: 'workbench', at: 2100 }
                : {
                    kind: 'resolved',
                    channel: 'dashboard',
                    ...(chosen ? { selectedOptionId: chosen.id, selectedOptionLabel: chosen.label } : {}),
                    ...(body.note ? { note: String(body.note) } : {}),
                    actor: 'workbench',
                    at: 2100,
                  };
            }
            return { ok: true, status: 200, json: async () => ({ accepted: true, duplicate: false, decision: target, mirrored: Boolean(body.mirrorToFeishu), interrupted: Boolean(body.interruptCurrentTurn) }) };
          }
          if (target) {
            target.status = 'resolved';
            target.updatedAt = 2100;
          }
          return { ok: false, status, json: async () => ({ error: '该待决策已被其他端处理' }) };
        }
      }
      if (url === '/api/snapshot') {
        const latestCoord = buildCoord();
        const extraTasks = options?.standaloneWorker ? [options.standaloneWorker] : [];
        const allTasks = [latestCoord, w1, w2, ...extraTasks];
        return {
          ok: true,
          status: 200,
          json: async () => ({
            interactive,
            now: 2000,
            dataDir: '/data/opentest',
            runtime: { pid: 4242, status: 'running', lastSeenAt: 1900, intervalMs: 1000 },
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: 'coord-1', members: [], tasks: allTasks }],
            tasks: allTasks,
            businessTasks: [buildBiz()],
            unassociatedWorkers: extraTasks,
            decisions: openDecisions(),
            diagnostics: [],
          }),
        };
      }
      if (url === '/api/business-tasks/biz-rt60') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            businessTask: buildBiz(),
            coordinator: buildCoord(),
            workers: [w1, w2],
            decisions: decisionsState.filter(d => d.businessTaskId === 'biz-rt60'),
            cursor: 'ep:10',
            deliveryAudit,
            timeline,
          }),
        };
      }
      const taskId = url.startsWith('/api/tasks/')
        ? decodeURIComponent(url.split('?')[0]!.slice('/api/tasks/'.length))
        : 'coord-1';
      const allKnown = [buildCoord(), w1, w2, ...(options?.standaloneWorker ? [options.standaloneWorker] : [])];
      const matchedTask = allKnown.find(t => (t as { id?: string }).id === taskId) ?? buildCoord();
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task: matchedTask,
          threadId: (matchedTask as { threadId?: string | null }).threadId ?? 'thr-coord',
          cursor: 'ep:10',
          history: { kind: 'available' },
          timeline: [{ id: 'ev-c1', seq: 1, taskId: (matchedTask as { id?: string }).id ?? 'coord-1', threadId: (matchedTask as { threadId?: string | null }).threadId ?? 'thr-coord', turnId: 'turn-c1', type: 'NARRATIVE', kind: 'agent_message', label: 'Agent', text: '协调者已就绪。', createdAt: 910 }],
          inputs: [],
          outputs: [],
          messages: options?.coordMessages ?? [],
          decisions: decisionsState,
          deliveryAudit,
          diagnostics: [],
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  return {
    context,
    docRoot,
    storage,
    streams,
    posts,
    getEl,
    dispatchDocKey(event: Record<string, unknown>) {
      for (const fn of docListeners.get('keydown') ?? []) fn(event);
    },
    dispatchWindow(name: string, event: Record<string, unknown> = {}) {
      for (const fn of winListeners.get(name) ?? []) fn(event);
    },
  };
}

test('workbench defaults to warm dark theme and cycles cleanly across warm dark, soft graphite, and light themes with localStorage persistence', async () => {
  const wb = await createWorkbenchHarness();
  assert.equal(wb.docRoot.getAttribute('data-theme'), 'dark');
  assert.equal(wb.getEl('mode-badge').textContent, '交互就绪');

  wb.getEl('theme-btn').click();
  assert.equal(wb.docRoot.getAttribute('data-theme'), 'graphite');
  assert.equal(wb.storage.get('agent-loop-workbench-theme'), 'graphite');
  assert.match(wb.getEl('toast').textContent, /柔雾石墨/);

  wb.getEl('theme-btn').click();
  assert.equal(wb.docRoot.getAttribute('data-theme'), 'light');
  assert.equal(wb.storage.get('agent-loop-workbench-theme'), 'light');
  assert.match(wb.getEl('toast').textContent, /极简浅色/);

  wb.getEl('theme-btn').click();
  assert.equal(wb.docRoot.getAttribute('data-theme'), 'dark');
  assert.equal(wb.storage.get('agent-loop-workbench-theme'), 'dark');
  assert.match(wb.getEl('toast').textContent, /暖炭阅读/);

  wb.dispatchDocKey({ metaKey: true, key: 'k', preventDefault() {} });
  wb.getEl('cmdk-input').value = '柔雾石墨';
  wb.getEl('cmdk-input').dispatch('input');
  wb.getEl('cmdk-input').dispatch('keydown', { key: 'Enter', preventDefault() {} });
  assert.equal(wb.docRoot.getAttribute('data-theme'), 'graphite');
  assert.equal(wb.storage.get('agent-loop-workbench-theme'), 'graphite');
});

test('command palette supports ⌘K shortcut, filtering, arrow navigation, Enter execution, and tool toggle', async () => {
  const wb = await createWorkbenchHarness();
  assert.equal(wb.getEl('cmdk-modal').hidden, true);

  wb.dispatchDocKey({ metaKey: true, key: 'k', preventDefault() {} });
  assert.equal(wb.getEl('cmdk-modal').hidden, false);

  wb.getEl('cmdk-input').dispatch('keydown', { key: 'ArrowDown', preventDefault() {} });
  const activeAfterDown = wb.getEl('cmdk-list').descendants().find(el => el.classList.contains('active'));
  assert.equal(activeAfterDown?.dataset.cmdIdx, '1');
  wb.getEl('cmdk-input').dispatch('keydown', { key: 'ArrowUp', preventDefault() {} });
  const activeAfterUp = wb.getEl('cmdk-list').descendants().find(el => el.classList.contains('active'));
  assert.equal(activeAfterUp?.dataset.cmdIdx, '0');
  wb.dispatchDocKey({ key: 'Escape', preventDefault() {} });
  assert.equal(wb.getEl('cmdk-modal').hidden, true);

  wb.dispatchDocKey({ metaKey: true, key: 'k', preventDefault() {} });
  wb.getEl('cmdk-input').value = 'RT60';
  wb.getEl('cmdk-input').dispatch('input');
  const items = wb.getEl('cmdk-list').descendants().filter(el => el.classList.contains('cmdk-item'));
  assert.equal(items.length, 1);
  assert.match(items[0]!.textContent, /RT60/);

  wb.getEl('cmdk-input').dispatch('keydown', { key: 'Enter', preventDefault() {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.getEl('cmdk-modal').hidden, true);
  assert.equal(wb.getEl('tb-code').textContent, '#842');

  const toolGroupBefore = wb.getEl('output').descendants().find(el => el.classList.contains('tool-group'));
  assert.ok(toolGroupBefore);
  assert.equal(toolGroupBefore.open, false);

  wb.dispatchDocKey({ ctrlKey: true, key: 'k', preventDefault() {} });
  wb.getEl('cmdk-input').value = '展开全部工具';
  wb.getEl('cmdk-input').dispatch('input');
  wb.getEl('cmdk-input').dispatch('keydown', { key: 'Enter', preventDefault() {} });
  const toolGroupAfter = wb.getEl('output').descendants().find(el => el.classList.contains('tool-group'));
  assert.ok(toolGroupAfter);
  assert.equal(toolGroupAfter.open, true);
  const toolEl = wb.getEl('output').descendants().find(el => el.classList.contains('tool-item'));
  assert.ok(toolEl);
  assert.equal(toolEl.open, true);
});

test('business task view filters by member scope tabs and merges multiplexed SSE execution events without clearing', async () => {
  const wb = await createWorkbenchHarness();
  await runInContext('selectBusinessTask("biz-rt60")', wb.context);

  const bizStream = wb.streams.at(-1)!;
  assert.match(bizStream.url, /\/api\/events\?businessTaskId=biz-rt60/);
  bizStream.open();

  assert.match(wb.getEl('output').innerText, /WaitingTrigger/);
  assert.match(wb.getEl('output').innerText, /单测夹具已补齐/);

  const w2Tab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-2');
  assert.ok(w2Tab);
  w2Tab.click();
  assert.match(wb.getEl('output').innerText, /单测夹具已补齐/);
  assert.doesNotMatch(wb.getEl('output').innerText, /WaitingTrigger/);

  bizStream.emit('execution', {
    taskId: 'worker-2',
    threadId: 'thr-w2',
    key: 'live-w2-1',
    turnId: 'turn-w2',
    kind: 'agent_message',
    label: 'Agent',
    text: '实时新增的回归单测输出',
    createdAt: 1200,
    seq: 99,
  });
  assert.match(wb.getEl('output').innerText, /单测夹具已补齐/);
  assert.match(wb.getEl('output').innerText, /实时新增的回归单测输出/);
});

test('inline approval gate posts to /api/tasks/:id/approvals with Idempotency-Key and converges on 200 and 409', async () => {
  const wb = await createWorkbenchHarness({ interactive: true, approvalStatus: 200 });
  await runInContext('selectBusinessTask("biz-rt60")', wb.context);

  const workerGate = wb.getEl('output').descendants().find(el => el.classList.contains('kind-approval'));
  assert.ok(workerGate);
  const workerHint = workerGate.descendants().find(el => el.classList.contains('gate-hint'));
  assert.equal(workerHint?.textContent, '幂等提交 · 直接驱动底层执行器');

  const approveBtn = wb.getEl('output').descendants().find(el => el.dataset.gateAction === 'approve');
  assert.ok(approveBtn);
  assert.equal(approveBtn.disabled, false);
  approveBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.posts.length, 1);
  assert.equal(wb.posts[0]!.url, '/api/tasks/worker-1/approvals');
  assert.equal(wb.posts[0]!.headers['Content-Type'], 'application/json');
  assert.ok(wb.posts[0]!.headers['Idempotency-Key']);
  assert.deepEqual(wb.posts[0]!.body, {
    requestId: 'req-perm-77',
    threadId: 'thr-w1',
    turnId: 'turn-w1',
    epoch: 'epoch-9',
    decision: 'approve',
  });
  assert.match(wb.getEl('output').innerText, /已批准执行，控制平面已提交至底层执行器/);

  const wbConflict = await createWorkbenchHarness({ interactive: true, approvalStatus: 409 });
  await runInContext('selectBusinessTask("biz-rt60")', wbConflict.context);
  const approveConflict = wbConflict.getEl('output').descendants().find(el => el.dataset.gateAction === 'approve');
  assert.ok(approveConflict);
  approveConflict.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wbConflict.getEl('toast').textContent, '该审批已被处理，已同步最新状态');
  assert.match(wbConflict.getEl('output').innerText, /该审批已被处理，已同步最新状态/);
  assert.doesNotMatch(wbConflict.getEl('toast').textContent, /飞书/);

  const wbReject = await createWorkbenchHarness({ interactive: true, approvalStatus: 200 });
  await runInContext('selectBusinessTask("biz-rt60")', wbReject.context);
  const rejectBtn = wbReject.getEl('output').descendants().find(el => el.dataset.gateAction === 'reject');
  assert.ok(rejectBtn);
  rejectBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(wbReject.getEl('output').innerText, /已拒绝执行，已通知底层执行器/);

  const coordReq = {
    id: 'req-coord-88',
    kind: 'approval',
    prompt: 'Allow coordinator action',
    threadId: 'thr-coord',
    turnId: 'turn-c1',
    connectionEpoch: 'epoch-c1',
    isBlocking: true,
  };
  const wbCoordFeishu = await createWorkbenchHarness({ interactive: true, approvalStatus: 200, coordPendingRequest: coordReq });
  const coordGate = wbCoordFeishu.getEl('output').descendants().find(el => el.classList.contains('kind-approval'));
  assert.ok(coordGate);
  assert.equal(coordGate.descendants().find(el => el.classList.contains('gate-hint'))?.textContent, '幂等提交 · 同步关闭飞书侧卡片');
  coordGate.descendants().find(el => el.dataset.gateAction === 'approve')!.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(wbCoordFeishu.getEl('output').innerText, /已批准执行，飞书侧卡片已同步收敛/);

  const wbCoordConflict = await createWorkbenchHarness({ interactive: true, approvalStatus: 409, coordPendingRequest: coordReq });
  wbCoordConflict.getEl('output').descendants().find(el => el.dataset.gateAction === 'approve')!.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wbCoordConflict.getEl('toast').textContent, '该审批已由飞书或其他端处理，已同步最新状态');
  assert.match(wbCoordConflict.getEl('output').innerText, /该审批已由飞书或其他端处理，已同步最新状态/);

  const wbCoordNoGroup = await createWorkbenchHarness({ interactive: true, approvalStatus: 200, coordChatId: null, coordPendingRequest: coordReq });
  const coordNoGroupGate = wbCoordNoGroup.getEl('output').descendants().find(el => el.classList.contains('kind-approval'));
  assert.equal(coordNoGroupGate?.descendants().find(el => el.classList.contains('gate-hint'))?.textContent, '幂等提交 · 直接驱动底层执行器');

  const wbReadonly = await createWorkbenchHarness({ interactive: false });
  await runInContext('selectBusinessTask("biz-rt60")', wbReadonly.context);
  const roApprove = wbReadonly.getEl('output').descendants().find(el => el.dataset.gateAction === 'approve');
  assert.ok(roApprove);
  assert.equal(roApprove.disabled, true);
  assert.equal(wbReadonly.getEl('mode-badge').textContent, '只读模式');
});

test('inline uncertain barrier gate posts release_uncertain to /api/tasks/:id/control', async () => {
  const wb = await createWorkbenchHarness({ interactive: true, withBarrier: true });
  await runInContext('selectBusinessTask("biz-rt60")', wb.context);

  const noteInput = wb.getEl('output').descendants().find(el => el.classList.contains('gate-note'));
  assert.ok(noteInput);
  noteInput.value = '已核对无重复执行';

  const releaseBtn = wb.getEl('output').descendants().find(el => el.dataset.gateAction === 'release_uncertain');
  assert.ok(releaseBtn);
  releaseBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.posts.length, 1);
  assert.equal(wb.posts[0]!.url, '/api/tasks/worker-1/control');
  assert.ok(wb.posts[0]!.headers['Idempotency-Key']);
  assert.deepEqual(wb.posts[0]!.body, { action: 'release_uncertain', reason: '已核对无重复执行' });
});

test('business task acceptance gate posts delivered lifecycle with expectedVersion and mirrorToFeishu', async () => {
  const wb = await createWorkbenchHarness({ interactive: true, readyForArchive: true });
  await runInContext('selectBusinessTask("biz-rt60")', wb.context);

  const deliverBtn = wb.getEl('output').descendants().find(el => el.dataset.gateAction === 'deliver');
  assert.ok(deliverBtn);
  deliverBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.posts.length, 1);
  assert.equal(wb.posts[0]!.url, '/api/business-tasks/biz-rt60/lifecycle');
  assert.ok(wb.posts[0]!.headers['Idempotency-Key']);
  assert.equal(wb.posts[0]!.body.expectedVersion, 4);
  assert.equal(wb.posts[0]!.body.mirrorToFeishu, true);
  assert.equal((wb.posts[0]!.body.lifecycle as { outcome: string }).outcome, 'delivered');
});

test('bottom CLI composer sends coordinator messages with interrupt toggle and businessTaskId context', async () => {
  const wb = await createWorkbenchHarness({ interactive: true });
  await runInContext('selectBusinessTask("biz-rt60")', wb.context);

  assert.equal(wb.getEl('interrupt-toggle').textContent, '忙碌: 排队');
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'false');

  wb.getEl('interrupt-toggle').click();
  assert.equal(wb.getEl('interrupt-toggle').textContent, '忙碌: 打断当前回合');
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'true');
  assert.equal(wb.getEl('interrupt-toggle').classList.contains('active'), true);

  wb.getEl('composer-input').value = '请优先验证 180ms 断连恢复';
  wb.getEl('composer-send').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.posts.length, 1);
  assert.equal(wb.posts[0]!.url, '/api/projects/proj-1/messages');
  assert.ok(wb.posts[0]!.headers['Idempotency-Key']);
  assert.deepEqual(wb.posts[0]!.body, {
    text: '请优先验证 180ms 断连恢复',
    businessTaskId: 'biz-rt60',
    mirrorToFeishu: true,
    interruptCurrentTurn: true,
  });
  assert.equal(wb.getEl('composer-input').value, '');
});

test('on-demand inspector drawer separates no-group filtered messages from uncertain barriers and real failures', async () => {
  const wb = await createWorkbenchHarness({ interactive: true, withBarrier: true });
  await runInContext('selectBusinessTask("biz-rt60")', wb.context);

  wb.getEl('tb-inspect-btn').click();
  assert.equal(wb.getEl('inspector').hidden, false);

  const text = wb.getEl('ins-body').innerText;
  assert.match(text, /按规则静默过滤/);
  assert.match(text, /46/);
  assert.match(text, /旧群\/过期绑定/);
  assert.match(text, /未确认投递屏障/);
  assert.match(text, /真实投递异常/);
  assert.match(text, /无群历史消息按规则静默，非丢消息/);
});

test('long coordinator and worker dispatch prompts render as compact actor labels in collab headers, turn headers, and scope tabs', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const streams: FakeEventSource[] = [];
  const longCoordPrompt = 'Coordinate project OpenTest 项目协调者. Read project status and follow your coordinator instructions. 首次启动先在项目群用中文介绍职责。';
  const longWorkerPrompt = '请使用 pstack poteto-mode（先完整阅读工程技能 poteto-mode 的 SKILL.md 与目标仓库 OpenTest/AGENTS.md）端到端调查、修复并离线验证 crysound/OpenTest#1006。 ## 1. 任务目标与授权背景';

  const coord = {
    id: 'coord-long',
    projectId: 'proj-1',
    role: 'coordinator',
    title: longCoordPrompt,
    status: 'idle',
    executionStatus: 'idle',
    threadId: 'thr-c',
    turnId: null,
    chatId: 'oc_c',
    updatedAt: 1000,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    operational: deriveActorOperational({
      role: 'coordinator', status: 'idle', executionStatus: 'idle', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: 'oc_c',
    }),
  };
  const worker = {
    id: '5a6fccc6-bdf2-4261-a890-becbf51202cc',
    projectId: 'proj-1',
    role: 'worker',
    title: longWorkerPrompt,
    status: 'idle',
    executionStatus: 'completed',
    threadId: 'thr-w',
    turnId: 'turn-w',
    chatId: null,
    updatedAt: 1100,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    operational: deriveActorOperational({
      role: 'worker', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };
  const biz = {
    id: 'business:c9573966bd8bb47d69d88e11223344556677889900aabbccddeeff',
    projectId: 'proj-1',
    title: '[Bug] 英文客户端接口报错',
    version: 3,
    source: { kind: 'manual', messageId: 'm1', chatId: 'oc_c', senderId: 'owner', text: '修复', createdAt: 900 },
    lifecycle: { kind: 'active', summary: '修复', at: 900, authorTaskId: coord.id },
    owner: { taskId: coord.id, title: longCoordPrompt },
    project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
    workers: [worker],
    rollup: deriveBusinessRollup({ kind: 'active', summary: '修复', at: 900, authorTaskId: coord.id }, [worker.operational]),
    updatedAt: 1100,
  };

  const context = createContext({
    document: {
      documentElement: docRoot,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      querySelectorAll: () => new MockNodeList<DomEl>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource { constructor(url: string) { super(url, streams); } },
    fetch: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true, status: 200,
          json: async () => ({
            interactive: true, now: 2000, dataDir: '/data', runtime: null,
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: coord.id, members: [], tasks: [coord, worker] }],
            tasks: [coord, worker], businessTasks: [biz], unassociatedWorkers: [], diagnostics: [],
          }),
        };
      }
      if (url.startsWith('/api/business-tasks/')) {
        return {
          ok: true, status: 200,
          json: async () => ({
            businessTask: biz, coordinator: coord, workers: [worker], cursor: 'ep:1',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [
              { id: 'msg:1', kind: 'agent_message', actorId: coord.id, actorTitle: longCoordPrompt, actorRole: 'coordinator', type: 'INPUT', eventKind: 'agent_message', label: '协作消息', text: '现正式授予合流独占锁。', turnId: null, createdAt: 950, seq: 1, meta: { fromActorId: coord.id, fromActorTitle: longCoordPrompt, toActorId: worker.id, toActorTitle: longWorkerPrompt, status: 'delivered', disposition: 'delivered' } },
              { id: 'exec:1', kind: 'execution', actorId: worker.id, actorTitle: longWorkerPrompt, actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: '已执行 rebase 并推送。', turnId: 'turn-w', createdAt: 960, seq: 2 },
            ],
          }),
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          task: coord, threadId: 'thr-c', cursor: 'ep:1', history: { kind: 'available' },
          timeline: [], inputs: [], outputs: [], messages: [], diagnostics: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  await runInContext(`selectBusinessTask(${JSON.stringify(biz.id)})`, context);

  const routeEl = getEl('output').descendants().find(el => el.classList.contains('collab-route'));
  assert.equal(routeEl?.textContent, '⇄ 项目协调者 → Worker #1 · 5a6fccc6');
  const turnActor = getEl('output').descendants().find(el => el.classList.contains('turn-actor'));
  assert.match(turnActor?.textContent ?? '', /Worker #1 · 5a6fccc6/);
  assert.doesNotMatch(turnActor?.textContent ?? '', /poteto-mode/);
  const workerTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === worker.id);
  assert.equal(workerTab?.textContent, 'Worker #1 · 5a6fccc6');

  const sidebarMeta = getEl('sidebar-list').innerText;
  assert.match(sidebarMeta, /biz:c9573966/);
  assert.doesNotMatch(sidebarMeta, /business:c9573966bd8bb47d69d88/);

  getEl('tb-inspect-btn').click();
  assert.match(getEl('ins-body').innerText, /poteto-mode/);
});

test('coordinator explicit group reports render with safe rich formatting and skip system_notice / approval_card / filtered_no_group', async () => {
  const wb = await createWorkbenchHarness({
    withoutApproval: true,
    coordMessages: [
      {
        id: 'out-explicit-1',
        seq: 1,
        direction: 'out',
        kind: 'group_output',
        outboxKind: 'explicit_group',
        channel: 'feishu',
        disposition: 'sent',
        fromActorId: 'coord-1',
        fromActorTitle: '项目协调者',
        toActorId: null,
        toActorTitle: null,
        status: 'sent',
        error: null,
        createdAt: 1010,
        text: '**方案 A 已验收**：已通过 `Rt60Test`，详见 [PR #1016](https://github.com/org/opentest/pull/1016)，忽略 [恶意链接](javascript:alert(1))。',
      },
      {
        id: 'out-mirror-2',
        seq: 2,
        direction: 'out',
        kind: 'group_output',
        outboxKind: 'system_notice',
        channel: 'feishu',
        disposition: 'sent',
        fromActorId: 'coord-1',
        fromActorTitle: '项目协调者',
        toActorId: null,
        toActorTitle: null,
        status: 'sent',
        error: null,
        createdAt: 1020,
        text: '[工作台 -> 协调者] 不应重复渲染为群汇报',
      },
      {
        id: 'out-card-3',
        seq: 3,
        direction: 'out',
        kind: 'group_output',
        outboxKind: 'approval_card',
        channel: 'feishu',
        disposition: 'sent',
        fromActorId: 'coord-1',
        fromActorTitle: '项目协调者',
        toActorId: null,
        toActorTitle: null,
        status: 'sent',
        error: null,
        createdAt: 1030,
        text: '审批卡片镜像不应重复渲染',
      },
      {
        id: 'out-filtered-4',
        seq: 4,
        direction: 'out',
        kind: 'group_output',
        outboxKind: 'explicit_group',
        channel: 'feishu',
        disposition: 'filtered_no_group',
        fromActorId: 'coord-1',
        fromActorTitle: '项目协调者',
        toActorId: null,
        toActorTitle: null,
        status: 'dropped',
        error: null,
        createdAt: 1040,
        text: '无群静默消息不应渲染',
      },
    ],
  });

  const blocks = wb.getEl('output').descendants().filter(el => el.classList.contains('group-report-block'));
  assert.equal(blocks.length, 1);
  const block = blocks[0]!;
  assert.match(block.innerText, /✦ 对外群汇报 · 飞书项目群/);
  assert.match(block.innerText, /已发送/);

  const strongs = block.descendants().filter(el => el.tagName === 'strong');
  assert.deepEqual(strongs.map(el => el.textContent), ['方案 A 已验收']);

  const codes = block.descendants().filter(el => el.tagName === 'code');
  assert.deepEqual(codes.map(el => el.textContent), ['Rt60Test']);

  const links = block.descendants().filter(el => el.tagName === 'a');
  assert.equal(links.length, 1);
  assert.equal(links[0]!.textContent, 'PR #1016');
  assert.equal(links[0]!.href, 'https://github.com/org/opentest/pull/1016');
  assert.equal(links[0]!.target, '_blank');
  assert.equal(links[0]!.rel, 'noreferrer');

  assert.match(block.textContent, /\[恶意链接\]\(javascript:alert\(1\)\)/);
  assert.doesNotMatch(wb.getEl('output').innerText, /不应重复渲染/);
  assert.doesNotMatch(wb.getEl('output').innerText, /无群静默消息不应渲染/);
});

test('inline decision cards highlight urgent state, support ⌘K jump, preserve draft across idle refresh, and converge on 200/409/dismiss/readonly', async () => {
  const sampleDecision = {
    id: 'dec-1016',
    projectId: 'proj-1',
    coordinatorTaskId: 'coord-1',
    businessTaskId: 'biz-rt60',
    requestId: 'req-dec-1',
    title: '选择 #1016 断连恢复策略',
    summary: '请确认 `RT60` 断连后的默认重试策略，详见 [方案对比](https://github.com/org/opentest/issues/842)。',
    options: [
      { id: 'opt-fast', label: '立即重连并清空缓冲', description: '恢复最快，可能丢弃 200ms 尾帧' },
      { id: 'opt-safe', label: '等待硬件就绪后重连', description: '零丢帧，耗时增加约 150ms', recommended: true },
    ],
    status: 'open',
    resolution: null,
    responseIdempotencyKey: null,
    createdAt: 1080,
    updatedAt: 1080,
  };

  const wb = await createWorkbenchHarness({
    interactive: true,
    withoutApproval: true,
    decisionStatus: 200,
    decisions: [sampleDecision],
  });

  assert.match(wb.getEl('sidebar-list').innerText, /待你拍板/);
  assert.equal(wb.getEl('tb-urgent-btn').hidden, false);
  assert.match(wb.getEl('tb-urgent-btn').textContent, /待处理 1/);

  const coordCard = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(coordCard);
  assert.equal(coordCard.dataset.decisionId, 'dec-1016');
  const linkBtn = coordCard.descendants().find(el => el.classList.contains('gate-link-btn'));
  assert.equal(linkBtn?.textContent, '#842');

  wb.dispatchDocKey({ metaKey: true, key: 'k', preventDefault() {} });
  wb.getEl('cmdk-input').value = '1016';
  wb.getEl('cmdk-input').dispatch('input');
  const cmdkList = wb.getEl('cmdk-list');
  assert.match(cmdkList.innerText, /待你拍板/);
  const decCmd = cmdkList.descendants().find(el => el.classList.contains('cmdk-item'));
  assert.ok(decCmd);
  assert.match(decCmd.textContent, /选择 #1016 断连恢复策略/);
  wb.getEl('cmdk-input').dispatch('keydown', { key: 'Enter', preventDefault() {} });
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.getEl('tb-code').textContent, '#842');

  const bizCard = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(bizCard);
  const optBtns = bizCard.descendants().filter(el => el.dataset.decisionOptionId);
  const customOptBtn = bizCard.descendants().find(el => el.dataset.decisionCustomOption === 'true');
  assert.equal(optBtns.length, 2);
  assert.ok(customOptBtn);
  assert.equal(optBtns[0]!.classList.contains('selected'), false);
  assert.equal(optBtns[1]!.classList.contains('selected'), true);
  assert.equal(customOptBtn.classList.contains('selected'), false);
  assert.equal(optBtns[1]!.getAttribute('aria-pressed'), 'true');
  assert.match(optBtns[1]!.textContent, /◉/);
  assert.match(optBtns[1]!.textContent, /推荐/);

  optBtns[0]!.click();
  assert.equal(optBtns[0]!.classList.contains('selected'), true);
  assert.equal(optBtns[1]!.classList.contains('selected'), false);
  const noteInput = bizCard.descendants().find(el => el.dataset.decisionNote === 'dec-1016');
  assert.ok(noteInput);
  noteInput.value = '先按立即重连上线并观察 24h';
  noteInput.dispatch('input');

  await runInContext('refresh()', wb.context);
  const cardAfterPoll = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(cardAfterPoll);
  const optsAfterPoll = cardAfterPoll.descendants().filter(el => el.dataset.decisionOptionId);
  assert.equal(optsAfterPoll[0]!.classList.contains('selected'), true);
  const noteAfterPoll = cardAfterPoll.descendants().find(el => el.dataset.decisionNote === 'dec-1016');
  assert.equal(noteAfterPoll?.value, '先按立即重连上线并观察 24h');

  wb.getEl('interrupt-toggle').click();
  const confirmBtn = cardAfterPoll.descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.ok(confirmBtn);
  confirmBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.posts.length, 1);
  assert.equal(wb.posts[0]!.url, '/api/projects/proj-1/decisions/dec-1016/respond');
  assert.ok(wb.posts[0]!.headers['Idempotency-Key']);
  assert.deepEqual(wb.posts[0]!.body, {
    outcome: 'resolved',
    selectedOptionId: 'opt-fast',
    note: '先按立即重连上线并观察 24h',
    mirrorToFeishu: true,
    interruptCurrentTurn: true,
  });
  assert.match(wb.getEl('toast').textContent, /已拍板并通知协调者/);
  assert.match(wb.getEl('output').innerText, /已选：立即重连并清空缓冲/);

  wb.getEl('tb-inspect-btn').click();
  assert.match(wb.getEl('ins-body').innerText, /拍板记录/);
  assert.match(wb.getEl('ins-body').innerText, /已拍板 · 选择 #1016 断连恢复策略/);

  const wbConflict = await createWorkbenchHarness({
    interactive: true,
    withoutApproval: true,
    decisionStatus: 409,
    decisions: [sampleDecision],
  });
  const conflictConfirm = wbConflict.getEl('output').descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.ok(conflictConfirm);
  conflictConfirm.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(wbConflict.getEl('toast').textContent, /飞书或其他端处理/);
  assert.match(wbConflict.getEl('output').innerText, /409 已收敛/);

  const wbDismiss = await createWorkbenchHarness({
    interactive: true,
    withoutApproval: true,
    decisionStatus: 200,
    decisions: [sampleDecision],
  });
  const dismissBtn = wbDismiss.getEl('output').descendants().find(el => el.dataset.gateAction === 'dismiss-decision');
  assert.ok(dismissBtn);
  dismissBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wbDismiss.posts.length, 1);
  assert.deepEqual(wbDismiss.posts[0]!.body, {
    outcome: 'dismissed',
    mirrorToFeishu: true,
    interruptCurrentTurn: false,
  });
  assert.match(wbDismiss.getEl('toast').textContent, /已关闭待决策/);

  const wbNoDefault = await createWorkbenchHarness({
    interactive: true,
    withoutApproval: true,
    decisions: [{
      ...sampleDecision,
      id: 'dec-no-rec',
      options: [
        { id: 'opt-a', label: '方案 A' },
        { id: 'opt-b', label: '方案 B' },
      ],
    }],
  });
  const confirmEmpty = wbNoDefault.getEl('output').descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.ok(confirmEmpty);
  confirmEmpty.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wbNoDefault.posts.length, 0);
  assert.match(wbNoDefault.getEl('toast').textContent, /请先选择一个方案或填写拍板意见/);

  const wbReadonly = await createWorkbenchHarness({
    interactive: false,
    withoutApproval: true,
    decisions: [sampleDecision],
  });
  const roCard = wbReadonly.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(roCard);
  const roConfirm = roCard.descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  const roDismiss = roCard.descendants().find(el => el.dataset.gateAction === 'dismiss-decision');
  const roNote = roCard.descendants().find(el => el.dataset.decisionNote === 'dec-1016');
  const roOpts = roCard.descendants().filter(el => el.classList.contains('gate-opt'));
  assert.equal(roConfirm?.disabled, true);
  assert.equal(roDismiss?.disabled, true);
  assert.equal(roNote?.disabled, true);
  assert.ok(roOpts.every(btn => btn.disabled === true));
  assert.match(roCard.innerText, /只读模式 · 写操作已禁用/);

  const wbCustom = await createWorkbenchHarness({
    interactive: true,
    withoutApproval: true,
    decisionStatus: 200,
    decisions: [sampleDecision],
  });
  const customCard = wbCustom.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(customCard);
  const presetBtns = customCard.descendants().filter(el => el.dataset.decisionOptionId);
  const customBtn = customCard.descendants().find(el => el.dataset.decisionCustomOption === 'true');
  const customNote = customCard.descendants().find(el => el.dataset.decisionNote === 'dec-1016');
  const customConfirm = customCard.descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.ok(customBtn && customNote && customConfirm);
  assert.equal(presetBtns[1]!.classList.contains('selected'), true);

  presetBtns[1]!.click();
  assert.equal(presetBtns[1]!.classList.contains('selected'), false);
  assert.equal(customBtn.classList.contains('selected'), false);

  customBtn.click();
  assert.equal(customBtn.classList.contains('selected'), true);
  assert.equal(presetBtns.every(btn => !btn.classList.contains('selected')), true);

  customConfirm.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wbCustom.posts.length, 0);
  assert.match(wbCustom.getEl('toast').textContent, /请输入自定义拍板方案/);

  customNote.value = '按方案四：先补齐单测并灰度发布';
  customNote.dispatch('input');
  await runInContext('refresh()', wbCustom.context);

  const customCardAfterPoll = wbCustom.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(customCardAfterPoll);
  const customBtnAfterPoll = customCardAfterPoll.descendants().find(el => el.dataset.decisionCustomOption === 'true');
  const customNoteAfterPoll = customCardAfterPoll.descendants().find(el => el.dataset.decisionNote === 'dec-1016');
  const customConfirmAfterPoll = customCardAfterPoll.descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.equal(customBtnAfterPoll?.classList.contains('selected'), true);
  assert.equal(customNoteAfterPoll?.value, '按方案四：先补齐单测并灰度发布');

  customConfirmAfterPoll!.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wbCustom.posts.length, 1);
  assert.deepEqual(wbCustom.posts[0]!.body, {
    outcome: 'resolved',
    note: '按方案四：先补齐单测并灰度发布',
    mirrorToFeishu: true,
    interruptCurrentTurn: false,
  });
  assert.equal('selectedOptionId' in (wbCustom.posts[0]!.body as Record<string, unknown>), false);
  assert.match(wbCustom.getEl('output').innerText, /自定义方案：按方案四：先补齐单测并灰度发布/);
});

test('completed standalone workers fold into archived section while active standalone workers stay visible', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const streams: FakeEventSource[] = [];

  const coord = {
    id: 'coord-1',
    projectId: 'proj-1',
    role: 'coordinator',
    title: 'OpenTest 项目协调者',
    status: 'idle',
    executionStatus: 'completed',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-coord',
    turnId: null,
    chatId: 'oc_group',
    updatedAt: 1000,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    filteredOutboxCount: 0,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'coordinator',
      status: 'idle',
      executionStatus: 'completed',
      formalCompletion: 'open',
      reason: null,
      requests: [],
      recovery: { attempts: 0, lastError: null },
      chatId: 'oc_group',
      uncertainBarrierCount: 0,
    }),
  };

  const completedStandalone = {
    id: 'worker-done-1042',
    projectId: 'proj-1',
    role: 'worker',
    title: '请使用 pstack poteto-mode 排查并修复 crysound/OpenTest#1042',
    status: 'idle',
    executionStatus: 'completed',
    lifecycle: { kind: 'completed', outcome: 'delivered', summary: 'done', deliveryReferences: [], at: 1020, operationId: 'op-1042', inboxSequence: 1, pendingInputIds: [] },
    formalCompletion: 'delivered',
    threadId: 'thr-done',
    turnId: null,
    chatId: null,
    updatedAt: 1020,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    filteredOutboxCount: 0,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker',
      status: 'idle',
      executionStatus: 'completed',
      formalCompletion: 'delivered',
      reason: null,
      requests: [],
      recovery: { attempts: 0, lastError: null },
      chatId: null,
      uncertainBarrierCount: 0,
    }),
  };

  const runningStandalone = {
    id: 'worker-live-1061',
    projectId: 'proj-1',
    role: 'worker',
    title: '排查并修复 crysound/OpenTest#1061 目录查询瞬态 500',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-live',
    turnId: 'turn-live',
    chatId: null,
    updatedAt: 1080,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    filteredOutboxCount: 0,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker',
      status: 'running',
      executionStatus: 'running',
      formalCompletion: 'open',
      reason: null,
      requests: [],
      recovery: { attempts: 0, lastError: null },
      chatId: null,
      uncertainBarrierCount: 0,
    }),
  };

  const archivedBiz = {
    id: 'biz-999',
    projectId: 'proj-1',
    version: 2,
    title: '历史已归档业务任务',
    source: { kind: 'issue', repository: 'crysound/OpenTest', issueId: 'I_999', number: 999, title: '历史已归档业务任务', url: 'https://github.com/crysound/OpenTest/issues/999' },
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'done', at: 1010 },
    owner: { taskId: 'coord-1' },
    workers: [],
    openDecisions: [],
    updatedAt: 1010,
    rollup: { status: 'completed', rank: 10, label: '已归档', subLabel: '已交付' },
  };

  let unassociatedList: Array<typeof completedStandalone | typeof runningStandalone> = [completedStandalone];

  const context = createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval: () => 1,
    clearInterval: () => {},
    URL,
    URLSearchParams,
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
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource { constructor(url: string) { super(url, streams); } },
    fetch: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            interactive: true,
            now: 2000,
            dataDir: '/data',
            runtime: null,
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: coord.id, members: [], tasks: [coord, ...unassociatedList] }],
            tasks: [coord, ...unassociatedList],
            businessTasks: [archivedBiz],
            unassociatedWorkers: unassociatedList,
            decisions: [],
            diagnostics: [],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task: url.includes('worker-done-1042') ? completedStandalone : coord,
          threadId: 'thr-x',
          cursor: 'ep:1',
          history: { kind: 'available' },
          timeline: [],
          inputs: [],
          outputs: [],
          messages: [],
          decisions: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
          diagnostics: [],
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const sidebar = getEl('sidebar-list');
  assert.equal(sidebar.descendants().find(el => el.id === 'nav-group-unassociated'), undefined);
  const archGroup = sidebar.descendants().find(el => el.id === 'nav-group-archived');
  assert.ok(archGroup);
  assert.match(archGroup.textContent, /已归档.*2/);
  assert.doesNotMatch(sidebar.innerText, /#1042/);

  const toggleArchived = archGroup.descendants().find(el => el.id === 'toggle-archived');
  assert.ok(toggleArchived);
  toggleArchived.click();
  const expandedSidebar = getEl('sidebar-list');
  assert.match(expandedSidebar.innerText, /#1042 · agy/);
  assert.match(expandedSidebar.innerText, /历史已归档业务任务/);

  unassociatedList = [completedStandalone, runningStandalone];
  await runInContext('refresh()', context);
  const refreshedSidebar = getEl('sidebar-list');
  const liveSection = refreshedSidebar.descendants().find(el => el.id === 'nav-group-unassociated');
  assert.ok(liveSection);
  assert.match(liveSection.innerText, /独立执行者/);
  assert.match(liveSection.innerText, /#1061 · agy@neo/);
  assert.doesNotMatch(liveSection.innerText, /#1042/);
});

test('sidebar, topbar, scope bar, and inspector display consistent worker execution node badges across all sidebar positions and fallback rules', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const streams: FakeEventSource[] = [];
  const fetchedUrls: string[] = [];

  const coord = {
    id: 'coord-1',
    projectId: 'proj-1',
    role: 'coordinator',
    title: '项目协调者',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-coord',
    threadBackend: 'agy',
    threadNode: 'neo',
    turnId: 'turn-c1',
    chatId: 'oc_coord',
    updatedAt: 1000,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    filteredOutboxCount: 0,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'coordinator', status: 'running', executionStatus: 'running', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: 'oc_coord',
    }),
  };

  const wThreadOverride = {
    id: 'worker-thread-neo',
    projectId: 'proj-1',
    role: 'worker',
    title: '远端热修',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-neo',
    threadBackend: 'agy',
    threadNode: 'neo',
    turnId: 'turn-neo',
    chatId: null,
    updatedAt: 1200,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };

  const wExecCustomRemote = {
    id: 'worker-exec-mac',
    projectId: 'proj-1',
    role: 'worker',
    title: 'Mac 构建验证',
    status: 'idle',
    executionStatus: 'idle',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: null,
    threadBackend: null,
    threadNode: null,
    turnId: null,
    chatId: null,
    updatedAt: 1180,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'codex', node: 'mac-studio-02', model: 'gpt-5.4', reasoningEffort: 'medium' },
    operational: deriveActorOperational({
      role: 'worker', status: 'idle', executionStatus: 'idle', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };

  const wThreadLocal = {
    id: 'worker-thread-local',
    projectId: 'proj-1',
    role: 'worker',
    title: '本机直跑',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-loc',
    threadBackend: 'agy',
    threadNode: 'local',
    turnId: 'turn-loc',
    chatId: null,
    updatedAt: 1170,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };

  const wExecLocalFallback = {
    id: 'worker-exec-local',
    projectId: 'proj-1',
    role: 'worker',
    title: '计划本机执行者',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: null,
    threadBackend: null,
    threadNode: null,
    turnId: null,
    chatId: null,
    updatedAt: 1160,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'medium' },
    operational: deriveActorOperational({
      role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };

  const wDefaultLocal = {
    id: 'worker-default-local',
    projectId: 'proj-1',
    role: 'worker',
    title: '无节点历史独立执行者',
    status: 'idle',
    executionStatus: 'completed',
    lifecycle: { kind: 'completed', outcome: 'delivered', summary: 'done', deliveryReferences: [], at: 900, operationId: 'op-d', inboxSequence: 1, pendingInputIds: [] },
    formalCompletion: 'delivered',
    threadId: null,
    threadBackend: null,
    threadNode: null,
    turnId: null,
    chatId: null,
    updatedAt: 900,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: null,
    operational: deriveActorOperational({
      role: 'worker', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };

  const wArchivedSub = {
    id: 'worker-arch-sub',
    projectId: 'proj-1',
    role: 'worker',
    title: '归档子任务执行者',
    status: 'idle',
    executionStatus: 'completed',
    lifecycle: { kind: 'completed', outcome: 'delivered', summary: 'done', deliveryReferences: [], at: 850, operationId: 'op-a', inboxSequence: 1, pendingInputIds: [] },
    formalCompletion: 'delivered',
    threadId: 'thr-arch',
    threadBackend: 'agy',
    threadNode: 'win-qa',
    turnId: null,
    chatId: null,
    updatedAt: 850,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'agy', node: 'win-qa', model: 'gemini-4-neon', reasoningEffort: 'low' },
    operational: deriveActorOperational({
      role: 'worker', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };

  const activeBiz = {
    id: 'biz-nodes',
    projectId: 'proj-1',
    title: '跨机联调任务',
    version: 2,
    source: { kind: 'issue', repository: 'org/opentest', number: 1200, title: '跨机联调任务', url: 'https://github.com/org/opentest/issues/1200' },
    lifecycle: { kind: 'active', summary: 'running', at: 1000, authorTaskId: coord.id },
    owner: { taskId: coord.id, title: coord.title },
    project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
    workers: [wThreadOverride, wExecCustomRemote, wThreadLocal],
    openDecisions: [],
    rollup: deriveBusinessRollup({ kind: 'active', summary: 'running', at: 1000, authorTaskId: coord.id }, [wThreadOverride.operational, wExecCustomRemote.operational, wThreadLocal.operational]),
    updatedAt: 1200,
  };

  const archivedBiz = {
    id: 'biz-arch-nodes',
    projectId: 'proj-1',
    title: '历史跨机任务',
    version: 1,
    source: { kind: 'issue', repository: 'org/opentest', number: 1100, title: '历史跨机任务', url: 'https://github.com/org/opentest/issues/1100' },
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'shipped', at: 850, authorTaskId: coord.id },
    owner: { taskId: coord.id, title: coord.title },
    project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
    workers: [wArchivedSub],
    openDecisions: [],
    rollup: deriveBusinessRollup({ kind: 'historical', outcome: 'delivered', summary: 'shipped', at: 850, authorTaskId: coord.id }, [wArchivedSub.operational]),
    updatedAt: 850,
  };

  const allTaskCards = [coord, wThreadOverride, wExecCustomRemote, wThreadLocal, wExecLocalFallback, wDefaultLocal, wArchivedSub];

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
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource { constructor(url: string) { super(url, streams); } },
    fetch: async (url: string) => {
      fetchedUrls.push(url);
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            interactive: true,
            now: 2000,
            dataDir: '/data',
            runtime: null,
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: coord.id, members: [], tasks: allTaskCards }],
            tasks: allTaskCards,
            businessTasks: [activeBiz, archivedBiz],
            unassociatedWorkers: [wExecLocalFallback, wDefaultLocal],
            decisions: [],
            diagnostics: [],
          }),
        };
      }
      if (url === '/api/business-tasks/biz-nodes') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            businessTask: activeBiz,
            coordinator: coord,
            workers: [wThreadOverride, wExecCustomRemote, wThreadLocal],
            decisions: [],
            cursor: 'ep:1',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [
              { id: 'exec:neo:1', kind: 'execution', actorId: wThreadOverride.id, actorTitle: wThreadOverride.title, actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: '远端热修已就绪', turnId: 'turn-neo', createdAt: 1190, seq: 1 },
              { id: 'exec:mac:1', kind: 'execution', actorId: wExecCustomRemote.id, actorTitle: wExecCustomRemote.title, actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: 'Mac 节点待命', turnId: null, createdAt: 1195, seq: 2 },
            ],
          }),
        };
      }
      const taskId = decodeURIComponent(url.replace('/api/tasks/', ''));
      const found = allTaskCards.find(t => t.id === taskId) ?? coord;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task: found,
          threadId: found.threadId,
          cursor: 'ep:1',
          history: { kind: 'available' },
          timeline: [],
          inputs: [],
          outputs: [],
          messages: [],
          decisions: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
          diagnostics: [],
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const sidebar = getEl('sidebar-list');

  const coordRow = sidebar.descendants().find(el => el.dataset.selectCoordinator === 'proj-1');
  assert.ok(coordRow);
  assert.equal(coordRow.descendants().find(el => el.classList.contains('node-badge')), undefined);
  assert.equal(getEl('tb-node-badge').hidden, true);

  assert.equal(sidebar.descendants().find(el => el.dataset.selectBusinessWorker), undefined, 'sidebar should render tasks only without worker subrows');
  const activeBizRow = sidebar.descendants().find(el => el.dataset.selectBusiness === 'biz-nodes');
  assert.ok(activeBizRow);
  const primaryBadge = activeBizRow.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(primaryBadge?.textContent, 'neo');
  assert.equal(primaryBadge?.classList.contains('node-badge-remote'), true);
  assert.equal(primaryBadge?.dataset.node, 'neo');
  assert.equal(primaryBadge?.dataset.nodeKind, 'remote');
  assert.equal(primaryBadge?.dataset.nodeSource, 'thread');
  assert.match(primaryBadge?.title ?? '', /运行节点：neo \(远端主机\) · 实际会话 · agy/);

  const activeStandaloneRow = sidebar.descendants().find(el => el.dataset.selectActor === 'worker-exec-local');
  assert.ok(activeStandaloneRow);
  const execLocalBadge = activeStandaloneRow.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(execLocalBadge?.textContent, '本机');
  assert.equal(execLocalBadge?.classList.contains('node-badge-local'), true);
  assert.equal(execLocalBadge?.dataset.node, 'local');
  assert.equal(execLocalBadge?.dataset.nodeSource, 'execution');

  const toggleArch = sidebar.descendants().find(el => el.id === 'toggle-archived');
  assert.ok(toggleArch);
  toggleArch.click();

  const archGroup = getEl('sidebar-list').descendants().find(el => el.id === 'nav-group-archived');
  assert.ok(archGroup);
  const archivedStandalone = archGroup.descendants().find(el => el.dataset.selectActor === 'worker-default-local');
  const defaultLocalBadge = archivedStandalone?.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(defaultLocalBadge?.textContent, '本机');
  assert.equal(defaultLocalBadge?.classList.contains('node-badge-local'), true);
  assert.equal(defaultLocalBadge?.dataset.node, 'local');
  assert.equal(defaultLocalBadge?.dataset.nodeSource, 'default');

  const archivedSubWorker = archGroup.descendants().find(el => el.dataset.selectBusinessWorker === 'worker-arch-sub');
  assert.equal(archivedSubWorker, undefined, 'archived business task omits worker subrow');
  const archivedBizRow = archGroup.descendants().find(el => el.dataset.selectBusiness === 'biz-arch-nodes');
  assert.ok(archivedBizRow);
  const archBizBadge = archivedBizRow.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(archBizBadge?.textContent, 'win-qa');
  assert.equal(archBizBadge?.classList.contains('node-badge-remote'), true);
  assert.equal(archBizBadge?.dataset.nodeSource, 'thread');

  const activeBizRowLive = getEl('sidebar-list').descendants().find(el => el.dataset.selectBusiness === 'biz-nodes')!;
  activeBizRowLive.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const neoScopeTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-thread-neo')!;
  const macScopeTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-exec-mac')!;
  const localScopeTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-thread-local')!;
  assert.ok(neoScopeTab && macScopeTab && localScopeTab);

  const neoTabBadge = neoScopeTab.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(neoTabBadge?.textContent, 'neo');
  assert.equal(neoTabBadge?.classList.contains('node-badge-remote'), true);
  assert.equal(neoTabBadge?.dataset.node, 'neo');
  assert.equal(neoTabBadge?.dataset.nodeSource, 'thread');
  assert.match(neoTabBadge?.title ?? '', /运行节点：neo \(远端主机\) · 实际会话 · agy/);

  const macTabBadge = macScopeTab.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(macTabBadge?.textContent, 'mac-studio-02');
  assert.equal(macTabBadge?.classList.contains('node-badge-remote'), true);
  assert.equal(macTabBadge?.dataset.node, 'mac-studio-02');
  assert.equal(macTabBadge?.dataset.nodeSource, 'execution');
  assert.match(macTabBadge?.title ?? '', /mac-studio-02 \(远端主机\) · 计划节点 · codex/);

  const localTabBadge = localScopeTab.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(localTabBadge?.textContent, '本机');
  assert.equal(localTabBadge?.classList.contains('node-badge-local'), true);
  assert.equal(localTabBadge?.dataset.node, 'local');
  assert.equal(localTabBadge?.dataset.nodeSource, 'thread');
  assert.match(localTabBadge?.title ?? '', /本机 \(local\) · 实际会话/);

  neoScopeTab.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  const parentBizRow = getEl('sidebar-list').descendants().find(el => el.dataset.selectBusiness === 'biz-nodes');
  assert.equal(parentBizRow?.classList.contains('selected'), true);
  assert.equal(parentBizRow?.classList.contains('selected-parent'), false);

  const tbBadge = getEl('tb-node-badge');
  assert.equal(tbBadge.hidden, false);
  assert.equal(tbBadge.textContent, 'neo');
  assert.equal(tbBadge.classList.contains('node-badge-remote'), true);
  assert.equal(tbBadge.dataset.node, 'neo');
  assert.equal(tbBadge.dataset.nodeSource, 'thread');
  assert.match(tbBadge.title, /neo \(远端主机\) · 实际会话/);

  assert.equal(getEl('scope-identity').textContent, 'agy@neo · gemini-4-neon (high)');
  assert.match(getEl('scope-identity').title, /neo \(远端主机\) · 实际会话/);
  assert.equal(neoScopeTab.descendants().find(el => el.classList.contains('scope-tab-label'))?.textContent, '远端热修');
  assert.match(neoScopeTab.title ?? '', /neo \(远端主机\) · 实际会话/);

  getEl('tb-inspect-btn').click();
  assert.match(getEl('ins-body').innerText, /运行节点\nneo \(远端主机\) · 实际会话/);
  assert.match(getEl('ins-body').innerText, /agy@neo · gemini-4-neon \(high\)/);

  const fetchCountBeforeInPlace = fetchedUrls.length;
  const sidebarChildrenBefore = Array.from(getEl('sidebar-list').childNodes);
  getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-exec-mac')!.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(fetchedUrls.length, fetchCountBeforeInPlace, 'switching sibling worker scope in place avoids extra network fetches');
  assert.deepEqual(Array.from(getEl('sidebar-list').childNodes), sidebarChildrenBefore, 'switching sibling worker updates selection in place without rebuilding sidebar DOM');
  assert.equal(parentBizRow?.classList.contains('selected'), true);
  assert.equal(tbBadge.textContent, 'mac-studio-02');
  assert.equal(tbBadge.dataset.nodeSource, 'execution');
  assert.match(getEl('ins-body').innerText, /运行节点\nmac-studio-02 \(远端主机\) · 计划节点/);

  await runInContext('refresh()', context);
  assert.deepEqual(Array.from(getEl('sidebar-list').childNodes), sidebarChildrenBefore, 'idle refresh keeps sidebar DOM identity intact');

  const allTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'all')!;
  allTab.click();
  assert.equal(tbBadge.hidden, true);
  assert.equal(parentBizRow?.classList.contains('selected'), true);
  assert.match(getEl('ins-body').innerText, /本机 \(local\) · 实际会话/);

  const standaloneLive = getEl('sidebar-list').descendants().find(el => el.dataset.selectActor === 'worker-exec-local')!;
  standaloneLive.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(tbBadge.hidden, false);
  assert.equal(tbBadge.textContent, '本机');
  assert.equal(tbBadge.classList.contains('node-badge-local'), true);
  assert.equal(tbBadge.dataset.nodeSource, 'execution');
  assert.match(getEl('ins-body').innerText, /运行节点\n本机 \(local\) · 计划节点/);
});

test('direct worker chat switches target from sidebar sub-worker and scope tab, supports one-click switch back to coordinator, and works for standalone workers', async () => {
  const soloWorker = {
    id: 'worker-solo',
    projectId: 'proj-1',
    role: 'worker',
    title: '独立诊断',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-solo',
    turnId: 'turn-solo',
    chatId: null,
    updatedAt: 1090,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    filteredOutboxCount: 0,
    failedInputCount: 0,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker',
      status: 'running',
      executionStatus: 'running',
      formalCompletion: 'open',
      reason: null,
      requests: [],
      recovery: { attempts: 0, lastError: null },
      chatId: null,
    }),
  };

  const wb = await createWorkbenchHarness({ standaloneWorker: soloWorker });

  assert.equal(wb.getEl('sidebar-list').descendants().find(el => el.dataset.selectBusinessWorker), undefined);
  const bizRow = wb.getEl('sidebar-list').descendants().find(el => el.dataset.selectBusiness === 'biz-rt60');
  assert.ok(bizRow);
  bizRow.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  const w2ScopeTab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-2');
  assert.ok(w2ScopeTab);
  w2ScopeTab.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.getEl('composer-target-pill').textContent, '直发 回归单测');
  assert.equal(wb.getEl('composer-target-pill').title, '直发 回归单测');
  assert.equal(wb.getEl('composer-target-pill').classList.contains('mode-worker'), true);
  assert.equal(wb.getEl('composer-box').classList.contains('mode-worker'), true);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);
  assert.equal(wb.getEl('composer-scope-hint').textContent, '直连追问细节 · 仅工作台通道');
  assert.match(wb.getEl('composer-input').placeholder, /向 回归单测 追问细节/);
  assert.equal(wb.getEl('composer-switch-coord').hidden, false);
  assert.equal(wb.getEl('composer-switch-coord').textContent, '切回发给协调者');

  wb.getEl('composer-input').value = '单测夹具里 180ms 阈值是怎么确定的？';
  wb.getEl('composer-input').dispatch('input');
  wb.getEl('composer-send').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const workerPost = wb.posts.at(-1);
  assert.ok(workerPost);
  assert.equal(workerPost.url, '/api/tasks/worker-2/messages');
  assert.match(workerPost.headers['Idempotency-Key'] ?? '', /^wmsg-/);
  assert.deepEqual(workerPost.body, {
    text: '单测夹具里 180ms 阈值是怎么确定的？',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  assert.equal('businessTaskId' in workerPost.body, false);
  assert.equal(wb.getEl('toast').textContent, '已直发给 回归单测');

  wb.getEl('composer-switch-coord').click();
  assert.equal(wb.getEl('composer-target-pill').textContent, '发给项目协调者');
  assert.equal(wb.getEl('composer-target-pill').classList.contains('mode-coordinator'), true);
  assert.equal(wb.getEl('composer-box').classList.contains('mode-worker'), false);
  assert.equal(wb.getEl('composer-switch-coord').hidden, true);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);

  wb.getEl('composer-input').value = '调整总体验收顺序';
  wb.getEl('composer-input').dispatch('input');
  wb.getEl('composer-send').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const coordPost = wb.posts.at(-1);
  assert.ok(coordPost);
  assert.equal(coordPost.url, '/api/projects/proj-1/messages');
  assert.match(coordPost.headers['Idempotency-Key'] ?? '', /^msg-/);
  assert.equal(coordPost.body.businessTaskId, 'biz-rt60');
  assert.equal(coordPost.body.mirrorToFeishu, true);

  const w2Tab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-2');
  assert.ok(w2Tab);
  w2Tab.click();
  assert.equal(wb.getEl('composer-target-pill').textContent, '直发 回归单测');
  assert.equal(wb.getEl('composer-switch-coord').hidden, false);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);

  const soloRow = wb.getEl('sidebar-list').descendants().find(el => el.dataset.selectActor === 'worker-solo');
  assert.ok(soloRow);
  soloRow.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.getEl('composer-target-pill').textContent, '直发 独立诊断');
  assert.equal(wb.getEl('composer-switch-coord').hidden, false);
  assert.equal(wb.getEl('composer-switch-coord').textContent, '切到项目协调者');
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);
  assert.equal(wb.getEl('composer-scope-hint').textContent, '直连追问细节 · 仅工作台通道');

  wb.getEl('composer-input').value = '把采样日志再贴一段';
  wb.getEl('composer-input').dispatch('input');
  wb.getEl('composer-send').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.posts.at(-1)?.url, '/api/tasks/worker-solo/messages');
  assert.equal(wb.posts.at(-1)?.body.mirrorToFeishu, false);
  assert.equal('businessTaskId' in (wb.posts.at(-1)?.body ?? {}), false);

  wb.getEl('composer-switch-coord').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.getEl('composer-target-pill').textContent, '发给项目协调者');
  assert.equal(wb.getEl('composer-switch-coord').hidden, true);
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);
});

test('worker hides mirror-opt-wrap without corrupting open decision card options, and surfaces paused status note & 409 error', async () => {
  const wb = await createWorkbenchHarness({
    workerMessageStatus: 409,
    workerMessageError: '该 Worker 已暂停，请先恢复运行后再发送追问',
    decisions: [{
      id: 'dec-rt60-1',
      projectId: 'proj-1',
      businessTaskId: 'biz-rt60',
      status: 'open',
      title: 'USB 断连重试策略拍板',
      summary: '选择短断连重试方案',
      options: [
        { id: 'opt-fast', label: '立即指数退避重连', recommended: true },
        { id: 'opt-manual', label: '等待人工介入' },
      ],
      createdAt: 1500,
      updatedAt: 1500,
    }],
  });

  const bizRow1 = wb.getEl('sidebar-list').descendants().find(el => el.dataset.selectBusiness === 'biz-rt60');
  assert.ok(bizRow1);
  bizRow1.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  const w1Tab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-1');
  assert.ok(w1Tab);
  w1Tab.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);
  assert.equal(wb.getEl('mirror-opt-wrap').classList.contains('is-disabled'), true);
  assert.doesNotMatch(wb.getEl('mirror-chk-label').textContent, /未建飞书群/);
  assert.match(wb.getEl('composer-scope-hint').textContent, /不影响待拍板卡片/);
  assert.match(wb.getEl('composer-status-note').textContent, /当前已暂停/);
  assert.equal(wb.getEl('composer-status-note').classList.contains('is-warn'), true);

  wb.getEl('interrupt-toggle').click();
  assert.equal(wb.getEl('interrupt-toggle').getAttribute('aria-pressed'), 'true');

  const decisionCard = wb.getEl('output').descendants().find(el => el.classList.contains('kind-decision'));
  assert.ok(decisionCard);
  const gateHint = decisionCard.descendants().find(el => el.classList.contains('gate-hint'));
  assert.ok(gateHint);
  assert.match(gateHint.textContent, /同步飞书群/);
  assert.doesNotMatch(gateHint.textContent, /打断当前回合/);

  wb.getEl('composer-input').value = '追问暂停前状态';
  wb.getEl('composer-input').dispatch('input');
  wb.getEl('composer-send').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.posts.at(-1)?.url, '/api/tasks/worker-1/messages');
  assert.equal(wb.posts.at(-1)?.body.mirrorToFeishu, false);
  assert.equal(wb.getEl('composer-feedback').hidden, false);
  assert.match(wb.getEl('composer-feedback').textContent, /该 Worker 已暂停/);
  assert.equal(wb.getEl('composer-input').value, '追问暂停前状态');

  const confirmBtn = decisionCard.descendants().find(el => el.dataset.gateAction === 'resolve-decision');
  assert.ok(confirmBtn);
  confirmBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  const decisionPost = wb.posts.at(-1);
  assert.ok(decisionPost);
  assert.equal(decisionPost.url, '/api/projects/proj-1/decisions/dec-rt60-1/respond');
  assert.equal(decisionPost.body.mirrorToFeishu, true);
  assert.equal(decisionPost.body.interruptCurrentTurn, false);
});

test('legacy worker with historical chatId still hides mirror-opt-wrap, sends mirrorToFeishu=false, restores coordinator toggle on switch back, and shows role-accurate inspector group rows', async () => {
  const wb = await createWorkbenchHarness({ worker2ChatId: 'oc_worker_group', withoutApproval: true });

  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);
  wb.getEl('mirror-chk').checked = false;
  wb.getEl('mirror-chk').dispatch('change');

  wb.getEl('tb-inspect-btn').click();
  assert.match(wb.getEl('ins-body').innerText, /项目飞书群\noc_coord/);
  assert.doesNotMatch(wb.getEl('ins-body').innerText, /历史飞书群 ID/);

  const bizRow2 = wb.getEl('sidebar-list').descendants().find(el => el.dataset.selectBusiness === 'biz-rt60');
  assert.ok(bizRow2);
  bizRow2.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);

  const w2Tab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-2');
  assert.ok(w2Tab);
  w2Tab.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.equal(wb.getEl('mirror-opt-wrap').hidden, true);
  assert.equal(wb.getEl('mirror-chk').disabled, true);
  assert.equal(wb.getEl('mirror-chk').checked, false);
  assert.equal(wb.getEl('mirror-opt-wrap').classList.contains('is-disabled'), true);
  assert.equal(wb.getEl('composer-scope-hint').textContent, '直连追问细节 · 仅工作台通道');
  assert.doesNotMatch(wb.getEl('composer-scope-hint').textContent, /已绑独立任务群|未建飞书群/);

  assert.match(wb.getEl('ins-body').innerText, /历史飞书群 ID\noc_worker_group/);

  const w1Tab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-1');
  assert.ok(w1Tab);
  w1Tab.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.doesNotMatch(wb.getEl('ins-body').innerText, /飞书群/);

  w2Tab.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  wb.getEl('composer-input').value = '历史 Worker 追问仅走工作台';
  wb.getEl('composer-input').dispatch('input');
  wb.getEl('composer-send').click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.posts.at(-1)?.url, '/api/tasks/worker-2/messages');
  assert.equal(wb.posts.at(-1)?.body.mirrorToFeishu, false);
  assert.equal(wb.getEl('toast').textContent, '已直发给 回归单测');
  assert.doesNotMatch(wb.getEl('toast').textContent, /任务群/);

  wb.getEl('composer-switch-coord').click();
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, true);
  assert.equal(wb.getEl('mirror-chk-label').textContent, '同步飞书群');

  await runInContext('selectCoordinator("proj-1")', wb.context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(wb.getEl('mirror-opt-wrap').hidden, false);
  assert.equal(wb.getEl('mirror-chk').disabled, false);
  assert.equal(wb.getEl('mirror-chk').checked, false);
});

test('business timeline filters worker-targeted user_input out of coordinator tab and displays target tag in aggregated stream', async () => {
  const wb = await createWorkbenchHarness({
    extraTimelineEntries: [
      {
        id: 'input:legacy-1',
        kind: 'user_input',
        actorId: '',
        actorTitle: '',
        actorRole: '',
        type: 'INPUT',
        eventKind: 'user',
        label: '历史输入',
        text: '早期未标角色的补充',
        turnId: null,
        createdAt: 925,
        seq: 2.5,
        meta: { channel: 'feishu', status: 'delivered', disposition: 'delivered' },
      },
      {
        id: 'input:w2-1',
        kind: 'user_input',
        actorId: 'worker-2',
        actorTitle: '回归单测',
        actorRole: 'worker',
        type: 'INPUT',
        eventKind: 'user',
        label: '工作台输入',
        text: '请补充 180ms 边界用例',
        turnId: null,
        createdAt: 965,
        seq: 4.5,
        meta: { channel: 'dashboard', status: 'delivered', disposition: 'delivered' },
      },
    ],
  });

  const bizRow = wb.getEl('sidebar-list').descendants().find(el => el.dataset.selectBusiness === 'biz-rt60');
  assert.ok(bizRow);
  bizRow.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const allText = wb.getEl('output').innerText;
  assert.match(allText, /优先排查 0.2s 断连/);
  assert.match(allText, /早期未标角色的补充/);
  assert.match(allText, /请补充 180ms 边界用例/);
  const promptTargets = wb.getEl('output').descendants().filter(el => el.classList.contains('prompt-target'));
  assert.equal(promptTargets.length, 1);
  assert.equal(promptTargets[0]!.textContent, '→ 回归单测');

  const coordTab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'coordinator');
  assert.ok(coordTab);
  coordTab.click();
  const coordText = wb.getEl('output').innerText;
  assert.match(coordText, /优先排查 0.2s 断连/);
  assert.match(coordText, /早期未标角色的补充/);
  assert.doesNotMatch(coordText, /请补充 180ms 边界用例/);

  const w2Tab = wb.getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-2');
  assert.ok(w2Tab);
  w2Tab.click();
  const w2Text = wb.getEl('output').innerText;
  assert.match(w2Text, /请补充 180ms 边界用例/);
  assert.doesNotMatch(w2Text, /优先排查 0.2s 断连/);
});

test('dashboard assets enforce CSP hygiene, three-theme node badge tokens, and anti-wrap sidebar CSS rules', () => {
  for (const asset of [dashboardHtml, dashboardScript]) {
    assert.doesNotMatch(asset, /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
    assert.doesNotMatch(asset, /\bstyle=/i);
  }

  const darkBlock = dashboardCss.match(/:root,\s*\[data-theme="dark"\]\s*\{[^}]*\}/s)?.[0] ?? '';
  const graphiteBlock = dashboardCss.match(/\[data-theme="graphite"\]\s*\{[^}]*\}/s)?.[0] ?? '';
  const lightBlock = dashboardCss.match(/\[data-theme="light"\]\s*\{[^}]*\}/s)?.[0] ?? '';
  for (const [name, block] of [['dark', darkBlock], ['graphite', graphiteBlock], ['light', lightBlock]] as const) {
    assert.match(block, /--node-local-bg:/, `${name} theme defines --node-local-bg`);
    assert.match(block, /--node-remote-bg:/, `${name} theme defines --node-remote-bg`);
    assert.match(block, /--target-coord-bg:/, `${name} theme defines --target-coord-bg`);
    assert.match(block, /--target-coord-border:/, `${name} theme defines --target-coord-border`);
    assert.match(block, /--target-coord-fg:/, `${name} theme defines --target-coord-fg`);
    assert.match(block, /--target-worker-bg:/, `${name} theme defines --target-worker-bg`);
    assert.match(block, /--target-worker-border:/, `${name} theme defines --target-worker-border`);
    assert.match(block, /--target-worker-fg:/, `${name} theme defines --target-worker-fg`);
  }

  assert.match(dashboardCss, /\.node-badge\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;[^}]*text-overflow:\s*ellipsis;/s);
  assert.match(dashboardCss, /\.scope-tab-meta\s*\{[^}]*flex-shrink:\s*0;[^}]*white-space:\s*nowrap;/s);
  assert.match(dashboardCss, /\.composer-target-pill\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);
  assert.match(dashboardCss, /\.composer-box\.mode-worker\.has-error:focus-within\s*\{[^}]*border-color:\s*var\(--sig-err\);/s);

  assert.match(dashboardHtml, /id="sb-resizer"/);
  assert.match(dashboardCss, /--sb-width:\s*380px;/);
  assert.match(dashboardCss, /--stream-pad-x:\s*32px;/);
  assert.match(dashboardCss, /--measure:\s*100%;/);
  const bodyFontPx = Number(dashboardCss.match(/body\s*\{[^}]*font-size:\s*(\d+(?:\.\d+)?)px;/s)?.[1] ?? 0);
  assert.ok(bodyFontPx >= 16, `expected readable body font-size >= 16px, got ${bodyFontPx}px`);
});

test('sidebar resizer drags smoothly, clamps bounds, persists width to localStorage, restores on reload, and resets on double-click', async () => {
  const wb = await createWorkbenchHarness();
  assert.equal(wb.docRoot.style['--sb-width'], '380px');

  const resizer = wb.getEl('sb-resizer');
  resizer.dispatch('mousedown', { button: 0, preventDefault() {} });
  assert.equal(resizer.classList.contains('dragging'), true);
  assert.equal(wb.getEl('shell').classList.contains('resizing'), true);

  wb.dispatchWindow('mousemove', { clientX: 442 });
  assert.equal(wb.docRoot.style['--sb-width'], '442px');
  wb.dispatchWindow('mouseup', {});
  assert.equal(resizer.classList.contains('dragging'), false);
  assert.equal(wb.getEl('shell').classList.contains('resizing'), false);
  assert.equal(wb.storage.get('agent-loop-workbench-sidebar-width'), '442');

  resizer.dispatch('mousedown', { button: 0, preventDefault() {} });
  wb.dispatchWindow('mousemove', { clientX: 999 });
  assert.equal(wb.docRoot.style['--sb-width'], '560px');
  wb.dispatchWindow('mousemove', { clientX: 120 });
  assert.equal(wb.docRoot.style['--sb-width'], '260px');
  wb.dispatchWindow('mouseup', {});
  assert.equal(wb.storage.get('agent-loop-workbench-sidebar-width'), '260');

  resizer.dispatch('dblclick', {});
  assert.equal(wb.docRoot.style['--sb-width'], '380px');
  assert.equal(wb.storage.get('agent-loop-workbench-sidebar-width'), '380');

  const wbRestored = await createWorkbenchHarness({
    initialStorage: { 'agent-loop-workbench-sidebar-width': '430' },
  });
  assert.equal(wbRestored.docRoot.style['--sb-width'], '430px');
});

test('single-worker active business task inlines node badge without subrow and stays highlighted when scoping to its sole worker', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const streams: FakeEventSource[] = [];
  const coord = {
    id: 'coord-solo',
    projectId: 'proj-1',
    role: 'coordinator',
    title: '项目协调者',
    status: 'idle',
    executionStatus: 'idle',
    threadId: 'thr-c',
    turnId: null,
    chatId: 'oc_c',
    updatedAt: 1000,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    operational: deriveActorOperational({
      role: 'coordinator', status: 'idle', executionStatus: 'idle', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: 'oc_c',
    }),
  };
  const soleWorker = {
    id: 'worker-sole-1',
    projectId: 'proj-1',
    role: 'worker',
    title: '主执行者',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-sole',
    threadBackend: 'agy',
    threadNode: 'neo',
    turnId: 'turn-sole',
    chatId: null,
    updatedAt: 1200,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };
  const soleBiz = {
    id: 'biz-sole',
    projectId: 'proj-1',
    title: '[Bug] FFT 指数窗输出异常',
    version: 1,
    source: { kind: 'issue', repository: 'org/opentest', number: 1226, title: 'FFT 异常', url: 'https://github.com/org/opentest/issues/1226' },
    lifecycle: { kind: 'active', summary: 'running', at: 1000, authorTaskId: coord.id },
    owner: { taskId: coord.id, title: coord.title },
    project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
    workers: [soleWorker],
    openDecisions: [],
    rollup: deriveBusinessRollup({ kind: 'active', summary: 'running', at: 1000, authorTaskId: coord.id }, [soleWorker.operational]),
    updatedAt: 1200,
  };

  const context = createContext({
    document: {
      documentElement: docRoot,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      querySelectorAll: () => new MockNodeList<DomEl>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource { constructor(url: string) { super(url, streams); } },
    fetch: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true, status: 200,
          json: async () => ({
            interactive: true, now: 2000, dataDir: '/data', runtime: null,
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: coord.id, members: [], tasks: [coord, soleWorker] }],
            tasks: [coord, soleWorker], businessTasks: [soleBiz], unassociatedWorkers: [], decisions: [], diagnostics: [],
          }),
        };
      }
      if (url === '/api/business-tasks/biz-sole') {
        return {
          ok: true, status: 200,
          json: async () => ({
            businessTask: soleBiz, coordinator: coord, workers: [soleWorker], decisions: [], cursor: 'ep:1',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [
              { id: 'exec:sole:1', kind: 'execution', actorId: soleWorker.id, actorTitle: soleWorker.title, actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: '正在排查指数窗系数', turnId: 'turn-sole', createdAt: 1190, seq: 1 },
            ],
          }),
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          task: coord, threadId: 'thr-c', cursor: 'ep:1', history: { kind: 'available' },
          timeline: [], inputs: [], outputs: [], messages: [], decisions: [], diagnostics: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const sidebar = getEl('sidebar-list');
  const bizRow = sidebar.descendants().find(el => el.dataset.selectBusiness === 'biz-sole');
  assert.ok(bizRow);
  assert.equal(sidebar.descendants().find(el => el.dataset.businessWorkersFor === 'biz-sole'), undefined);
  assert.equal(sidebar.descendants().find(el => el.dataset.selectBusinessWorker === 'worker-sole-1'), undefined);

  const inlineBadge = bizRow.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(inlineBadge?.textContent, 'neo');
  assert.equal(inlineBadge?.classList.contains('node-badge-remote'), true);
  assert.equal(bizRow.descendants().find(el => el.classList.contains('nav-meta-left'))?.textContent, '#1226');
  assert.equal(bizRow.descendants().find(el => el.classList.contains('nav-meta-right'))?.textContent, '推进中');

  bizRow.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(bizRow.classList.contains('selected'), true);

  const soleWorkerTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'worker-sole-1');
  assert.ok(soleWorkerTab);
  soleWorkerTab.click();

  assert.equal(bizRow.classList.contains('selected'), true);
  assert.equal(bizRow.classList.contains('selected-parent'), false);
  assert.equal(getEl('tb-node-badge').hidden, false);
  assert.equal(getEl('tb-node-badge').textContent, 'neo');
  assert.equal(getEl('composer-target-pill').textContent, '直发 主执行者');
});

test('workbench sidebar and business view do not keep terminated failed predecessors in urgent/failed state after successor handoff', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string): DomEl => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const streams: FakeEventSource[] = [];

  const coord = {
    id: 'coord-1',
    projectId: 'proj-1',
    role: 'coordinator',
    title: '项目协调者',
    status: 'idle',
    executionStatus: 'idle',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-c',
    chatId: 'oc_c',
    updatedAt: 1000,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    operational: deriveActorOperational({
      role: 'coordinator', status: 'idle', executionStatus: 'idle', formalCompletion: 'open',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: 'oc_c',
    }),
  };
  const terminatedPredecessor = {
    id: 'e855f437-13b0-4377-a808-9c8b39b123bc',
    projectId: 'proj-1',
    role: 'worker',
    title: 'Worker #1',
    status: 'failed',
    executionStatus: 'unknown',
    lifecycle: { kind: 'completed', outcome: 'terminated', summary: '旧执行者失败，改派接力' },
    formalCompletion: 'terminated',
    reason: 'thread 操作结果不确定，需核对原资源后恢复，未重复创建',
    recovery: { attempts: 0, lastError: null },
    threadId: 'thr-w1',
    threadBackend: 'codex',
    threadNode: 'local',
    chatId: null,
    updatedAt: 1100,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'codex', node: 'local', model: 'gpt-5', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker', status: 'failed', executionStatus: 'unknown', formalCompletion: 'terminated',
      reason: 'thread 操作结果不确定，需核对原资源后恢复，未重复创建', requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };
  const deliveredSuccessor = {
    id: '676e261c-d6ef-4f32-a9db-9d2ec3071fee',
    projectId: 'proj-1',
    role: 'worker',
    title: 'Worker #2',
    status: 'idle',
    executionStatus: 'completed',
    lifecycle: { kind: 'completed', outcome: 'delivered', summary: '已完成交付' },
    formalCompletion: 'delivered',
    reason: null,
    recovery: { attempts: 0, lastError: null },
    threadId: 'thr-w2',
    threadBackend: 'codex',
    threadNode: 'local',
    chatId: null,
    updatedAt: 1200,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    execution: { backend: 'codex', node: 'local', model: 'gpt-5', reasoningEffort: 'high' },
    operational: deriveActorOperational({
      role: 'worker', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered',
      reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    }),
  };
  const activeHandoffBiz = {
    id: 'biz:7bfb4314',
    projectId: 'proj-1',
    title: '多执行者接力业务任务',
    version: 1,
    source: { kind: 'manual', text: '多执行者接力业务任务', createdAt: 900, senderId: 'owner' },
    lifecycle: { kind: 'active', summary: 'active', at: 1000, authorTaskId: coord.id },
    owner: { taskId: coord.id, title: coord.title },
    project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
    workers: [terminatedPredecessor, deliveredSuccessor],
    openDecisions: [],
    rollup: deriveBusinessRollup(
      { kind: 'active', summary: 'active', at: 1000, authorTaskId: coord.id },
      [terminatedPredecessor.operational, deliveredSuccessor.operational],
    ),
    updatedAt: 1200,
  };

  const context = createContext({
    document: {
      documentElement: docRoot,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      querySelectorAll: () => new MockNodeList<DomEl>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource { constructor(url: string) { super(url, streams); } },
    fetch: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true, status: 200,
          json: async () => ({
            interactive: true, now: 2000, dataDir: '/data', runtime: null,
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: coord.id, members: [], tasks: [coord, terminatedPredecessor, deliveredSuccessor] }],
            tasks: [coord, terminatedPredecessor, deliveredSuccessor],
            businessTasks: [activeHandoffBiz],
            unassociatedWorkers: [], decisions: [], diagnostics: [],
          }),
        };
      }
      if (url === '/api/business-tasks/biz%3A7bfb4314') {
        return {
          ok: true, status: 200,
          json: async () => ({
            businessTask: activeHandoffBiz,
            coordinator: coord,
            workers: [terminatedPredecessor, deliveredSuccessor],
            decisions: [],
            cursor: 'ep:1',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [],
          }),
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          task: coord, threadId: 'thr-c', cursor: 'ep:1', history: { kind: 'available' },
          timeline: [], inputs: [], outputs: [], messages: [], decisions: [], diagnostics: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const sidebar = getEl('sidebar-list');
  assert.equal(sidebar.descendants().find(el => el.id === 'nav-group-urgent'), undefined);
  const idleGroup = sidebar.descendants().find(el => el.id === 'nav-group-idle');
  assert.ok(idleGroup);
  const bizRow = idleGroup.descendants().find(el => el.dataset.selectBusiness === 'biz:7bfb4314');
  assert.ok(bizRow);
  assert.equal(bizRow.descendants().find(el => el.classList.contains('nav-meta-right'))?.textContent, '待验收归档');

  assert.equal(idleGroup.descendants().find(el => el.dataset.selectBusinessWorker), undefined, 'sidebar hides worker subrows for multi-worker handoff tasks');
  const bizNodeBadge = bizRow.descendants().find(el => el.classList.contains('node-badge'));
  assert.equal(bizNodeBadge?.textContent, '本机');

  bizRow.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const tab1 = getEl('scope-tabs').descendants().find(el => el.dataset.scope === terminatedPredecessor.id);
  const tab2 = getEl('scope-tabs').descendants().find(el => el.dataset.scope === deliveredSuccessor.id);
  assert.ok(tab1 && tab2);
  assert.equal(tab1.descendants().find(el => el.classList.contains('scope-tab-meta'))?.textContent, '已终止');
  assert.equal(tab2.descendants().find(el => el.classList.contains('scope-tab-meta'))?.textContent, '已交付');

  const gatesAll = getEl('output').descendants().filter(el => el.classList.contains('kind-barrier'));
  assert.equal(gatesAll.length, 0, 'business aggregate view should not render failure recovery gate for terminated predecessor');

  tab1.click();
  await new Promise<void>(resolve => setImmediate(resolve));
  const gatesSub1 = getEl('output').descendants().filter(el => el.classList.contains('kind-barrier'));
  assert.equal(gatesSub1.length, 1, 'direct sub-worker view retains manual recovery gate when underlying status is failed');
});

test('business task view ignores coordinator and foreign-worker SSE execution events and aligns all-scope execution identity', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string): DomEl => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      if (id === 'mirror-chk') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const streams: FakeEventSource[] = [];

  const coord = {
    id: 'coord-1',
    projectId: 'proj-1',
    role: 'coordinator',
    title: '项目协调者',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-c',
    threadBackend: 'agy',
    threadNode: 'local',
    execution: null,
    chatId: 'oc_c',
    pendingRequests: [],
    uncertainBarrierCount: 0,
    updatedAt: 1300,
    operational: { status: 'running', subLabel: '推进中', rank: 4, note: '' },
  };
  const soleWorker = {
    id: 'worker-1133',
    projectId: 'proj-1',
    role: 'worker',
    title: 'CAN 限值判定修复',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-1133',
    threadBackend: 'agy',
    threadNode: 'neo',
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
    chatId: null,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    updatedAt: 1290,
    operational: { status: 'running', subLabel: '推进中', rank: 4, note: '' },
  };
  const otherWorker = {
    id: 'worker-1243',
    projectId: 'proj-1',
    role: 'worker',
    title: '另一任务的 Worker',
    status: 'running',
    executionStatus: 'running',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-1243',
    threadBackend: 'codex',
    threadNode: 'local',
    execution: { backend: 'codex', node: 'local', model: 'gpt-5', reasoningEffort: 'medium' },
    chatId: null,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    updatedAt: 1280,
    operational: { status: 'running', subLabel: '推进中', rank: 4, note: '' },
  };
  const multiWorker2 = {
    id: 'worker-1243-b',
    projectId: 'proj-1',
    role: 'worker',
    title: '第二执行者',
    status: 'idle',
    executionStatus: 'completed',
    lifecycle: { kind: 'open' },
    formalCompletion: 'open',
    threadId: 'thr-1243-b',
    threadBackend: 'agy',
    threadNode: 'neo',
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
    chatId: null,
    pendingRequests: [],
    uncertainBarrierCount: 0,
    updatedAt: 1270,
    operational: { status: 'idle', subLabel: '待命', rank: 2, note: '' },
  };
  const bizSingle = {
    id: 'biz-1133',
    projectId: 'proj-1',
    projectName: 'OpenTest',
    title: '[Bug][实时监视] CAN Value 限值判定',
    version: 3,
    lifecycle: { kind: 'active' },
    source: { kind: 'issue', provider: 'github', number: 1133, title: '[Bug][实时监视] CAN Value 限值判定', url: 'https://example.com/1133' },
    owner: { taskId: coord.id, title: coord.title },
    workers: [soleWorker],
    openDecisions: [],
    rollup: { status: 'running', subLabel: '1 运行中', rank: 4, counts: { running: 1, attention: 0, failed: 0, idle: 0, completed: 0, total: 1 } },
    updatedAt: 1295,
  };
  const bizMulti = {
    id: 'biz-1243',
    projectId: 'proj-1',
    projectName: 'OpenTest',
    title: '[Bug] 多 Worker 协作任务',
    version: 5,
    lifecycle: { kind: 'active' },
    source: { kind: 'issue', provider: 'github', number: 1243, title: '[Bug] 多 Worker 协作任务', url: 'https://example.com/1243' },
    owner: { taskId: coord.id, title: coord.title },
    workers: [otherWorker, multiWorker2],
    openDecisions: [],
    rollup: { status: 'running', subLabel: '1 运行中', rank: 4, counts: { running: 1, attention: 0, failed: 0, idle: 1, completed: 0, total: 2 } },
    updatedAt: 1285,
  };

  const context = createContext({
    console, URL, Map, Set, Date, Math, Number, String, Boolean, Array, Object, JSON, RegExp, Promise, Error,
    setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    document: {
      documentElement: docRoot,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      querySelectorAll: () => new MockNodeList<DomEl>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class extends FakeEventSource { constructor(url: string) { super(url, streams); } },
    fetch: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true, status: 200,
          json: async () => ({
            interactive: true, now: 2000, dataDir: '/data', runtime: null,
            projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: coord.id, members: [], tasks: [coord, soleWorker, otherWorker, multiWorker2] }],
            tasks: [coord, soleWorker, otherWorker, multiWorker2],
            businessTasks: [bizSingle, bizMulti],
            unassociatedWorkers: [], decisions: [], diagnostics: [],
          }),
        };
      }
      if (url === '/api/business-tasks/biz-1133') {
        return {
          ok: true, status: 200,
          json: async () => ({
            businessTask: bizSingle,
            coordinator: coord,
            workers: [soleWorker],
            decisions: [],
            cursor: 'ep:1',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [
              { id: 'msg:coord-to-1133', kind: 'agent_message', actorId: coord.id, actorTitle: coord.title, actorRole: 'coordinator', type: 'INPUT', eventKind: 'agent_message', label: '协作消息', text: '请联合返修 #1133', turnId: null, createdAt: 1100, seq: 1, meta: { fromActorId: coord.id, fromActorTitle: coord.title, toActorId: soleWorker.id, toActorTitle: soleWorker.title, status: 'completed', disposition: 'delivered' } },
              { id: 'exec:1133:1', kind: 'execution', actorId: soleWorker.id, actorTitle: soleWorker.title, actorRole: 'worker', type: 'NARRATIVE', eventKind: 'agent_message', label: 'Agent', text: 'crydaq-service 关联回归测试通过', turnId: 'turn-1133', createdAt: 1150, seq: 2 },
            ],
          }),
        };
      }
      if (url === '/api/business-tasks/biz-1243') {
        return {
          ok: true, status: 200,
          json: async () => ({
            businessTask: bizMulti,
            coordinator: coord,
            workers: [otherWorker, multiWorker2],
            decisions: [],
            cursor: 'ep:2',
            deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
            timeline: [],
          }),
        };
      }
      return {
        ok: true, status: 200,
        json: async () => ({
          task: coord, threadId: 'thr-c', cursor: 'ep:1', history: { kind: 'available' },
          timeline: [], inputs: [], outputs: [], messages: [], decisions: [], diagnostics: [],
          deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  await runInContext('selectBusinessTask("biz-1133")', context);
  const bizStream = streams.at(-1)!;
  assert.match(bizStream.url, /\/api\/events\?businessTaskId=biz-1133/);
  bizStream.open();

  assert.equal(getEl('scope-identity').textContent, 'agy@neo · gemini-4-neon (high)', 'single-worker all scope shows the worker execution identity');
  assert.match(getEl('scope-identity').title, /neo \(远端主机\) · 实际会话/);

  // Simulate leaked coordinator global execution event and foreign worker event on the business SSE stream.
  await runInContext('followingBottom = false; unreadCount = 0; updateFollowUI();', context);
  bizStream.emit('execution', {
    taskId: coord.id,
    threadId: 'thr-c',
    key: 'coord-leak-1',
    turnId: 'turn-c-1243',
    kind: 'agent_message',
    label: 'Agent',
    text: '已落实工作台拍板 wait-colleague-fix-1243',
    createdAt: 1200,
    seq: 10,
  });
  bizStream.emit('execution', {
    taskId: otherWorker.id,
    threadId: 'thr-1243',
    key: 'foreign-leak-1',
    turnId: 'turn-1243',
    kind: 'agent_message',
    label: 'Agent',
    text: '外任务 Worker 私有输出',
    createdAt: 1205,
    seq: 11,
  });
  assert.equal(getEl('jump-count').hidden, true, 'ignored coordinator and foreign-worker events must not increment unread count');
  bizStream.emit('execution', {
    taskId: soleWorker.id,
    threadId: 'thr-1133',
    key: 'worker-1133-live',
    turnId: 'turn-1133',
    kind: 'agent_message',
    label: 'Agent',
    text: 'fix-main-1133-1255 回归门禁通过',
    createdAt: 1210,
    seq: 12,
  });
  assert.equal(getEl('jump-count').textContent, '+1');

  const allText = getEl('output').innerText;
  assert.match(allText, /请联合返修 #1133/);
  assert.match(allText, /crydaq-service 关联回归测试通过/);
  assert.match(allText, /fix-main-1133-1255 回归门禁通过/);
  assert.doesNotMatch(allText, /wait-colleague-fix-1243/, 'coordinator global execution output must not appear in business all scope');
  assert.doesNotMatch(allText, /外任务 Worker 私有输出/, 'foreign worker execution output must not appear in business all scope');
  assert.equal(getEl('event-count').textContent, '3 条事件');

  // Coordinator tab retains directed collaboration messages without leaked execution output, and shows coordinator identity.
  const coordTab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === 'coordinator')!;
  coordTab.click();
  assert.equal(getEl('scope-identity').textContent, 'agy');
  assert.match(getEl('output').innerText, /请联合返修 #1133/);
  assert.doesNotMatch(getEl('output').innerText, /wait-colleague-fix-1243/);
  assert.equal(getEl('event-count').textContent, '1 条事件');

  // Multi-worker business task shows version/worker summary in all scope instead of coordinator identity.
  await runInContext('selectBusinessTask("biz-1243")', context);
  assert.equal(getEl('scope-identity').textContent, 'v5 · 2 workers');
  const w1Tab = getEl('scope-tabs').descendants().find(el => el.dataset.scope === otherWorker.id)!;
  w1Tab.click();
  assert.equal(getEl('scope-identity').textContent, 'codex · gpt-5 (medium)');
});
