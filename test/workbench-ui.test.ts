import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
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

function createHarness(options: {
  interactive?: boolean;
  decisionConflict409?: boolean;
}) {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id.includes('input') || id.includes('text') ? 'textarea' : (id.includes('mirror') || id.includes('interrupt') ? 'input' : 'div'));
      el.id = id;
      if (id === 'dispatch-mirror') el.checked = true;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const docListeners = new Map<string, ((ev: unknown) => void)[]>();

  let barrierBlocked = true;
  let decisionOpen = true;
  let bizLifecycle: { kind: 'active'; summary: string; at: number; authorTaskId: string } | { kind: 'historical'; outcome: 'delivered' | 'terminated'; summary: string; at: number; authorTaskId: string } = {
    kind: 'active',
    summary: '完成 RT60 断连回归修复',
    at: 1000,
    authorTaskId: 'coord-1',
  };
  let bizVersion = 4;

  const buildBizDetail = () => ({
    businessTask: {
      id: 'biz-acc',
      projectId: 'proj-1',
      title: '完成 RT60 断连回归修复',
      version: bizVersion,
      source: { kind: 'issue', issueId: 'gh:842', repository: 'org/opentest', number: 842, url: 'https://github.com/org/opentest/issues/842', title: '完成 RT60 断连回归修复' },
      lifecycle: bizLifecycle,
      owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      supervisory: bizLifecycle.kind === 'historical'
        ? { status: 'archived', subStatus: bizLifecycle.outcome, subLabel: bizLifecycle.outcome === 'delivered' ? '已交付' : '已终止', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: bizLifecycle.at, detail: bizLifecycle.summary }
        : { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '等待协调者收口', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 3000, detail: '全部子执行者已完工，等待协调者汇总或收口' },
      decisionSummary: bizLifecycle.kind === 'historical'
        ? { text: (bizLifecycle.outcome === 'delivered' ? '已交付：' : '已终止：') + bizLifecycle.summary, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: bizLifecycle.at }
        : { text: '已通过全部回归测试（含 1 项交付引用）', sourceKind: 'completion', sourceLabel: '已完工待收口', updatedAt: 3000 },
      updatedAt: 3000,
    },
    coordinator: {
      id: 'coord-1',
      role: 'coordinator',
      title: 'OpenTest 协调者',
      chatId: 'oc_1',
      status: 'idle',
      executionStatus: 'idle',
    },
    workers: [
      {
        id: 'w-done',
        role: 'worker',
        title: '后端修复',
        displayTitle: '后端修复',
        status: 'idle',
        executionStatus: 'completed',
        updatedAt: 3000,
        supervisory: { status: 'archived', subStatus: 'delivered', subLabel: '已交付', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 3000, detail: null },
        completion: {
          kind: 'completed',
          outcome: 'delivered',
          summary: '已通过全部回归测试',
          deliveryReferences: ['https://github.com/org/opentest/pull/843'],
          at: 3000,
        },
      },
    ],
    decisions: [],
    milestones: [],
    taskRecords: [],
    directChats: {},
    deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
    cursor: 'ep:1',
    timeline: [],
  });

  const buildSnapshot = () => {
    const items: unknown[] = [];
    if (decisionOpen) {
      items.push({
        id: 'coord:decision:dec-1', kind: 'coordinator_item', projectId: 'proj-1', projectName: 'OpenTest',
        businessTaskId: null, actorId: 'coord-1', coordinatorTaskId: 'coord-1',
        title: '是否合并 PR #110 到主干？', sourceLabel: '项目协调者', sourceUrl: null, version: null,
        supervisory: { status: 'needs_decision', subStatus: 'decision', subLabel: '项目待拍板', rank: 5, tone: 'warn', requiresTriage: true, agingSinceAt: 1000, detail: '是否合并 PR #110' },
        decisionSummary: { text: '待确认：是否合并 PR #110 到主干？', sourceKind: 'decision', sourceLabel: '未决待拍板', updatedAt: 1000 },
        node: 'local', backend: 'codex', model: null, planProgress: null, workersCount: 0, activeWorkerCount: 0, openDecisionCount: 1, updatedAt: 1000,
        inlineAction: {
          kind: 'decision', decisionId: 'dec-1', projectId: 'proj-1', businessTaskId: null, coordinatorTaskId: 'coord-1',
          title: '是否合并 PR #110 到主干？', summary: '背景：CI 全绿，风险可控。',
          options: [{ id: 'merge', label: '立即合并', recommended: true }, { id: 'hold', label: '暂缓合并' }],
          createdAt: 1000, feishuBound: true,
        },
      });
    }
    if (barrierBlocked) {
      items.push({
        id: 'worker:w-barrier', kind: 'standalone_worker', projectId: 'proj-1', projectName: 'OpenTest',
        businessTaskId: null, actorId: 'w-barrier', coordinatorTaskId: 'coord-1',
        title: '修复 USB 重连异常', sourceLabel: '派单', sourceUrl: null, version: null,
        supervisory: { status: 'blocked', subStatus: 'uncertain_barrier', subLabel: '投递屏障', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: 2000, detail: '2 条未确认投递屏障' },
        decisionSummary: { text: '存在 2 条未确认投递屏障', sourceKind: 'barrier', sourceLabel: '投递屏障阻塞', updatedAt: 2000 },
        node: 'win-qa', backend: 'agy', model: 'gemini', planProgress: null, workersCount: 1, activeWorkerCount: 0, openDecisionCount: 0, updatedAt: 2000,
        inlineAction: {
          kind: 'incident', subKind: 'uncertain_barrier', actorId: 'w-barrier', actorTitle: '修复 USB 重连异常',
          coordinatorTaskId: 'coord-1', projectId: 'proj-1', businessTaskId: null, status: 'idle', executionStatus: 'idle',
          barrierCount: 2, recoveryAttempts: 0, detail: '2 条未确认投递屏障', stuckTool: null, currentStepTitle: null, sinceAt: 2000,
        },
      });
    }
    const bizIsArchived = bizLifecycle.kind === 'historical';
    items.push({
      id: 'biz:biz-acc', kind: 'business_task', projectId: 'proj-1', projectName: 'OpenTest',
      businessTaskId: 'biz-acc', actorId: 'w-done', coordinatorTaskId: 'coord-1',
      title: '完成 RT60 断连回归修复', sourceLabel: 'GitHub #842', sourceUrl: 'https://github.com/org/opentest/issues/842', version: bizVersion,
      supervisory: bizLifecycle.kind === 'historical'
        ? { status: 'archived', subStatus: bizLifecycle.outcome, subLabel: bizLifecycle.outcome === 'delivered' ? '已交付' : '已终止', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: bizLifecycle.at, detail: bizLifecycle.summary }
        : { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '等待协调者收口', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 3000, detail: '全部子执行者已完工，等待协调者汇总或收口' },
      decisionSummary: bizLifecycle.kind === 'historical'
        ? { text: (bizLifecycle.outcome === 'delivered' ? '已交付：' : '已终止：') + bizLifecycle.summary, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: bizLifecycle.at }
        : { text: '已通过全部回归测试（含 1 项交付引用）', sourceKind: 'completion', sourceLabel: '已完工待收口', updatedAt: 3000 },
      node: 'local', backend: 'codex', model: 'gpt-5.4', planProgress: null, workersCount: 1, activeWorkerCount: 0, openDecisionCount: 0, updatedAt: 3000,
      inlineAction: null,
    });
    return {
      now: 10_000, interactive: options.interactive ?? true, dataDir: '/data',
      runtime: { pid: 10, status: 'running', lastSeenAt: 9_900, intervalMs: 2000 },
      projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
      tasks: [], businessTasks: [], unassociatedWorkers: [], decisions: [],
      supervisory: {
        counts: { needs_decision: decisionOpen ? 1 : 0, blocked: barrierBlocked ? 1 : 0, in_progress: 0, queued_waiting: bizIsArchived ? 0 : 1, archived: bizIsArchived ? 1 : 0 },
        items,
        coordinators: [{
          projectId: 'proj-1', projectName: 'OpenTest', coordinatorTaskId: 'coord-1', title: 'OpenTest 协调者',
          chatId: 'oc_1', feishuBound: true, sessionGeneration: 3, sessionTurnCount: 12,
          supervisory: { status: 'queued_waiting', subStatus: 'waiting_input', subLabel: '运行等待', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
          decisionSummary: { text: '运行正常', sourceKind: 'fallback', sourceLabel: '状态摘要', updatedAt: 9_000 },
          openDecisionCount: decisionOpen ? 1 : 0, pendingApprovalCount: 0, updatedAt: 9_000,
        }],
        workerSlots: [{ routeKey: 'agy@win-qa', limit: 2, runningTaskIds: ['w-1'], reservedTaskIds: [], queued: [{ taskId: 'w-q', routeKey: 'agy@win-qa', priority: 'normal', queuedAt: 8_000, activeCount: 1, limit: 2 }] }],
        recentReceipts: [],
      },
    };
  };

  const context = createContext({
    localStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); } },
    document: {
      documentElement: docRoot,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      addEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(name) ?? [];
        list.push(fn);
        docListeners.set(name, list);
      },
      activeElement: null,
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        posts.push({ url, body });
        if (url.includes('/decisions/dec-1/respond')) {
          if (options.decisionConflict409) {
            return {
              ok: false, status: 409, headers: new Map(),
              json: async () => ({
                error: 'Decision is already closed',
                decision: { id: 'dec-1', status: 'resolved', resolution: { kind: 'resolved', channel: 'feishu', selectedOptionLabel: '立即合并', note: '已在飞书确认' } },
              }),
            };
          }
          decisionOpen = false;
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true, status: 'delivered', mirrored: true }) };
        }
        if (url.includes('/tasks/w-barrier/control')) {
          barrierBlocked = false;
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true }) };
        }
        if (url.includes('/business-tasks/biz-acc/lifecycle')) {
          const nextLifecycle = body.lifecycle as { kind: 'active' | 'historical'; outcome?: 'delivered' | 'terminated'; summary: string };
          bizVersion += 1;
          bizLifecycle = nextLifecycle.kind === 'active'
            ? { kind: 'active', summary: nextLifecycle.summary, at: 9_950, authorTaskId: 'coord-1' }
            : { kind: 'historical', outcome: nextLifecycle.outcome ?? 'delivered', summary: nextLifecycle.summary, at: 9_950, authorTaskId: 'coord-1' };
          return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true, mirrored: Boolean(body.mirrorToFeishu) }) };
        }
        return { ok: true, status: 200, headers: new Map(), json: async () => ({ ok: true, status: 'delivered', mirrored: true }) };
      }
      if (url.startsWith('/api/business-tasks/biz-acc')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => buildBizDetail() };
      }
      return { ok: true, status: 200, headers: new Map(), json: async () => buildSnapshot() };
    },
    URLSearchParams, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
  });

  runInContext(dashboardScript, context);
  return { getEl, docRoot, posts, storage, docListeners };
}

test('v3 workbench handles inline barrier release, acceptance lifecycle, dispatch modal, coordinator/slots modal, cmdk, and 3-theme cycle', async () => {
  assert.doesNotMatch(dashboardScript, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/);
  assert.match(dashboardCss, /\[data-theme="dark"\]/);
  assert.match(dashboardCss, /\[data-theme="graphite"\]/);
  assert.match(dashboardCss, /\[data-theme="light"\]/);

  const h = createHarness({ interactive: true });
  await flush();

  const kpiCards = h.getEl('kpi-strip').descendants().filter(el => el.classList.contains('kpi-card'));
  assert.equal(kpiCards.length, 5, 'KPI strip renders exactly 5 orthogonal states');
  assert.equal(kpiCards.some(el => el.dataset.status === 'pending_acceptance'), false);
  assert.match(h.getEl('rapid-clear-btn').textContent, /\(2\)/, 'only decision + barrier count toward rapid-clear, not awaiting_coordinator');

  h.getEl('view-board-btn').click();
  assert.equal(h.getEl('board-host').descendants().filter(el => el.classList.contains('board-col')).length, 4);
  h.getEl('view-list-btn').click();

  // 1. Theme toggle cycles dark -> graphite -> light -> dark
  assert.equal(h.docRoot.getAttribute('data-theme'), 'dark');
  h.getEl('theme-btn').click();
  assert.equal(h.docRoot.getAttribute('data-theme'), 'graphite');
  h.getEl('theme-btn').click();
  assert.equal(h.docRoot.getAttribute('data-theme'), 'light');
  h.getEl('theme-btn').click();
  assert.equal(h.docRoot.getAttribute('data-theme'), 'dark');

  // 2. Inline barrier release
  const barrierRow = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'worker:w-barrier')!.descendants().find(el => el.classList.contains('m-row'))!;
  barrierRow.click();
  const relBtn = h.getEl('board-host').descendants().find(el => el.tagName === 'button' && el.textContent === '释放投递屏障')!;
  assert.ok(relBtn);
  relBtn.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/tasks/w-barrier/control');
  assert.equal(h.posts.at(-1)?.body.action, 'release_uncertain');

  const accRow = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-acc')!.descendants().find(el => el.classList.contains('m-row'))!;
  accRow.click();
  await flush();
  assert.equal(h.getEl('board-host').descendants().some(el => el.classList.contains('kind-acceptance')), false);
  const drBody = h.getEl('dr-body');
  assert.equal(drBody.descendants().some(el => el.classList.contains('kind-acceptance')), false);
  const archiveDet = drBody.descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  assert.ok(archiveDet);
  assert.equal(archiveDet.open, false, 'manual archive disclosure is collapsed by default');
  assert.match(archiveDet.textContent, /手动结单归档 \/ 终止…/);
  assert.match(archiveDet.textContent, /不会自动合入 PR 或关闭外部 Issue/);
  const delivBtn = archiveDet.descendants().find(el => el.tagName === 'button' && el.textContent === '确认交付归档')!;
  assert.ok(delivBtn);
  delivBtn.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-acc/lifecycle');
  assert.equal(h.posts.at(-1)?.body.expectedVersion, 4);
  assert.deepEqual(h.posts.at(-1)?.body.lifecycle, { kind: 'historical', outcome: 'delivered', summary: '已通过全部回归测试' });

  const reopenDet = h.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  assert.ok(reopenDet);
  assert.equal(reopenDet.open, false);
  assert.match(reopenDet.textContent, /重新激活此业务任务…/);
  const reopenBtn = reopenDet.descendants().find(el => el.tagName === 'button' && el.textContent === '重新激活')!;
  reopenBtn.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-acc/lifecycle');
  assert.equal(h.posts.at(-1)?.body.expectedVersion, 5);
  assert.deepEqual(h.posts.at(-1)?.body.lifecycle, { kind: 'active', summary: '工作台手动重新激活' });

  const termBtn = h.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!.descendants().find(el => el.tagName === 'button' && el.textContent === '终止归档')!;
  termBtn.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-acc/lifecycle');
  assert.equal(h.posts.at(-1)?.body.expectedVersion, 6);
  assert.equal((h.posts.at(-1)?.body.lifecycle as { outcome?: string }).outcome, 'terminated');
  h.getEl('drawer-close-btn')?.click();

  // 4. Coordinator & Worker slots modal displays coordinator generation and slot load
  h.getEl('open-coord-btn').click();
  assert.equal(h.getEl('coord-modal').hidden, false);
  assert.match(h.getEl('coord-modal-body').textContent, /Gen 3/);
  assert.match(h.getEl('coord-modal-body').textContent, /agy@win-qa/);
  assert.match(h.getEl('coord-modal-body').textContent, /排队 1/);
  h.getEl('coord-close-btn').click();
  assert.equal(h.getEl('coord-modal').hidden, true);

  // 5. Dispatch modal posts to /api/projects/proj-1/messages
  h.getEl('open-dispatch-btn').click();
  assert.equal(h.getEl('dispatch-modal').hidden, false);
  h.getEl('dispatch-text').value = '排查远端节点日志';
  h.getEl('dispatch-submit-btn').click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/projects/proj-1/messages');
  assert.equal(h.posts.at(-1)?.body.text, '排查远端节点日志');
  assert.equal(h.getEl('dispatch-modal').hidden, true);

  // 6. Cmd+K opens command palette and Escape closes it
  for (const fn of h.docListeners.get('keydown') ?? []) fn({ metaKey: true, key: 'k', preventDefault() {} });
  assert.equal(h.getEl('cmdk-modal').hidden, false);
  for (const fn of h.docListeners.get('keydown') ?? []) fn({ key: 'Escape' });
  assert.equal(h.getEl('cmdk-modal').hidden, true);
});

test('v3 workbench handles 409 Feishu decision conflict with inline convergence and disables writes in read-only mode', async () => {
  const h = createHarness({ interactive: true, decisionConflict409: true });
  await flush();

  const decRow = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'coord:decision:dec-1')!.descendants().find(el => el.classList.contains('m-row'))!;
  decRow.click();
  const confirmBtn = h.getEl('board-host').descendants().find(el => el.tagName === 'button' && el.textContent === '确认拍板')!;
  confirmBtn.click();
  await flush();
  assert.match(h.getEl('board-host').textContent, /已在外部端闭环/);
  assert.match(h.getEl('board-host').textContent, /已在飞书确认/);

  // Read-only mode disables dispatch button and inline write buttons
  const ro = createHarness({ interactive: false });
  await flush();
  assert.equal(ro.getEl('mode-badge').textContent, '只读模式');
  assert.equal(ro.getEl('open-dispatch-btn').disabled, true);
  const roRow = ro.getEl('board-host').descendants().find(el => el.dataset.itemId === 'coord:decision:dec-1')!.descendants().find(el => el.classList.contains('m-row'))!;
  roRow.click();
  const roConfirm = ro.getEl('board-host').descendants().find(el => el.tagName === 'button' && el.textContent === '确认拍板')!;
  assert.equal(roConfirm.disabled, true);
});
