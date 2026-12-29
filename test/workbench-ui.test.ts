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
  let bizState: {
    declaredStatus: 'open' | 'waiting' | 'blocked' | 'closed';
    closureOutcome: 'delivered' | 'handed_off' | 'not_needed' | 'abandoned' | null;
    summary: string;
    at: number;
  } = {
    declaredStatus: 'open',
    closureOutcome: null,
    summary: '',
    at: 1000,
  };
  let bizVersion = 4;
  const outcomeLabel = (outcome: 'delivered' | 'handed_off' | 'not_needed' | 'abandoned' | null) =>
    outcome === 'handed_off' ? '已转交' : outcome === 'not_needed' ? '无需处理' : outcome === 'abandoned' ? '已放弃' : '已交付';

  const buildBizDetail = () => ({
    businessTask: {
      id: 'biz-acc',
      projectId: 'proj-1',
      title: '完成 RT60 断连回归修复',
      goal: '',
      version: bizVersion,
      source: { kind: 'issue', issueId: 'gh:842', repository: 'org/opentest', number: 842, url: 'https://github.com/org/opentest/issues/842', title: '完成 RT60 断连回归修复' },
      declaredStatus: bizState.declaredStatus,
      derivedSubStatus: bizState.declaredStatus === 'open' ? 'awaiting_coordinator' : null,
      closureOutcome: bizState.closureOutcome,
      statusNote: '',
      summary: bizState.summary,
      deliverables: [],
      issueIds: ['gh:842'],
      dependencies: [],
      statusUpdatedAt: bizState.at,
      statusAuthorTaskId: 'coord-1',
      owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      supervisory: bizState.declaredStatus === 'closed'
        ? { status: 'archived', subStatus: bizState.closureOutcome ?? 'delivered', subLabel: outcomeLabel(bizState.closureOutcome), rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: bizState.at, detail: bizState.summary }
        : { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '待协调者推进', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 3000, detail: '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务' },
      decisionSummary: bizState.declaredStatus === 'closed'
        ? { text: outcomeLabel(bizState.closureOutcome) + '：' + bizState.summary, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: bizState.at }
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
    const bizIsArchived = bizState.declaredStatus === 'closed';
    items.push({
      id: 'biz:biz-acc', kind: 'business_task', projectId: 'proj-1', projectName: 'OpenTest',
      businessTaskId: 'biz-acc', actorId: 'w-done', coordinatorTaskId: 'coord-1',
      title: '完成 RT60 断连回归修复', sourceLabel: 'GitHub #842', sourceUrl: 'https://github.com/org/opentest/issues/842', version: bizVersion,
      supervisory: bizState.declaredStatus === 'closed'
        ? { status: 'archived', subStatus: bizState.closureOutcome ?? 'delivered', subLabel: outcomeLabel(bizState.closureOutcome), rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: bizState.at, detail: bizState.summary }
        : { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '待协调者推进', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 3000, detail: '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务' },
      decisionSummary: bizState.declaredStatus === 'closed'
        ? { text: outcomeLabel(bizState.closureOutcome) + '：' + bizState.summary, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: bizState.at }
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
        workerSlots: {
          nodes: [{
            node: 'win-qa',
            limit: 2,
            runningTaskIds: ['w-1'],
            runningByProject: { 'proj-1': 1 },
            reservedTaskIds: [],
            suspendedTaskIds: [],
            queued: [{
              taskId: 'w-q',
              node: 'win-qa',
              candidateNodes: ['win-qa'],
              priority: 'normal',
              queuedAt: 8_000,
              nodeStatuses: [{ node: 'win-qa', activeCount: 1, limit: 2 }],
            }],
          }],
          sharedQueue: [],
        },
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
          const nextLifecycle = body.lifecycle as
            | { kind: 'close'; outcome: 'delivered' | 'handed_off' | 'not_needed' | 'abandoned'; summary: string }
            | { kind: 'reopen'; status?: 'open' | 'waiting' | 'blocked'; summary: string };
          bizVersion += 1;
          bizState = nextLifecycle.kind === 'reopen'
            ? { declaredStatus: nextLifecycle.status ?? 'open', closureOutcome: null, summary: nextLifecycle.summary, at: 9_950 }
            : { declaredStatus: 'closed', closureOutcome: nextLifecycle.outcome, summary: nextLifecycle.summary, at: 9_950 };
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
  assert.match(archiveDet.textContent, /手动结单归档…/);
  assert.match(archiveDet.textContent, /不会自动合入 PR 或关闭外部 Issue/);
  const outcomeButtons = archiveDet.descendants().filter(el => el.classList.contains('manual-outcome-btn'));
  assert.deepEqual(
    outcomeButtons.map(b => [b.dataset.closureOutcome, b.textContent]),
    [
      ['delivered', '已交付'],
      ['handed_off', '已转交'],
      ['not_needed', '无需处理'],
      ['abandoned', '已放弃'],
    ],
  );
  const delivBtn = archiveDet.descendants().find(el => el.tagName === 'button' && el.dataset.manualArchiveSubmit === 'close')!;
  assert.ok(delivBtn);
  assert.equal(delivBtn.textContent, '确认结单（已交付）');
  delivBtn.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-acc/lifecycle');
  assert.equal(h.posts.at(-1)?.body.expectedVersion, 4);
  assert.deepEqual(h.posts.at(-1)?.body.lifecycle, {
    kind: 'close',
    outcome: 'delivered',
    summary: '已通过全部回归测试',
    autoFinishWorkers: false,
  });

  const reopenDet = h.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  assert.ok(reopenDet);
  assert.equal(reopenDet.open, false);
  assert.match(reopenDet.textContent, /重新打开此业务任务…/);
  const reopenBtn = reopenDet.descendants().find(el => el.tagName === 'button' && el.dataset.manualArchiveSubmit === 'reopen')!;
  reopenBtn.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-acc/lifecycle');
  assert.equal(h.posts.at(-1)?.body.expectedVersion, 5);
  assert.deepEqual(h.posts.at(-1)?.body.lifecycle, { kind: 'reopen', status: 'open', summary: '工作台手动重新打开' });

  const reopenManualDet = h.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  reopenManualDet.descendants().find(el => el.dataset.closureOutcome === 'abandoned')!.click();
  const abandonSubmit = h.getEl('dr-body').descendants().find(el => el.dataset.manualArchiveSubmit === 'close')!;
  assert.equal(abandonSubmit.textContent, '确认结单（已放弃）');
  abandonSubmit.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-acc/lifecycle');
  assert.equal(h.posts.at(-1)?.body.expectedVersion, 6);
  assert.equal((h.posts.at(-1)?.body.lifecycle as { outcome?: string }).outcome, 'abandoned');
  h.getEl('drawer-close-btn')?.click();

  // 4. Coordinator & Worker slots modal displays coordinator generation and slot load
  h.getEl('open-coord-btn').click();
  assert.equal(h.getEl('coord-modal').hidden, false);
  assert.match(h.getEl('coord-modal-body').textContent, /Gen 3/);
  assert.match(h.getEl('coord-modal-body').textContent, /win-qa/);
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

test('v3 workbench displays all 4 closure outcome labels, waiting/blocked statusNote & dependencies, and muted superseded failed worker', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new DomEl('div'); el.id = id; elements.set(id, el); }
    return el;
  };

  const waitingBizDetail = {
    businessTask: {
      id: 'biz-waiting',
      projectId: 'proj-1',
      title: '上线后性能基准压测',
      goal: '',
      version: 2,
      source: { kind: 'manual', createdAt: 1000 },
      declaredStatus: 'waiting',
      derivedSubStatus: null,
      closureOutcome: null,
      statusNote: '等待前置索引改造合入主干后再执行压测',
      summary: '',
      deliverables: [],
      issueIds: [],
      dependencies: [
        { taskId: 'business:prereq-idx', title: '核心表联合索引改造', declaredStatus: 'open', satisfiedAt: null },
      ],
      statusUpdatedAt: 2000,
      statusAuthorTaskId: 'coord-1',
      owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      supervisory: { status: 'queued_waiting', subStatus: 'waiting', subLabel: '等待中', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 2000, detail: '等待前置索引改造合入主干后再执行压测' },
      decisionSummary: { text: '等待前置索引改造合入主干后再执行压测', sourceKind: 'waiting_condition', sourceLabel: '等待说明', updatedAt: 2000 },
      updatedAt: 2000,
    },
    coordinator: { id: 'coord-1', role: 'coordinator', title: 'OpenTest 协调者', status: 'idle', executionStatus: 'idle' },
    workers: [],
    decisions: [],
    milestones: [],
    taskRecords: [],
    directChats: {},
    deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
    cursor: 'ep:w',
    timeline: [],
  };

  const blockedBizDetail = {
    businessTask: {
      id: 'biz-blocked',
      projectId: 'proj-1',
      title: '排查生产慢查询快照',
      goal: '',
      version: 2,
      source: { kind: 'manual', createdAt: 1000 },
      declaredStatus: 'blocked',
      derivedSubStatus: null,
      closureOutcome: null,
      statusNote: '缺少预发只读数据库凭据，等待运维开通',
      summary: '',
      deliverables: [],
      issueIds: [],
      dependencies: [],
      statusUpdatedAt: 2500,
      statusAuthorTaskId: 'coord-1',
      owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      supervisory: { status: 'blocked', subStatus: 'declared_blocked', subLabel: '已阻塞', rank: 4, tone: 'err', requiresTriage: true, agingSinceAt: 2500, detail: '缺少预发只读数据库凭据，等待运维开通' },
      decisionSummary: { text: '缺少预发只读数据库凭据，等待运维开通', sourceKind: 'declared_blocked', sourceLabel: '阻塞说明', updatedAt: 2500 },
      updatedAt: 2500,
    },
    coordinator: { id: 'coord-1', role: 'coordinator', title: 'OpenTest 协调者', status: 'idle', executionStatus: 'idle' },
    workers: [],
    decisions: [],
    milestones: [],
    taskRecords: [],
    directChats: {},
    deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
    cursor: 'ep:b',
    timeline: [],
  };

  const supersededBizDetail = {
    businessTask: {
      id: 'biz-superseded',
      projectId: 'proj-1',
      title: '重试接管后的构建任务',
      goal: '',
      version: 2,
      source: { kind: 'manual', createdAt: 1000 },
      declaredStatus: 'open',
      derivedSubStatus: 'in_progress',
      closureOutcome: null,
      statusNote: '',
      summary: '新执行者已接管并推进中',
      deliverables: [],
      issueIds: [],
      dependencies: [],
      statusUpdatedAt: 3000,
      statusAuthorTaskId: 'coord-1',
      owner: { taskId: 'coord-1', title: 'OpenTest 协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      supervisory: { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
      decisionSummary: { text: '新执行者已接管并推进中', sourceKind: 'task_summary', sourceLabel: '任务摘要', updatedAt: 3000 },
      updatedAt: 3000,
    },
    coordinator: { id: 'coord-1', role: 'coordinator', title: 'OpenTest 协调者', status: 'idle', executionStatus: 'idle' },
    workers: [
      {
        id: 'w-old-failed',
        role: 'worker',
        title: '旧失败执行者',
        displayTitle: '首轮失败尝试',
        status: 'failed',
        executionStatus: 'failed',
        formalCompletion: 'superseded',
        completion: { kind: 'completed', outcome: 'superseded', summary: '已被新执行者替代', deliveryReferences: [], at: 2000, supersededByTaskId: 'w-new-run' },
        updatedAt: 2000,
        supervisory: { status: 'archived', subStatus: 'superseded', subLabel: '已被替代', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 2000, detail: null },
      },
      {
        id: 'w-new-run',
        role: 'worker',
        title: '新接管执行者',
        displayTitle: '继任构建执行者',
        status: 'running',
        executionStatus: 'running',
        formalCompletion: 'active',
        completion: { kind: 'active' },
        updatedAt: 3000,
        supervisory: { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
      },
    ],
    decisions: [],
    milestones: [],
    taskRecords: [],
    directChats: {},
    deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
    cursor: 'ep:s',
    timeline: [],
  };

  const closedOutcomes = [
    ['biz-c-deliv', 'delivered', '已交付', '功能已上线'],
    ['biz-c-handoff', 'handed_off', '已转交', '已移交基础架构组'],
    ['biz-c-notneeded', 'not_needed', '无需处理', '重复需求关闭'],
    ['biz-c-abandon', 'abandoned', '已放弃', '方案取消'],
  ] as const;

  const snapshotPayload = {
    now: 10_000,
    interactive: true,
    dataDir: '/data',
    runtime: { pid: 10, status: 'running', lastSeenAt: 9_900, intervalMs: 2000 },
    projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
    tasks: [],
    businessTasks: [],
    unassociatedWorkers: [],
    decisions: [],
    supervisory: {
      counts: { needs_decision: 0, blocked: 1, in_progress: 1, queued_waiting: 1, archived: 4 },
      items: [
        {
          id: 'biz:biz-blocked', kind: 'business_task', projectId: 'proj-1', projectName: 'OpenTest',
          businessTaskId: 'biz-blocked', actorId: 'coord-1', coordinatorTaskId: 'coord-1',
          title: '排查生产慢查询快照', sourceLabel: '业务任务', sourceUrl: null, version: 2,
          supervisory: blockedBizDetail.businessTask.supervisory,
          decisionSummary: blockedBizDetail.businessTask.decisionSummary,
          node: 'local', backend: 'codex', model: null, planProgress: null, workersCount: 0, activeWorkerCount: 0, openDecisionCount: 0, updatedAt: 2500,
          inlineAction: null,
        },
        {
          id: 'biz:biz-superseded', kind: 'business_task', projectId: 'proj-1', projectName: 'OpenTest',
          businessTaskId: 'biz-superseded', actorId: 'w-new-run', coordinatorTaskId: 'coord-1',
          title: '重试接管后的构建任务', sourceLabel: '业务任务', sourceUrl: null, version: 2,
          supervisory: supersededBizDetail.businessTask.supervisory,
          decisionSummary: supersededBizDetail.businessTask.decisionSummary,
          node: 'local', backend: 'codex', model: 'gpt-5.4', planProgress: null, workersCount: 2, activeWorkerCount: 1, openDecisionCount: 0, updatedAt: 3000,
          inlineAction: null,
        },
        {
          id: 'biz:biz-waiting', kind: 'business_task', projectId: 'proj-1', projectName: 'OpenTest',
          businessTaskId: 'biz-waiting', actorId: 'coord-1', coordinatorTaskId: 'coord-1',
          title: '上线后性能基准压测', sourceLabel: '业务任务', sourceUrl: null, version: 2,
          supervisory: waitingBizDetail.businessTask.supervisory,
          decisionSummary: waitingBizDetail.businessTask.decisionSummary,
          node: 'local', backend: 'codex', model: null, planProgress: null, workersCount: 0, activeWorkerCount: 0, openDecisionCount: 0, updatedAt: 2000,
          inlineAction: null,
        },
        ...closedOutcomes.map(([id, outcome, label, summary], idx) => ({
          id: 'biz:' + id, kind: 'business_task', projectId: 'proj-1', projectName: 'OpenTest',
          businessTaskId: id, actorId: 'coord-1', coordinatorTaskId: 'coord-1',
          title: `归档任务 ${label}`, sourceLabel: '业务任务', sourceUrl: null, version: 2,
          supervisory: { status: 'archived', subStatus: outcome, subLabel: label, rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 1000 + idx, detail: summary },
          decisionSummary: { text: `${label}：${summary}`, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: 1000 + idx },
          node: 'local', backend: 'codex', model: null, planProgress: null, workersCount: 0, activeWorkerCount: 0, openDecisionCount: 0, updatedAt: 1000 + idx,
          inlineAction: null,
        })),
      ],
      coordinators: [],
      workerSlots: { nodes: [], sharedQueue: [] },
      recentReceipts: [],
    },
  };

  const context = createContext({
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      documentElement: new DomEl('html'),
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string) => {
      if (url.startsWith('/api/business-tasks/biz-waiting')) return { ok: true, status: 200, headers: new Map(), json: async () => waitingBizDetail };
      if (url.startsWith('/api/business-tasks/biz-blocked')) return { ok: true, status: 200, headers: new Map(), json: async () => blockedBizDetail };
      if (url.startsWith('/api/business-tasks/biz-superseded')) return { ok: true, status: 200, headers: new Map(), json: async () => supersededBizDetail };
      return { ok: true, status: 200, headers: new Map(), json: async () => snapshotPayload };
    },
    URLSearchParams, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
  });

  runInContext(dashboardScript, context);
  await flush();

  // 1. List cards surface waiting & blocked statusNotes and keep superseded task in_progress (not blocked).
  const boardText = getEl('board-host').textContent;
  assert.match(boardText, /缺少预发只读数据库凭据，等待运维开通/);
  assert.match(boardText, /等待前置索引改造合入主干后再执行压测/);
  const supRow = getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-superseded')!;
  assert.match(supRow.textContent, /推进中/);
  assert.doesNotMatch(supRow.textContent, /执行失败/);

  // 2. Expanding archived section renders all 4 closure outcome labels accurately.
  const archToggle = getEl('board-host').descendants().find(el => el.classList.contains('archived-toggle'))!;
  archToggle.click();
  const expandedBoardText = getEl('board-host').textContent;
  for (const [, , label] of closedOutcomes) {
    assert.ok(expandedBoardText.includes(label), `archived list must render closure label ${label}`);
  }

  // 3. Opening waiting task drawer surfaces statusNote and prerequisite dependencies.
  getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-waiting')!.descendants().find(el => el.classList.contains('m-row'))!.click();
  await flush();
  const waitingBody = getEl('dr-body');
  assert.match(waitingBody.textContent, /等待前置索引改造合入主干后再执行压测/);
  const depSection = waitingBody.descendants().find(el => el.dataset.section === 'dependencies');
  assert.ok(depSection, 'waiting drawer must render dependencies section');
  assert.match(depSection.textContent, /核心表联合索引改造/);

  // 4. Opening blocked task drawer surfaces blocked statusNote.
  getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-blocked')!.descendants().find(el => el.classList.contains('m-row'))!.click();
  await flush();
  assert.match(getEl('dr-body').textContent, /缺少预发只读数据库凭据，等待运维开通/);

  // 5. Opening superseded task drawer keeps active successor primary and mutes superseded failed worker under prior records.
  getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-superseded')!.descendants().find(el => el.classList.contains('m-row'))!.click();
  await flush();
  const supBody = getEl('dr-body');
  assert.match(supBody.textContent, /继任构建执行者/);
  const priorToggle = supBody.descendants().find(el => el.dataset.priorToggle === 'true')!;
  priorToggle.click();
  const supersededRow = getEl('dr-body').descendants().find(el => el.dataset.workerRole === 'superseded');
  assert.ok(supersededRow, 'superseded failed worker must render with dataset.workerRole="superseded"');
  assert.equal(supersededRow.classList.contains('is-superseded'), true);
  assert.match(supersededRow.textContent, /已被替代/);
});
