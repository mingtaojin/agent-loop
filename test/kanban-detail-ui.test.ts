import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { MockNodeList } from './helpers/dom-node-list.js';

class DomEl {
  private _children: DomEl[] = [];
  private _text = '';
  parentNode: DomEl | null = null;
  id = '';
  className = '';
  value: string | number = '';
  max: string | number = '';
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
  scrollTop = 0;
  scrollLeft = 0;
  scrollHeight = 400;
  clientHeight = 0;
  widthRect = 760;
  heightRect = 360;
  styleVars = new Map<string, string>();
  style: Record<string, unknown> = {};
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

  constructor(readonly tagName = '') {
    this.style = {
      setProperty: (k: string, v: string) => { this.styleVars.set(k, v); },
      getPropertyValue: (k: string) => this.styleVars.get(k) ?? '',
    };
  }

  private flatten(children: DomEl[]): DomEl[] {
    const out: DomEl[] = [];
    for (const c of children) {
      if (c.tagName === 'fragment') {
        out.push(...c._children);
        c._children = [];
      } else {
        out.push(c);
      }
    }
    return out;
  }

  get childNodes(): MockNodeList<DomEl> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }

  append(...children: DomEl[]) {
    for (const c of this.flatten(children)) {
      c.parentNode = this;
      this._children.push(c);
    }
  }

  replaceChildren(...children: DomEl[]) {
    this._text = '';
    for (const old of this._children) old.parentNode = null;
    this._children = [];
    for (const c of this.flatten(children)) {
      c.parentNode = this;
      this._children.push(c);
    }
  }

  removeChild(child: DomEl) {
    const idx = this._children.indexOf(child);
    if (idx >= 0) {
      this._children.splice(idx, 1);
      child.parentNode = null;
    }
  }

  remove() {
    if (this.parentNode) this.parentNode.removeChild(this);
  }

  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }

  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }

  getBoundingClientRect() {
    return { top: 60, bottom: 84, left: 680, right: 860, width: this.widthRect, height: this.heightRect };
  }

  focus() {}
  scrollTo(opts: { top?: number; left?: number }) {
    if (typeof opts.top === 'number') this.scrollTop = opts.top;
    if (typeof opts.left === 'number') this.scrollLeft = opts.left;
  }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} }); }
  dispatch(name: string, ev: unknown = {}) { for (const fn of this.listeners.get(name) ?? []) fn(ev); }
  contains(target: DomEl): boolean { return target === this || this._children.some(c => c.contains(target)); }
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  findById(id: string): DomEl | null { return this.descendants().find(el => el.id === id) ?? null; }
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r));
}

function createDetailHarness(options: {
  interactive?: boolean;
  savedWidth?: string;
} = {}) {
  const elements = new Map<string, DomEl>();
  const bodyEl = new DomEl('body');
  const docRoot = new DomEl('html');
  const getEl = (id: string) => {
    const inBody = bodyEl.findById(id);
    if (inBody) return inBody;
    const direct = elements.get(id);
    if (direct) return direct;
    for (const root of elements.values()) {
      const nested = root.findById(id);
      if (nested) return nested;
    }
    const el = new DomEl('div');
    el.id = id;
    elements.set(id, el);
    return el;
  };

  const storage = new Map<string, string>();
  if (options.savedWidth) storage.set('agent-loop-drawer-width', options.savedWidth);

  const winListeners = new Map<string, ((ev: unknown) => void)[]>();
  const docListeners = new Map<string, ((ev: unknown) => void)[]>();
  const intervals: Array<() => void> = [];
  const sseListeners = new Map<string, ((ev: { data: string }) => void)[]>();
  const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
  const copied: string[] = [];

  let currentEffort = 'high';
  let singleEffort = 'medium';
  let snapNow = 10_000;
  let multiUpdatedAt = 5000;
  let activeSelection: { isCollapsed: boolean; toString: () => string; anchorNode: DomEl | null; focusNode: DomEl | null } | null = null;
  let currentWorkerChats: Array<{ id: string; role: 'user' | 'assistant'; text: string; createdAt: number; channel?: string }> = [
    { id: 'dc-1', role: 'user', text: '旧工程导入会受影响吗？', createdAt: 4900, channel: 'dashboard' },
    { id: 'dc-2', role: 'assistant', text: '无影响，历史合法通道完全走原校验路径。', createdAt: 4950, channel: 'dashboard' },
  ];
  let multiTimeline: Array<{ id: string; actorId: string; actorTitle: string; kind: string; type: string; label: string; text: string; createdAt: number; seq: number }> = [
    { id: 'l3-1', actorId: 'w-current', actorTitle: '#1482 轮 B 轴契约二次修复', kind: 'execution', type: 'NARRATIVE', label: '分析', text: '检查首轮修复基线', createdAt: 3100, seq: 1 },
    { id: 'l3-2', actorId: 'w-current', actorTitle: '#1482 轮 B 轴契约二次修复', kind: 'execution', type: 'NARRATIVE', label: '验证', text: '定向单测全部通过', createdAt: 3200, seq: 2 },
  ];

  const multiDetail = () => ({
    businessTask: {
      id: 'biz-multi',
      projectId: 'proj-1',
      title: '[Bug][序列后处理] 后处理图表配置保存触发后端 1482 校验降级',
      goal: '端到端修复 #1482 后处理图表校验降级，保证旧工程导入回归全绿。',
      version: 3,
      source: {
        kind: 'issue',
        issueId: 'issue-1482',
        repository: 'crysound/OpenTest',
        number: 1482,
        url: 'https://github.com/crysound/OpenTest/issues/1482',
        title: '原始需求：后处理图表配置保存触发 1482 校验异常',
      },
      declaredStatus: 'open',
      derivedSubStatus: 'in_progress',
      closureOutcome: null,
      statusNote: '',
      summary: '修复 1482',
      deliverables: [],
      issueIds: ['issue-1482'],
      dependencies: [],
      statusUpdatedAt: 1000,
      statusAuthorTaskId: 'coord-1',
      owner: { taskId: 'coord-1', title: 'OpenTest 项目协调者' },
      project: { id: 'proj-1', name: 'OpenTest', directory: '/opentest' },
      supervisory: { status: 'needs_decision', subStatus: 'decision', subLabel: '待你拍板', rank: 6, tone: 'warn', requiresTriage: true, agingSinceAt: 2000, detail: '是否创建 #1482 打包 PR？' },
      decisionSummary: { text: '两轮纯后端修复均已先红后绿验证通过并推分支，等待拍板建 PR。', sourceKind: 'decision', sourceLabel: '未决待拍板', updatedAt: multiUpdatedAt },
      updatedAt: multiUpdatedAt,
    },
    coordinator: {
      id: 'coord-1',
      role: 'coordinator',
      title: 'OpenTest 项目协调者',
      displayTitle: 'OpenTest 项目协调者',
      status: 'idle',
      executionStatus: 'idle',
      execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'medium', allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
    },
    workers: [
      {
        id: 'w-prior-1',
        role: 'worker',
        title: '#1482 根因初查与复现定位',
        displayTitle: '#1482 根因初查与复现定位',
        status: 'idle',
        executionStatus: 'completed',
        updatedAt: 2000,
        execution: { backend: 'agy', node: 'local', model: 'gemini-4-carbon', reasoningEffort: 'medium', allowedEfforts: ['low', 'medium', 'high'] },
        supervisory: { status: 'archived', subStatus: 'delivered', subLabel: '已交付', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 2000, detail: null },
        completion: {
          kind: 'completed',
          outcome: 'delivered',
          summary: '已定位上游通道元数据水合缺失',
          deliveryReferences: [
            { kind: 'branch', label: 'fix/main-1482-round-1@d249965', ref: 'OpenTest:origin/fix/main-1482-round-1@d2499651734f385169b8f1c4788503421473db1a', meta: 'OpenTest' },
            { kind: 'file', label: 'report.md', ref: '/Users/developer/IdeaProjects/opentest/.scratch/report.md' },
          ],
          at: 2000,
        },
        currentPlan: null,
      },
      {
        id: 'w-current',
        role: 'worker',
        title: '#1482 轮 B 轴契约二次修复',
        displayTitle: '#1482 轮 B 轴契约二次修复',
        status: 'running',
        executionStatus: 'running',
        updatedAt: 5000,
        execution: { backend: 'codex', node: 'win-qa-02', model: 'gpt-5.4', reasoningEffort: currentEffort, allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
        supervisory: { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'info', requiresTriage: false, agingSinceAt: null, detail: null },
        completion: {
          kind: 'completed',
          outcome: 'delivered',
          summary: '纯后端 4 文件修复，229 项定向单测与 L0 门禁全绿',
          deliveryReferences: [
            { kind: 'pr', label: '#109', ref: 'https://github.com/mingtaojin/agent-loop/pull/109', url: 'https://github.com/mingtaojin/agent-loop/pull/109', meta: 'agent-loop' },
            { kind: 'ci', label: '构建 #50733832948', ref: 'https://github.com/mingtaojin/agent-loop/actions/runs/50733832948', url: 'https://github.com/mingtaojin/agent-loop/actions/runs/50733832948', meta: 'agent-loop' },
            { kind: 'release', label: 'agent-loop-pr-109', ref: 'https://github.com/mingtaojin/agent-loop/releases/tag/agent-loop-pr-109-43b07fa0a72c09b9621701974c356797966cab73', url: 'https://github.com/mingtaojin/agent-loop/releases/tag/agent-loop-pr-109-43b07fa0a72c09b9621701974c356797966cab73', meta: 'agent-loop' },
            { kind: 'link', label: 'docs.example.com/guide/verify', ref: 'https://docs.example.com/guide/verify', url: 'https://docs.example.com/guide/verify' },
            { kind: 'branch', label: 'fix/main-1482-round-b@2538643', ref: 'origin/fix/main-1482-round-b@2538643df1234567890abcdef1234567890abcde' },
            { kind: 'file', label: 'cli.js', ref: '~/Library/Application Support/Agent Loop/dist/cli.js' },
            { kind: 'commit', label: '43b07fa', ref: '43b07fa0a72c09b9621701974c356797966cab73' },
            { kind: 'pr', label: '#109', ref: 'https://github.com/mingtaojin/agent-loop/pull/109', url: 'https://github.com/mingtaojin/agent-loop/pull/109', meta: 'agent-loop' },
            { kind: 'note', label: 'custom-artifact-tag', ref: 'custom-artifact-tag' },
          ],
          at: 5000,
        },
        currentPlan: {
          threadId: 'thr-curr',
          turnId: 'turn-curr',
          explanation: null,
          steps: [
            { title: '拉取独立工作树', status: 'done', startedAt: 1000, updatedAt: 1500 },
            { title: '定位轮 B 轴混标根因', status: 'done', startedAt: 1500, updatedAt: 2000 },
            { title: '运行全量回归验证', status: 'in_progress', startedAt: 2500, updatedAt: 3000 },
            { title: '推送分支并归档报告', status: 'pending', startedAt: null, updatedAt: null },
          ],
          totalCount: 4,
          completedCount: 2,
          inProgressCount: 1,
          pendingCount: 1,
          skippedCount: 0,
          failedCount: 0,
          currentStepIndex: 2,
          currentStepTitle: '运行全量回归验证',
          currentStepStartedAt: 2500,
          updatedAt: 3000,
          isAllCompleted: false,
          hasActiveStep: true,
          stalled: false,
          stallLevel: null,
          stallLabel: null,
          stallDetail: null,
        },
      },
    ],
    decisions: [
      { id: 'dec-1', status: 'open', title: '是否授权创建 #1482 打包 PR 并合入主干？', summary: '两轮修复均已绿灯', options: [{ id: 'merge', label: '立即建 PR 并合入', recommended: true }], createdAt: 4000 },
    ],
    milestones: [
      {
        id: 'ms-created',
        kind: 'lifecycle',
        badge: '任务建档',
        tone: 'info',
        actorId: 'coord-1',
        actorTitle: 'OpenTest 项目协调者',
        text: '建立 #1482 缺陷修复业务任务',
        createdAt: 1000,
      },
      {
        id: 'ms-dec',
        kind: 'decision',
        badge: '已拍板',
        tone: 'ok',
        actorId: 'coord-1',
        actorTitle: '工作台负责人',
        text: '先评估 com0com 方案再推进',
        createdAt: 3500,
      },
      {
        id: 'ms-life',
        kind: 'delivery',
        badge: '执行者完工',
        tone: 'ok',
        actorId: 'w-current',
        actorTitle: '#1482 轮 B 轴契约二次修复',
        text: '超长完工结论验证文本：' + '已完成纯后端根因修复与全量回归单测验证，零 UI 改动，所有边界用例先红后绿通过。'.repeat(6),
        deliverables: [
          { kind: 'pr', label: '#109', ref: 'https://github.com/mingtaojin/agent-loop/pull/109', url: 'https://github.com/mingtaojin/agent-loop/pull/109', meta: 'agent-loop' },
          { kind: 'branch', label: 'fix/main-1482-round-b@2538643', ref: 'origin/fix/main-1482-round-b@2538643df1234567890abcdef1234567890abcde' },
        ],
        createdAt: 4800,
      },
    ],
    directChats: {
      'w-current': currentWorkerChats.map(m => ({ ...m })),
      'coord-1': [
        { id: 'dc-c1', role: 'user', text: '打包进度如何？', createdAt: 4600, channel: 'dashboard' },
        { id: 'dc-c2', role: 'assistant', text: '只等你的确认即可建 PR。', createdAt: 4650, channel: 'dashboard' },
      ],
      'w-prior-1': [
        { id: 'dc-p1', role: 'assistant', text: '首轮初查确认属于纯后端契约问题。', createdAt: 2100, channel: 'dashboard' },
      ],
    },
    deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
    cursor: 'ep:10',
    timeline: multiTimeline.map(ev => ({ ...ev })),
  });

  let singleVersion = 1;
  let singleState: {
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
  const outcomeLabel = (outcome: 'delivered' | 'handed_off' | 'not_needed' | 'abandoned' | null) =>
    outcome === 'handed_off' ? '已转交' : outcome === 'not_needed' ? '无需处理' : outcome === 'abandoned' ? '已放弃' : '已交付';

  const singleDetail = () => ({
    businessTask: {
      id: 'biz-single',
      projectId: 'proj-1',
      title: '单执行者独立功能交付',
      goal: '',
      version: singleVersion,
      source: { kind: 'user_input', messageId: 'm1', chatId: 'oc_1', senderId: 'owner', text: '单执行者目标', createdAt: 1000 },
      declaredStatus: singleState.declaredStatus,
      derivedSubStatus: singleState.declaredStatus === 'open' ? 'awaiting_coordinator' : null,
      closureOutcome: singleState.closureOutcome,
      statusNote: '',
      summary: singleState.summary,
      deliverables: [],
      issueIds: [],
      dependencies: [],
      statusUpdatedAt: singleState.at,
      statusAuthorTaskId: 'coord-1',
      owner: { taskId: 'coord-1', title: 'OpenTest 项目协调者' },
      project: { id: 'proj-1', name: 'OpenTest 项目协调者', directory: '/opentest' },
      supervisory: singleState.declaredStatus === 'closed'
        ? { status: 'archived', subStatus: singleState.closureOutcome ?? 'delivered', subLabel: outcomeLabel(singleState.closureOutcome), rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: singleState.at, detail: singleState.summary }
        : { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '待协调者推进', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 4000, detail: '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务' },
      decisionSummary: singleState.declaredStatus === 'closed'
        ? { text: outcomeLabel(singleState.closureOutcome) + '：' + singleState.summary, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: singleState.at }
        : { text: '单执行者已完成全部验收步骤。', sourceKind: 'completion', sourceLabel: '已完工待收口', updatedAt: 4000 },
      updatedAt: 4000,
    },
    coordinator: {
      id: 'coord-1',
      role: 'coordinator',
      title: 'OpenTest 项目协调者',
      displayTitle: 'OpenTest 项目协调者',
      chatId: 'oc_1',
      status: 'idle',
      executionStatus: 'idle',
      execution: { backend: 'agy', node: 'local', model: 'fixed-model', reasoningEffort: 'default', allowedEfforts: ['default'] },
    },
    workers: [
      {
        id: 'w-only',
        role: 'worker',
        title: '单执行者实现与测试',
        displayTitle: '单执行者实现与测试',
        status: 'idle',
        executionStatus: 'completed',
        updatedAt: 4000,
        execution: { backend: 'agy', node: 'local', model: 'single-opt-model', reasoningEffort: singleEffort, allowedEfforts: [singleEffort] },
        supervisory: { status: 'archived', subStatus: 'delivered', subLabel: '已交付', rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: 4000, detail: null },
        completion: {
          kind: 'completed',
          outcome: 'delivered',
          summary: '全部完成，所有回归测试均已绿灯通过。',
          deliveryReferences: [{ kind: 'pr', label: '#113', ref: 'https://github.com/mingtaojin/agent-loop/pull/113', url: 'https://github.com/mingtaojin/agent-loop/pull/113', meta: 'agent-loop' }],
          at: 4000,
        },
        currentPlan: {
          threadId: 'thr-only',
          turnId: 'turn-only',
          explanation: null,
          steps: [
            { title: '完成模块实现', status: 'done', startedAt: 1000, updatedAt: 2000 },
            { title: '通过回归测试', status: 'done', startedAt: 2000, updatedAt: 3000 },
          ],
          totalCount: 2,
          completedCount: 2,
          inProgressCount: 0,
          pendingCount: 0,
          skippedCount: 0,
          failedCount: 0,
          currentStepIndex: null,
          currentStepTitle: null,
          currentStepStartedAt: null,
          updatedAt: 3000,
          isAllCompleted: true,
          hasActiveStep: false,
          stalled: false,
          stallLevel: null,
          stallLabel: null,
          stallDetail: null,
        },
      },
    ],
    decisions: [],
    milestones: [],
    taskRecords: [],
    directChats: {},
    deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
    cursor: 'ep:20',
    timeline: [],
  });

  const buildSnapshot = () => ({
    now: snapNow,
    interactive: options.interactive ?? true,
    dataDir: '/data',
    runtime: { pid: 10, status: 'running', lastSeenAt: 9_800, intervalMs: 2000 },
    projects: [{ id: 'proj-1', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
    tasks: [],
    businessTasks: [],
    unassociatedWorkers: [],
    decisions: [],
    supervisory: {
      counts: { needs_decision: 1, blocked: 0, in_progress: 0, queued_waiting: singleState.declaredStatus === 'closed' ? 0 : 1, archived: singleState.declaredStatus === 'closed' ? 1 : 0 },
      items: [
        {
          id: 'biz:biz-multi',
          kind: 'business_task',
          projectId: 'proj-1',
          projectName: 'OpenTest',
          businessTaskId: 'biz-multi',
          actorId: 'w-current',
          coordinatorTaskId: 'coord-1',
          title: '[Bug][序列后处理] 后处理图表配置保存触发后端 1482 校验降级',
          sourceLabel: 'GitHub #1482',
          sourceUrl: 'https://github.com/crysound/OpenTest/issues/1482',
          version: 3,
          supervisory: { status: 'needs_decision', subStatus: 'decision', subLabel: '待你拍板', rank: 5, tone: 'warn', requiresTriage: true, agingSinceAt: 2000, detail: '是否创建 #1482 打包 PR？' },
          decisionSummary: { text: '两轮纯后端修复均已先红后绿验证通过并推分支，等待拍板建 PR。', sourceKind: 'decision', sourceLabel: '未决待拍板', updatedAt: 5000 },
          node: 'win-qa-02',
          backend: 'codex',
          model: 'gpt-5.4',
          planProgress: { completed: 2, total: 4, currentStepTitle: '运行全量回归验证', stalled: false },
          workersCount: 2,
          activeWorkerCount: 1,
          openDecisionCount: 1,
          updatedAt: multiUpdatedAt,
          inlineAction: {
            kind: 'decision',
            decisionId: 'dec-1',
            projectId: 'proj-1',
            businessTaskId: 'biz-multi',
            coordinatorTaskId: 'coord-1',
            title: '是否授权创建 #1482 打包 PR 并合入主干？',
            summary: '两轮修复均已绿灯。',
            options: [{ id: 'merge', label: '立即建 PR 并合入', recommended: true }],
            createdAt: 4000,
            feishuBound: true,
          },
        },
        {
          id: 'biz:biz-single',
          kind: 'business_task',
          projectId: 'proj-1',
          projectName: 'OpenTest 项目协调者',
          businessTaskId: 'biz-single',
          actorId: 'w-only',
          coordinatorTaskId: 'coord-1',
          title: '单执行者独立功能交付',
          sourceLabel: '业务任务',
          sourceUrl: null,
          version: singleVersion,
          supervisory: singleState.declaredStatus === 'closed'
            ? { status: 'archived', subStatus: singleState.closureOutcome ?? 'delivered', subLabel: outcomeLabel(singleState.closureOutcome), rank: 1, tone: 'calm', requiresTriage: false, agingSinceAt: singleState.at, detail: singleState.summary }
            : { status: 'queued_waiting', subStatus: 'awaiting_coordinator', subLabel: '待协调者推进', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 4000, detail: '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务' },
          decisionSummary: singleState.declaredStatus === 'closed'
            ? { text: outcomeLabel(singleState.closureOutcome) + '：' + singleState.summary, sourceKind: 'archived', sourceLabel: '结单摘要', updatedAt: singleState.at }
            : { text: '单执行者已完成全部验收步骤。', sourceKind: 'completion', sourceLabel: '已完工待收口', updatedAt: 4000 },
          node: 'local',
          backend: 'agy',
          model: 'single-opt-model',
          planProgress: { completed: 2, total: 2, currentStepTitle: null, stalled: false },
          workersCount: 1,
          activeWorkerCount: 0,
          openDecisionCount: 0,
          updatedAt: 4000,
          inlineAction: null,
        },
      ],
      coordinators: [],
      workerSlots: [],
      recentReceipts: [],
    },
  });

  const context = createContext({
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
    navigator: {
      clipboard: {
        writeText: async (txt: string) => { copied.push(txt); },
      },
    },
    document: {
      documentElement: docRoot,
      body: bodyEl,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createTextNode: (text: string) => {
        const tn = new DomEl('#text');
        tn.textContent = text;
        return tn;
      },
      createDocumentFragment: () => new DomEl('fragment'),
      addEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = docListeners.get(name) ?? [];
        list.push(fn);
        docListeners.set(name, list);
      },
      activeElement: null,
    },
    window: {
      innerWidth: 1440,
      innerHeight: 900,
      addEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(name) ?? [];
        list.push(fn);
        winListeners.set(name, list);
      },
      removeEventListener: (name: string, fn: (ev: unknown) => void) => {
        const list = winListeners.get(name) ?? [];
        winListeners.set(name, list.filter(item => item !== fn));
      },
      getSelection: () => activeSelection,
      setInterval(fn: () => void) { intervals.push(fn); },
      setTimeout() {},
      clearTimeout() {},
    },
    EventSource: class {
      close() {}
      addEventListener(name: string, fn: (ev: { data: string }) => void) {
        const list = sseListeners.get(name) ?? [];
        list.push(fn);
        sseListeners.set(name, list);
      }
    },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body ?? '{}') as Record<string, unknown>;
        posts.push({ url, body });
        if (url.includes('/tasks/w-current/reasoning-effort')) {
          currentEffort = String(body.reasoningEffort || currentEffort);
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({
              ok: true,
              taskId: 'w-current',
              role: 'worker',
              execution: { backend: 'codex', node: 'win-qa-02', model: 'gpt-5.4', reasoningEffort: currentEffort, allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
              appliesOn: 'next_turn',
            }),
          };
        }
        if (url.includes('/business-tasks/biz-single/lifecycle')) {
          const nextLifecycle = body.lifecycle as
            | { kind: 'close'; outcome: 'delivered' | 'handed_off' | 'not_needed' | 'abandoned'; summary: string }
            | { kind: 'reopen'; status?: 'open' | 'waiting' | 'blocked'; summary: string };
          singleVersion += 1;
          singleState = nextLifecycle.kind === 'reopen'
            ? { declaredStatus: nextLifecycle.status ?? 'open', closureOutcome: null, summary: nextLifecycle.summary, at: 9_900 }
            : { declaredStatus: 'closed', closureOutcome: nextLifecycle.outcome, summary: nextLifecycle.summary, at: 9_900 };
          return {
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({ ok: true, mirrored: Boolean(body.mirrorToFeishu) }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Map(),
          json: async () => ({ accepted: true, status: 'delivered', mirrored: Boolean(body.mirrorToFeishu) }),
        };
      }
      if (url.startsWith('/api/snapshot')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => buildSnapshot() };
      }
      if (url.startsWith('/api/business-tasks/biz-multi')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => multiDetail() };
      }
      if (url.startsWith('/api/business-tasks/biz-single')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => singleDetail() };
      }
      return { ok: true, status: 200, headers: new Map(), json: async () => ({}) };
    },
    URLSearchParams, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
  });

  runInContext(dashboardScript, context);
  return {
    getEl,
    bodyEl,
    storage,
    posts,
    copied,
    winListeners,
    docListeners,
    setSnapNow(v: number) { snapNow = v; },
    setMultiUpdatedAt(v: number) { multiUpdatedAt = v; },
    setWorkerChats(chats: typeof currentWorkerChats) { currentWorkerChats = chats; },
    pushWorkerChat(msg: (typeof currentWorkerChats)[number]) { currentWorkerChats.push(msg); },
    setSelection(sel: typeof activeSelection) { activeSelection = sel; },
    emitSse(name: string, payload: unknown) {
      for (const fn of sseListeners.get(name) ?? []) {
        fn({ data: JSON.stringify(payload) });
      }
    },
    async triggerPoll() {
      snapNow += 2000;
      for (const fn of intervals) fn();
      await flush();
    },
    async reloadDrawer() {
      runInContext('void reloadDrawerDetail()', context);
      await flush();
    },
    renderDrawerFromPoll() {
      runInContext('renderDrawer(true)', context);
    },
  };
}

test('3-layer detail drawer: compact top overview, immediate unified progress & chat stream, all/chat-only filter, semantic deliverables, and zero-empty completion fallback', async () => {
  assert.match(dashboardHtml, /id="drawer-resize-handle"/);
  assert.doesNotMatch(dashboardScript, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/);
  assert.match(dashboardCss, /--drawer-width/);
  assert.match(dashboardCss, /\.drawer-resize-handle/);

  const h = createDetailHarness({ interactive: true });
  await flush();

  const multiRowWrap = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-multi')!;
  const detailBtn = multiRowWrap.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!;
  detailBtn.click();
  await flush();

  const drHead = h.getEl('dr-head');
  const drBody = h.getEl('dr-body');

  assert.match(drHead.textContent, /业务/);
  assert.match(drHead.textContent, /待你拍板/);
  assert.match(drHead.textContent, /OpenTest 项目协调者/);
  assert.doesNotMatch(drHead.textContent, /项目协调者\s*项目协调者/);
  assert.match(drHead.textContent, /gpt-5\.4/);
  assert.match(drHead.textContent, /推理 高/);
  assert.match(drHead.textContent, /GitHub #1482 ↗/);
  assert.match(drHead.textContent, /概览与交付/);
  assert.match(drHead.textContent, /过程与排障/);

  const hero = drBody.descendants().find(el => el.classList.contains('hero-card'))!;
  assert.ok(hero);
  assert.match(hero.textContent, /两轮纯后端修复均已先红后绿验证通过/);
  assert.equal(drBody.descendants().find(el => el.dataset.section === 'milestones'), undefined, 'standalone milestones card must be removed');
  assert.doesNotMatch(drBody.textContent, /关键进展时间线/);

  const delivSec = drBody.descendants().find(el => el.dataset.section === 'deliverables')!;
  assert.ok(delivSec);
  const chips = delivSec.descendants().filter(el => el.classList.contains('artifact-chip'));
  assert.equal(chips.length, 10, 'duplicate PR URL must be deduplicated across deliverables');

  const prChip = chips.find(c => c.dataset.refKind === 'pr')!;
  assert.equal(prChip.tagName, 'a');
  assert.equal(prChip.target, '_blank');
  assert.match(prChip.textContent, /PR#109/);

  const ciChip = chips.find(c => c.dataset.refKind === 'ci')!;
  assert.equal(ciChip.tagName, 'a');
  assert.match(ciChip.textContent, /CI构建 #50733832948/);

  const relChip = chips.find(c => c.dataset.refKind === 'release')!;
  assert.equal(relChip.tagName, 'a');
  assert.match(relChip.textContent, /Releaseagent-loop-pr-109/);

  const linkChip = chips.find(c => c.dataset.refKind === 'link')!;
  assert.equal(linkChip.tagName, 'a');
  assert.match(linkChip.textContent, /docs\.example\.com/);

  const branchChips = chips.filter(c => c.dataset.refKind === 'branch');
  assert.equal(branchChips.length, 2);
  assert.equal(branchChips[0]!.tagName, 'button');
  assert.match(branchChips[0]!.textContent, /d249965/);
  branchChips[0]!.click();
  assert.ok(h.copied.some(v => v.includes('fix/main-1482-round-1@d249965')));
  assert.match(h.getEl('toast').textContent, /已复制/);

  const commitChip = chips.find(c => c.dataset.refKind === 'commit')!;
  assert.match(commitChip.textContent, /提交43b07fa/);

  const fileChips = chips.filter(c => c.dataset.refKind === 'file' && c.textContent.includes('文件'));
  assert.equal(fileChips.length, 2);
  assert.ok(fileChips.some(c => c.textContent.includes('report.md')));
  assert.ok(fileChips.some(c => c.textContent.includes('cli.js')));

  const execSec = drBody.descendants().find(el => el.dataset.section === 'execution')!;
  assert.doesNotMatch(execSec.textContent, /轮次\s*\d/);
  assert.match(execSec.textContent, /当前负责/);
  assert.match(execSec.textContent, /#1482 轮 B 轴契约二次修复/);
  assert.doesNotMatch(execSec.textContent, /raw prompt dump/);
  assert.match(execSec.textContent, /此前执行记录 \(1\)/);
  assert.equal(execSec.descendants().filter(el => el.dataset.workerRole === 'prior').length, 0, 'prior workers start collapsed');

  const doneSteps = execSec.descendants().filter(el => el.classList.contains('todo-step') && el.classList.contains('done'));
  assert.equal(doneSteps.length, 2, 'plan steps with status=done must render .done class');
  assert.match(doneSteps[0]!.textContent, /✓/);
  assert.match(doneSteps[1]!.textContent, /✓/);
  const activeSteps = execSec.descendants().filter(el => el.classList.contains('todo-step') && el.classList.contains('active'));
  assert.equal(activeSteps.length, 1);
  assert.match(activeSteps[0]!.textContent, /▸/);

  const streamEl = drBody.findById('drawer-unified-stream')!;
  assert.ok(streamEl, 'unified stream renders immediately on drawer open');
  const dividers = streamEl.descendants().filter(el => el.dataset.streamKind === 'system_event');
  assert.equal(dividers.length, 3, 'structured system event dividers render in chronological order without standalone milestones card');
  assert.match(dividers[0]!.textContent, /任务建档/);
  assert.ok(dividers.some(d => /工作台负责人已拍板：先评估 com0com/.test(d.textContent)));
  assert.ok(dividers.some(d => /执行者完工/.test(d.textContent)));
  assert.match(streamEl.textContent, /旧工程导入会受影响吗/);
  assert.match(streamEl.textContent, /无影响，历史合法通道完全走原校验路径/);
  assert.match(streamEl.textContent, /完工结论/, 'structured completion conclusion appears as dedicated card in unified stream');

  drBody.descendants().find(el => el.dataset.streamFilter === 'chat_only')!.click();
  const streamChatOnly = h.getEl('dr-body').findById('drawer-unified-stream')!;
  assert.equal(streamChatOnly.descendants().filter(el => el.dataset.streamKind === 'system_event').length, 0);
  assert.match(streamChatOnly.textContent, /无影响，历史合法通道完全走原校验路径/);

  drBody.descendants().find(el => el.dataset.streamFilter === 'all')!.click();
  assert.equal(h.getEl('dr-body').findById('drawer-unified-stream')!.descendants().filter(el => el.dataset.streamKind === 'system_event').length, 3);

  const singleRowWrap = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-single')!;
  singleRowWrap.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();
  assert.doesNotMatch(h.getEl('dr-head').textContent, /项目协调者\s*项目协调者/, 'project name ending with 协调者 must not duplicate suffix');
  const singleBody = h.getEl('dr-body');
  assert.equal(singleBody.descendants().some(el => el.classList.contains('kind-acceptance')), false, 'no intrusive acceptance card in drawer');
  assert.match(singleBody.textContent, /等待推进/);
  assert.match(singleBody.textContent, /等待协调者汇总、继续派发或关闭任务/);

  const manualDet = singleBody.descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  assert.ok(manualDet, 'low-key manual archive disclosure renders inside overview card');
  assert.equal(manualDet.dataset.detailKey, 'manual-archive:biz-single');
  assert.equal(manualDet.open, false, 'manual archive disclosure starts collapsed');
  assert.match(manualDet.textContent, /手动结单归档…/);
  const summaryTa = manualDet.descendants().find(el => el.dataset.manualArchiveField === 'summary')!;
  assert.equal(summaryTa.value, '全部完成，所有回归测试均已绿灯通过。');

  const singleExec = singleBody.descendants().find(el => el.dataset.section === 'execution')!;
  assert.doesNotMatch(singleExec.textContent, /此前执行记录/);
  assert.doesNotMatch(singleExec.textContent, /当前负责/);
  assert.doesNotMatch(singleExec.textContent, /轮次/);
  assert.match(singleExec.textContent, /2\/2 ✓/);
  const singleChip = singleExec.descendants().find(el => el.classList.contains('model-chip'))!;
  assert.equal(singleChip.tagName, 'span');
  assert.equal(singleChip.classList.contains('editable'), false);

  const singleStream = singleBody.findById('drawer-unified-stream')!;
  assert.match(singleStream.textContent, /完工结论/);
  assert.match(singleStream.textContent, /全部完成，所有回归测试均已绿灯通过/);
  assert.ok(singleStream.descendants().some(el => el.classList.contains('artifact-chip') && el.dataset.refKind === 'pr'));

  singleBody.findById('drawer-focus-chat-toggle')!.click();
  assert.equal(h.getEl('dr-body').findById('drawer-focus-action-banner'), null, 'awaiting_coordinator task has no blocking focus action banner');
  h.getEl('dr-body').findById('drawer-focus-chat-toggle')!.click();

  const activeManualDet = h.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  activeManualDet.descendants().find(el => el.tagName === 'button' && el.dataset.manualArchiveSubmit === 'close')!.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-single/lifecycle');
  assert.deepEqual(h.posts.at(-1)?.body.lifecycle, {
    kind: 'close',
    outcome: 'delivered',
    summary: '全部完成，所有回归测试均已绿灯通过。',
    autoFinishWorkers: false,
  });

  const reopenDet = h.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  assert.equal(reopenDet.dataset.detailKey, 'manual-reopen:biz-single');
  assert.equal(reopenDet.open, false);
  assert.match(reopenDet.textContent, /重新打开此业务任务…/);
  const reopenInput = reopenDet.descendants().find(el => el.dataset.manualArchiveField === 'reopen')!;
  reopenInput.value = '补充后续回归';
  reopenInput.dispatch('input');
  reopenDet.descendants().find(el => el.tagName === 'button' && el.dataset.manualArchiveSubmit === 'reopen')!.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/business-tasks/biz-single/lifecycle');
  assert.deepEqual(h.posts.at(-1)?.body.lifecycle, { kind: 'reopen', status: 'open', summary: '补充后续回归' });

  const ro = createDetailHarness({ interactive: false });
  await flush();
  ro.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-single')!.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();
  const roManualDet = ro.getEl('dr-body').descendants().find(el => el.classList.contains('manual-archive-disclosure'))!;
  assert.ok(roManualDet);
  assert.equal(roManualDet.descendants().some(el => el.tagName === 'textarea' || el.tagName === 'button'), false, 'read-only hides manual archive write controls');
  assert.match(roManualDet.textContent, /只读模式/);
});

test('unified stream target switching, history pin/dismiss, focus mode with decision banner, always-ready bottom composer bar, effort picker, and drawer drag resize', async () => {
  const h = createDetailHarness({ interactive: true });
  await flush();

  const multiRowWrap = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-multi')!;
  multiRowWrap.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();

  const body = h.getEl('dr-body');
  const foot = h.getEl('dr-foot');

  assert.equal(foot.findById('drawer-qcmd-expand'), null);
  assert.ok(foot.findById('drawer-composer-input'), 'composer input is immediately ready on open');
  assert.match(foot.findById('drawer-composer-target-label')!.textContent, /发给：当前执行者/);

  const targetChips = body.descendants().filter(el => el.classList.contains('ask-target-chip'));
  assert.equal(targetChips.length, 2, 'unified stream defaults to only 当前执行者 and 项目协调者');
  assert.equal(targetChips[0]!.dataset.targetKey, 'worker:w-current');
  assert.equal(targetChips[0]!.classList.contains('active'), true);

  const askBeforeBtn = body.descendants().find(el => el.id === 'drawer-ask-before-decide')!;
  assert.ok(askBeforeBtn);
  askBeforeBtn.click();
  assert.match(foot.findById('drawer-composer-target-label')!.textContent, /发给：当前执行者/);

  const streamText = body.findById('drawer-unified-stream')!.textContent;
  assert.match(streamText, /旧工程导入会受影响吗/);
  assert.match(streamText, /无影响，历史合法通道完全走原校验路径/);

  body.descendants().find(el => el.dataset.priorToggle === 'true')!.click();
  const askPriorBtn = h.getEl('dr-body').descendants().find(el => el.dataset.workerRole === 'prior')!.descendants().find(el => el.classList.contains('round-ask-btn'))!;
  assert.equal(askPriorBtn.textContent, '查看对话 / 追问');
  askPriorBtn.click();

  const chipsWithHist = h.getEl('dr-body').descendants().filter(el => el.classList.contains('ask-target-chip'));
  assert.equal(chipsWithHist.length, 3);
  const histChip = chipsWithHist.find(c => c.classList.contains('history-chip'))!;
  assert.ok(histChip);
  assert.match(h.getEl('dr-body').findById('drawer-unified-stream')!.textContent, /首轮初查确认属于纯后端契约问题/);
  assert.match(foot.findById('drawer-composer-target-label')!.textContent, /发给：历史 ·/);

  histChip.descendants().find(el => el.classList.contains('ask-chip-dismiss'))!.click();
  assert.equal(h.getEl('dr-body').descendants().filter(el => el.classList.contains('ask-target-chip')).length, 2);

  h.getEl('dr-body').findById('drawer-focus-chat-toggle')!.click();
  assert.equal(h.getEl('dr-body').classList.contains('focus-chat'), true);
  assert.equal(h.getEl('dr-body').descendants().some(el => el.classList.contains('overview-top')), false);
  const decStrip = h.getEl('dr-body').findById('drawer-focus-action-banner')!;
  assert.ok(decStrip);
  assert.match(decStrip.textContent, /待你拍板：是否授权创建 #1482 打包 PR/);
  decStrip.descendants().find(el => el.tagName === 'button')!.click();
  assert.equal(h.getEl('dr-body').classList.contains('focus-chat'), false);
  assert.equal(h.getEl('dr-body').descendants().some(el => el.classList.contains('overview-top')), true);

  const input = foot.findById('drawer-composer-input')!;
  input.value = '确认边界测试覆盖率';
  input.dispatch('input');
  foot.findById('drawer-composer-send')!.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/tasks/w-current/messages');
  assert.equal(h.posts.at(-1)?.body.mirrorToFeishu, false);

  h.getEl('dr-body').descendants().find(el => el.dataset.targetKey === 'coord:proj-1:biz-multi')!.click();
  assert.match(foot.findById('drawer-composer-target-label')!.textContent, /发给：项目协调者/);
  assert.match(h.getEl('dr-body').findById('drawer-unified-stream')!.textContent, /只等你的确认即可建 PR/);
  const coordInp = foot.findById('drawer-composer-input')!;
  coordInp.value = '准备打包 1482 和 1487';
  coordInp.dispatch('input');
  foot.findById('drawer-composer-send')!.click();
  await flush();
  assert.equal(h.posts.at(-1)?.url, '/api/projects/proj-1/messages');
  assert.equal(h.posts.at(-1)?.body.businessTaskId, 'biz-multi');

  const headChip = h.getEl('dr-head').descendants().find(el => el.classList.contains('model-chip') && el.classList.contains('editable'))!;
  assert.ok(headChip);
  headChip.click();
  const pop = h.bodyEl.findById('effort-popover')!;
  assert.ok(pop, 'effort popover opens on clicking editable model chip');
  const effOpts = pop.descendants().filter(el => el.classList.contains('effort-opt'));
  assert.deepEqual(effOpts.map(o => o.dataset.effort), ['low', 'medium', 'high', 'xhigh']);

  effOpts.find(o => o.dataset.effort === 'xhigh')!.click();
  await flush();
  const effPost = h.posts.find(p => p.url === '/api/tasks/w-current/reasoning-effort');
  assert.ok(effPost);
  assert.equal(effPost.body.reasoningEffort, 'xhigh');
  assert.match(h.getEl('toast').textContent, /下一回合生效/);
  assert.match(h.getEl('dr-head').textContent, /推理 极高/);
  assert.match(h.getEl('dr-body').textContent, /推理 极高/);

  const drawer = h.getEl('detail-drawer');
  drawer.widthRect = 760;
  const handle = h.getEl('drawer-resize-handle');
  handle.dispatch('mousedown', { clientX: 680, preventDefault() {} });
  for (const fn of h.winListeners.get('mousemove') ?? []) fn({ clientX: 460 });
  for (const fn of h.winListeners.get('mouseup') ?? []) fn({});
  assert.equal(h.storage.get('agent-loop-drawer-width'), '980');
  assert.equal(drawer.styleVars.get('--drawer-width'), '980px');
  assert.equal(h.getEl('dr-head').findById('drawer-wide-btn')!.textContent, '还原宽度');

  handle.dispatch('dblclick');
  assert.equal(h.storage.get('agent-loop-drawer-width'), '760');
  assert.equal(drawer.styleVars.get('--drawer-width'), '760px');
  assert.equal(h.getEl('dr-head').findById('drawer-wide-btn')!.textContent, '加宽');

  const ro = createDetailHarness({ interactive: false });
  await flush();
  ro.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-multi')!.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();
  const roHeadChip = ro.getEl('dr-head').descendants().find(el => el.classList.contains('model-chip'))!;
  assert.equal(roHeadChip.tagName, 'span');
  assert.equal(roHeadChip.classList.contains('editable'), false);
  assert.equal(ro.getEl('dr-foot').findById('drawer-composer-input')!.disabled, true);
  assert.equal(ro.getEl('dr-foot').findById('drawer-composer-send')!.disabled, true);
});

test('scroll jump regression on unified stream: unchanged poll skips rebuild, scrolled-up stream keeps scrollTop and shows new-reply pill, near-bottom and send follow bottom', async () => {
  const h = createDetailHarness({ interactive: true });
  await flush();

  const multiRowWrap = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-multi')!;
  multiRowWrap.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();

  const body = h.getEl('dr-body');
  const foot = h.getEl('dr-foot');

  const initialStream = body.findById('drawer-unified-stream')!;
  assert.ok(initialStream);
  assert.equal(initialStream.scrollTop, initialStream.scrollHeight, 'initial open scrolls unified stream to bottom');

  initialStream.scrollHeight = 900;
  initialStream.clientHeight = 260;
  initialStream.scrollTop = 40;
  initialStream.dispatch('scroll');

  await h.triggerPoll();
  const streamAfterNoopPoll = body.findById('drawer-unified-stream')!;
  assert.strictEqual(streamAfterNoopPoll, initialStream, 'unchanged poll must NOT rebuild #dr-body / unified stream DOM');
  assert.equal(streamAfterNoopPoll.scrollTop, 40, 'scrollTop stays at 40 across unchanged poll');

  h.pushWorkerChat({ id: 'dc-3', role: 'assistant', text: '新增一条后台回复内容', createdAt: 5100, channel: 'dashboard' });
  await h.reloadDrawer();

  const streamAfterNewMsg = body.findById('drawer-unified-stream')!;
  assert.equal(streamAfterNewMsg.scrollTop, 40, 'new assistant reply while scrolled up must NOT yank scrollTop to bottom');
  const newReplyBtn = body.findById('drawer-unified-new-reply-btn')!;
  assert.ok(newReplyBtn);
  assert.equal(newReplyBtn.hidden, false, 'floating new-reply pill must appear when user is reading history');
  assert.match(newReplyBtn.textContent, /查看新回复/);

  streamAfterNewMsg.scrollHeight = 1100;
  streamAfterNewMsg.clientHeight = 260;
  newReplyBtn.click();
  assert.equal(streamAfterNewMsg.scrollTop, 1100, 'clicking new-reply pill scrolls to bottom');
  assert.equal(newReplyBtn.hidden, true, 'clicking new-reply pill hides the pill');

  h.pushWorkerChat({ id: 'dc-4', role: 'assistant', text: '用户在底部时应自动跟到底部', createdAt: 5200, channel: 'dashboard' });
  await h.reloadDrawer();
  const streamFollowing = body.findById('drawer-unified-stream')!;
  assert.equal(streamFollowing.scrollTop, streamFollowing.scrollHeight, 'near-bottom state auto-follows new replies');
  assert.equal(body.findById('drawer-unified-new-reply-btn')!.hidden, true);

  streamFollowing.scrollHeight = 1200;
  streamFollowing.clientHeight = 260;
  streamFollowing.scrollTop = 20;
  streamFollowing.dispatch('scroll');
  const input = foot.findById('drawer-composer-input')!;
  input.value = '再确认一下超时策略';
  input.dispatch('input');
  foot.findById('drawer-composer-send')!.click();
  await flush();
  const streamAfterSend = body.findById('drawer-unified-stream')!;
  assert.equal(streamAfterSend.scrollTop, streamAfterSend.scrollHeight, 'submitting a new user message forces scroll to bottom');
});

test('L3 stream scrollTop, open <details> state, 5-column horizontal board scroll, and active text selection survive poll re-renders', async () => {
  const h = createDetailHarness({ interactive: true });
  await flush();

  h.getEl('view-board-btn').click();
  const mainScroll = h.getEl('main-scroll');
  mainScroll.scrollTop = 140;
  const gridBefore = h.getEl('board-host').descendants().find(el => el.classList.contains('board-grid'))!;
  gridBefore.scrollLeft = 210;

  h.setMultiUpdatedAt(5500);
  await h.triggerPoll();
  const gridAfter = h.getEl('board-host').descendants().find(el => el.classList.contains('board-grid'))!;
  assert.equal(gridAfter.scrollLeft, 210, '5-column board horizontal scrollLeft is preserved across poll rebuild');
  assert.equal(mainScroll.scrollTop, 140, 'main-scroll scrollTop is preserved across poll rebuild');

  h.getEl('view-list-btn').click();
  const multiRowWrap = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-multi')!;
  multiRowWrap.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();

  const drBody = h.getEl('dr-body');
  drBody.scrollTop = 180;
  const goalDet = drBody.descendants().find(el => el.dataset.detailKey === 'goal-raw:biz:biz-multi')!;
  const workerDet = drBody.descendants().find(el => el.dataset.detailKey === 'worker-prompt:w-current');
  assert.ok(goalDet);
  assert.equal(workerDet, undefined, 'machine delegation prompt disclosure must be completely removed');
  goalDet.open = true;
  goalDet.dispatch('toggle');

  h.setMultiUpdatedAt(6000);
  await h.reloadDrawer();
  assert.equal(drBody.scrollTop, 180, 'drawer body scrollTop survives rebuild');
  assert.equal(drBody.descendants().find(el => el.dataset.detailKey === 'goal-raw:biz:biz-multi')!.open, true, 'goal <details> stays open');

  const nodeInsideBody = drBody.descendants()[0]!;
  h.setSelection({ isCollapsed: false, toString: () => '选中的文本', anchorNode: nodeInsideBody, focusNode: nodeInsideBody });
  h.setMultiUpdatedAt(6200);
  await h.triggerPoll();
  assert.strictEqual(drBody.descendants()[0], nodeInsideBody, 'poll must skip destructive rebuild while user has active text selection inside container');
  h.setSelection(null);

  h.getEl('dr-head').findById('drawer-tab-diagnostics')!.click();
  const l3Box = drBody.findById('l3-stream-box')!;
  assert.ok(l3Box);
  l3Box.scrollHeight = 800;
  l3Box.clientHeight = 240;
  l3Box.scrollTop = 120;
  l3Box.dispatch('scroll');

  h.emitSse('execution', {
    taskId: 'w-current',
    threadId: 'thr-curr',
    key: 'sse-3',
    kind: 'agent_delta',
    type: 'NARRATIVE',
    label: '实时日志',
    text: '补充事件 3',
    createdAt: 6300,
    seq: 3,
  });
  const l3BoxAfterSse = drBody.findById('l3-stream-box')!;
  assert.equal(l3BoxAfterSse.scrollTop, 120, 'L3 stream keeps scrollTop across SSE re-render when not following bottom');
  assert.match(l3BoxAfterSse.textContent, /补充事件 3/);
});

test('safe Markdown renderer is immediately visible in unified stream with zero extra clicks', async () => {
  const h = createDetailHarness({ interactive: true });
  h.setWorkerChats([
    { id: 'm-1', role: 'user', text: '请给出 **串口依赖** 排查结论', createdAt: 4900, channel: 'dashboard' },
    {
      id: 'm-2',
      role: 'assistant',
      text: [
        '### 排查结论',
        '',
        '请安装 **`com0com`** 驱动并参考 [PR #109](https://github.com/mingtaojin/agent-loop/pull/109)。',
        '本地配置见 [secret](file:///etc/passwd) 与 [xss](javascript:alert(1)) 以及 <script>alert("xss")</script>。',
        '',
        '> 仅需在 QA 节点执行一次安装',
        '',
        '- 检查驱动签名',
        '- 验证 COM3 环回',
        '',
        '1. 第一步重启服务',
        '2. 第二步运行冒烟测试',
        '',
        '---',
        '',
        '```ts',
        'const port = "COM3";',
        '```',
      ].join('\n'),
      createdAt: 4950,
      channel: 'dashboard',
    },
  ]);
  await flush();

  const multiRowWrap = h.getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-multi')!;
  multiRowWrap.descendants().find(el => el.tagName === 'button' && el.textContent === '详情')!.click();
  await flush();

  const streamEl = h.getEl('dr-body').findById('drawer-unified-stream')!;
  const botBody = streamEl.descendants().find(el => el.classList.contains('md-body'))!;
  assert.ok(botBody);

  const h3 = botBody.descendants().find(el => el.classList.contains('md-h3'))!;
  assert.ok(h3);
  assert.equal(h3.textContent, '排查结论');

  assert.ok(botBody.descendants().some(el => el.tagName === 'strong' && el.textContent.includes('com0com')));
  assert.ok(botBody.descendants().some(el => el.classList.contains('md-code') && el.textContent === 'com0com'));
  assert.ok(botBody.descendants().some(el => el.tagName === 'blockquote' && el.classList.contains('md-quote') && el.textContent.includes('仅需在 QA 节点执行一次安装')));
  assert.equal(botBody.descendants().filter(el => el.tagName === 'ul' && el.classList.contains('md-list')).length, 1);
  assert.equal(botBody.descendants().filter(el => el.tagName === 'ol' && el.classList.contains('md-list')).length, 1);
  assert.ok(botBody.descendants().some(el => el.tagName === 'hr' && el.classList.contains('md-hr')));
  const pre = botBody.descendants().find(el => el.tagName === 'pre' && el.classList.contains('md-pre'))!;
  assert.ok(pre);
  assert.match(pre.textContent, /const port = "COM3";/);

  const links = botBody.descendants().filter(el => el.tagName === 'a');
  assert.equal(links.length, 1, 'only https:// link may render as clickable <a>');
  assert.equal(links[0]!.href, 'https://github.com/mingtaojin/agent-loop/pull/109');
  assert.equal(links[0]!.target, '_blank');
  assert.equal(links[0]!.rel, 'noreferrer');
  assert.ok(botBody.descendants().some(el => el.tagName === 'code' && el.textContent === 'secret'), 'file:// link degrades to safe <code>');
  assert.ok(botBody.descendants().some(el => el.tagName === 'code' && el.textContent === 'xss'), 'javascript: link degrades to safe <code>');
  assert.equal(botBody.descendants().some(el => el.tagName === 'script'), false, 'raw <script> must never become a script element');
  assert.match(botBody.textContent, /<script>alert\("xss"\)<\/script>/);
});
