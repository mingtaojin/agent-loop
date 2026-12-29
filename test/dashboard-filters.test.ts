import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { businessTaskIdSchema } from '../src/domain.js';
import type { BusinessTaskCard, BusinessWorkerRow, ProjectDashboard, ProjectTaskCard } from '../src/dashboard/reader.js';
import {
  deriveActorOperational,
  deriveActorSupervisory,
  deriveBusinessRollup,
  deriveBusinessSupervisoryState,
  deriveDecisionSummary,
} from '../src/dashboard/view-model.js';
import type { WorkerSignalSnapshot } from '../src/domain.js';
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
  get childNodes(): MockNodeList<Element> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  get innerText(): string { return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text; }
  append(...children: Element[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: Element[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(name: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  dispatch(name: string, event: unknown = {}) { for (const fn of this.listeners.get(name) ?? []) fn(event); }
  click() { this.dispatch('click', { stopPropagation() {} }); }
  descendants(): Element[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(cls: string): Element[] {
    const name = cls.replace(/^\./, '');
    return this.descendants().filter(el => el.classList.contains(name));
  }
}

function makeTask(input: {
  id: string;
  projectId: string;
  role: 'coordinator' | 'worker';
  title: string;
  status: ProjectTaskCard['status'];
  executionStatus?: ProjectTaskCard['executionStatus'];
  formalCompletion?: 'active' | 'delivered' | 'superseded' | 'terminated';
  requests?: { kind: string; prompt: string }[];
  threadNode?: string | null;
  updatedAt?: number;
}): ProjectTaskCard {
  const formalCompletion = input.formalCompletion ?? 'active';
  const executionStatus = input.executionStatus ?? (input.status === 'running' ? 'running' : 'idle');
  const requests = input.requests ?? [];
  const lifecycle: ProjectTaskCard['lifecycle'] = formalCompletion === 'active'
    ? { kind: 'active' }
    : { kind: 'completed', outcome: formalCompletion, summary: 'Done', deliveryReferences: [], at: 100, operationId: 'op', inboxSequence: 0, pendingInputIds: [] };
  const operational = deriveActorOperational({
    role: input.role,
    status: input.status,
    executionStatus,
    formalCompletion,
    reason: null,
    requests,
    recovery: { attempts: input.status === 'failed' ? 2 : 0, lastError: input.status === 'failed' ? 'Connection lost' : null },
    chatId: 'oc_' + input.id,
  });
  const supervisory = deriveActorSupervisory({
    status: input.status,
    executionStatus,
    formalCompletion,
    reason: null,
    requests: requests.map((r, i) => ({ id: `req-${input.id}-${i}`, kind: r.kind, prompt: r.prompt, connectionEpoch: 'ep-1' })),
    recovery: { attempts: input.status === 'failed' ? 2 : 0, lastError: input.status === 'failed' ? 'Connection lost' : null },
    updatedAt: input.updatedAt ?? 100,
    completedAt: lifecycle.kind === 'completed' ? lifecycle.at : null,
  });
  return {
    id: input.id,
    projectId: input.projectId,
    role: input.role,
    title: input.title,
    displayTitle: input.title,
    sourceLabel: input.role === 'coordinator' ? '协调者' : '派单',
    sourceKind: input.role === 'coordinator' ? 'coordinator' : 'dispatch',
    sourceUrl: null,
    repository: null,
    issueId: null,
    status: input.status,
    executionStatus,
    reason: null,
    lifecycle,
    workSummary: { kind: 'no-record' },
    threadId: 'thr-' + input.id,
    threadBackend: 'codex',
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
    execution: { backend: 'codex', node: input.threadNode || 'local', model: 'gpt-5.4', reasoningEffort: 'high', allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'] },
    interruptCards: [],
    openDecisions: [],
    nextReminder: null,
    watchdog: null,
    currentPlan: null,
    operational,
    supervisory,
    decisionSummary: deriveDecisionSummary({ supervisory }),
  };
}

function workerRowFromCard(card: ProjectTaskCard): BusinessWorkerRow {
  return {
    id: card.id,
    title: card.title,
    displayTitle: card.displayTitle,
    role: 'worker',
    status: card.status,
    executionStatus: card.executionStatus,
    formalCompletion: card.lifecycle.kind === 'completed' ? card.lifecycle.outcome : 'active',
    summary: { kind: 'no-record', source: '', text: '', at: null },
    updatedAt: card.updatedAt,
    threadNode: card.threadNode,
    execution: card.execution,
    watchdog: card.watchdog,
    currentPlan: card.currentPlan,
    operational: card.operational,
    supervisory: card.supervisory,
    decisionSummary: card.decisionSummary,
  };
}

function workerSignalFromCard(card: ProjectTaskCard): WorkerSignalSnapshot {
  const firstReq = card.requests[0];
  return {
    taskId: card.id,
    assignmentStatus: card.lifecycle.kind === 'completed' ? card.lifecycle.outcome : 'active',
    runtimeStatus: card.status,
    executionStatus: card.executionStatus,
    pendingRequest: firstReq
      ? {
          kind: (firstReq.kind === 'approval' || firstReq.kind === 'permissions' || firstReq.kind === 'question' ? firstReq.kind : 'unsupported'),
          prompt: firstReq.prompt,
          observedAt: card.updatedAt,
        }
      : null,
    uncertainBarrierCount: card.uncertainBarrierCount,
    oldestUncertainBarrierAt: null,
    watchdog: card.watchdog,
    slotQueued: null,
    nextReminder: card.nextReminder,
    reason: card.reason,
    recoveryAttempts: card.recovery.attempts,
    recoveryLastError: card.recovery.lastError,
    updatedAt: card.updatedAt,
    completedAt: card.lifecycle.kind === 'completed' ? card.lifecycle.at : null,
  };
}

function makeBusiness(
  id: string,
  title: string,
  project: { id: string; name: string },
  workers: ProjectTaskCard[],
  state: {
    declaredStatus?: BusinessTaskCard['declaredStatus'];
    waitingCategory?: BusinessTaskCard['waitingCategory'];
    waitingSummary?: string;
    closureOutcome?: BusinessTaskCard['closureOutcome'];
    statusNote?: string;
    summary?: string;
  } = {},
): BusinessTaskCard {
  const declaredStatus = state.declaredStatus ?? 'open';
  const waitingCategory = state.waitingCategory ?? null;
  const waitingSummary = state.waitingSummary ?? '';
  const closureOutcome = state.closureOutcome ?? null;
  const statusNote = state.statusNote ?? '';
  const summary = state.summary ?? title;
  const rows = workers.map(workerRowFromCard);
  const updatedAt = Math.max(100, ...rows.map(v => v.updatedAt));
  const { derived, supervisory } = deriveBusinessSupervisoryState({
    declaredStatus,
    waitingCategory,
    waitingSummary,
    statusNote,
    closureOutcome,
    summary,
    statusUpdatedAt: updatedAt,
    createdAt: 10,
    updatedAt,
    activeDependencies: [],
    workers: workers.map(workerSignalFromCard),
    openDecisions: [],
  });
  return {
    id: businessTaskIdSchema.parse(id),
    projectId: project.id,
    title,
    goal: '',
    version: 1,
    source: { kind: 'manual', createdAt: 10 },
    declaredStatus,
    derivedSubStatus: derived.derivedSubStatus,
    waitingCategory,
    waitingSummary,
    statusNote,
    closureOutcome,
    summary,
    deliverables: [],
    issueIds: [],
    watches: [],
    dependencies: [],
    dependents: [],
    idleActiveWorkerCount: workers.filter(w => w.lifecycle.kind !== 'completed' && w.status !== 'running' && w.executionStatus !== 'running').length,
    statusUpdatedAt: updatedAt,
    statusAuthorTaskId: 'coord-' + project.id,
    owner: { taskId: 'coord-' + project.id, title: project.name + ' Coordinator' },
    project: { id: project.id, name: project.name, directory: '/' + project.id },
    workers: rows,
    openDecisions: [],
    counts: {
      taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
      executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
      formalCompletion: { active: 0, delivered: 0, superseded: 0, terminated: 0 },
    },
    rollup: deriveBusinessRollup({ declaredStatus, closureOutcome, statusNote, summary }, rows.map(v => v.operational)),
    supervisory,
    decisionSummary: deriveDecisionSummary({ supervisory, declaredStatus, waitingCategory, waitingSummary, closureOutcome, statusNote, businessSummary: summary }),
    updatedAt,
  };
}

test('v3 workbench filters by project, KPI status, unit kind, pending-only, keyword search (auto-expanding archived), and switches between list & 4-column board', async () => {
  const elements = new Map<string, Element>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new Element('div'); el.id = id; elements.set(id, el); }
    return el;
  };
  const orchid = { id: 'proj-orchid', name: 'Orchid' };
  const pine = { id: 'proj-pine', name: 'Pine' };

  const coordO = makeTask({ id: 'coord-proj-orchid', projectId: orchid.id, role: 'coordinator', title: 'Orchid Coord', status: 'idle' });
  const coordP = makeTask({ id: 'coord-proj-pine', projectId: pine.id, role: 'coordinator', title: 'Pine Coord', status: 'idle' });
  const wRun = makeTask({ id: 'w-run', projectId: orchid.id, role: 'worker', title: '运行中接口优化', status: 'running', threadNode: 'mac-mini', updatedAt: 300 });
  const wAppr = makeTask({ id: 'w-appr', projectId: orchid.id, role: 'worker', title: '审批变更脚本', status: 'paused', requests: [{ kind: 'approval', prompt: 'Approve script' }], updatedAt: 400 });
  const wSolo = makeTask({ id: 'w-solo', projectId: pine.id, role: 'worker', title: '独立探针任务', status: 'failed', executionStatus: 'failed', threadNode: 'win-qa', updatedAt: 500 });
  const wDone = makeTask({ id: 'w-done', projectId: pine.id, role: 'worker', title: '已完成发布归档', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered', updatedAt: 200 });

  const bizRun = makeBusiness('biz-run', '接口延迟优化', orchid, [wRun]);
  const bizAppr = makeBusiness('biz-appr', '生产配置审批', orchid, [wAppr]);
  const bizArch = makeBusiness('biz-arch', '历史已交付需求', pine, [wDone], {
    declaredStatus: 'closed',
    closureOutcome: 'delivered',
    summary: '已上线验收',
  });

  const projects: ProjectDashboard[] = [
    { id: orchid.id, name: orchid.name, directory: '/orchid', coordinatorTaskId: coordO.id, triageIssueCount: 0, activeRuleCount: 0, activeNoteCount: 0, members: [], tasks: [coordO, wRun, wAppr] },
    { id: pine.id, name: pine.name, directory: '/pine', coordinatorTaskId: coordP.id, triageIssueCount: 0, activeRuleCount: 0, activeNoteCount: 0, members: [], tasks: [coordP, wSolo, wDone] },
  ];

  const context = createContext({
    document: {
      documentElement: new Element('html'),
      getElementById: getEl,
      createElement: (tag: string) => new Element(tag),
      createDocumentFragment: () => new Element('fragment'),
      querySelectorAll: () => new MockNodeList<Element>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async () => ({
      ok: true,
      status: 200,
      headers: new Map(),
      json: async () => ({
        now: 10_000,
        interactive: true,
        runtime: { pid: 1, status: 'running', lastSeenAt: 9_800, intervalMs: 2000 },
        projects,
        tasks: [coordO, coordP, wRun, wAppr, wSolo, wDone],
        businessTasks: [bizRun, bizAppr, bizArch],
        unassociatedWorkers: [wSolo],
        decisions: [],
      }),
    }),
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(r => setImmediate(r));
  await new Promise<void>(r => setImmediate(r));

  const visibleRowIds = () => getEl('board-host').querySelectorAll('.m-item-wrap').map(el => el.dataset.itemId);

  // 1. Default view shows 3 active items (archived collapsed by default) + remote node badge rendered
  assert.deepEqual(new Set(visibleRowIds()), new Set(['biz:biz-appr', 'worker:w-solo', 'biz:biz-run']));
  const remoteBadges = getEl('board-host').querySelectorAll('.node-badge-remote');
  assert.ok(remoteBadges.some(b => b.textContent === 'mac-mini'));
  assert.ok(remoteBadges.some(b => b.textContent === 'win-qa'));

  // 2. Project filter isolates Orchid vs Pine
  const projSel = getEl('project-filter');
  projSel.value = orchid.id;
  projSel.dispatch('change');
  assert.deepEqual(new Set(visibleRowIds()), new Set(['biz:biz-appr', 'biz:biz-run']));

  projSel.value = '';
  projSel.dispatch('change');

  // 3. Only-pending toggle keeps needs_decision + blocked(requiresTriage)
  getEl('only-pending-btn').click();
  assert.deepEqual(new Set(visibleRowIds()), new Set(['biz:biz-appr', 'worker:w-solo']));
  getEl('only-pending-btn').click();

  // 4. Kind filter isolates standalone workers
  const kindSel = getEl('kind-select');
  kindSel.value = 'standalone_worker';
  kindSel.dispatch('change');
  assert.deepEqual(visibleRowIds(), ['worker:w-solo']);
  kindSel.value = 'all';
  kindSel.dispatch('change');

  // 5. Keyword search auto-expands archived items matching query
  const searchInp = getEl('search-input');
  searchInp.value = '历史已交付';
  searchInp.dispatch('input');
  assert.deepEqual(visibleRowIds(), ['biz:biz-arch']);
  searchInp.value = '';
  searchInp.dispatch('input');

  getEl('view-board-btn').click();
  assert.equal(getEl('board-host').querySelectorAll('.board-col').length, 4);
  assert.equal(getEl('board-host').querySelectorAll('.b-card').length, 3);
});
