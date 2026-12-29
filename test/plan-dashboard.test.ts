import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  deriveActorOperational,
  deriveActorPlanView,
  type ActorOperationalInput,
  type ActorPlanView,
} from '../src/dashboard/view-model.js';
import type { WatchdogStallState, WatchdogStatusSource } from '../src/domain.js';
import {
  createPlanUpdateEvent,
  parseStoredExecutionPlan,
  type VisibleExecution,
} from '../src/execution-events.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { testExecution } from './test-config.js';

function actorInput(patch: Partial<ActorOperationalInput> = {}): ActorOperationalInput {
  return {
    role: 'worker',
    status: 'running',
    executionStatus: 'running',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: null,
    coordinatorChatId: null,
    sourceUrl: null,
    interruptCards: [],
    nextReminder: null,
    ...patch,
  };
}

class MutableWatchdogSource implements WatchdogStatusSource {
  private rev = 0;
  private readonly entries = new Map<string, WatchdogStallState>();

  revision(): number {
    return this.rev;
  }

  get(taskId: string): WatchdogStallState | null {
    return this.entries.get(taskId) ?? null;
  }

  snapshot(): ReadonlyMap<string, WatchdogStallState> {
    return new Map(this.entries);
  }

  set(state: WatchdogStallState): void {
    this.entries.set(state.taskId, state);
    this.rev++;
  }

  delete(taskId: string): void {
    if (this.entries.delete(taskId)) this.rev++;
  }
}

class DomEl {
  private _children: DomEl[] = [];
  private _text = '';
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
  get lastElementChild(): DomEl | null { return this._children.length ? this._children[this._children.length - 1]! : null; }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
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
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
  querySelectorAll(selector: string): DomEl[] {
    const trimmed = selector.trim();
    if (!trimmed.startsWith('.')) {
      return this.descendants().filter(el => el.tagName.toLowerCase() === trimmed.toLowerCase());
    }
    const classes = trimmed.split('.').filter(Boolean);
    return this.descendants().filter(el => classes.every(cls => el.classList.contains(cls)));
  }
}

async function readFirstSseEvent(
  url: string,
  predicate: (eventName: string, data: Record<string, unknown>) => boolean,
  trigger: () => void,
  timeoutMs = 5_000,
): Promise<{ eventName: string; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.ok(res.body);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    setTimeout(trigger, 20);
    while (true) {
      const { value, done } = await reader.read();
      if (done) throw new Error('SSE stream closed before matching event arrived');
      buffer += decoder.decode(value, { stream: true });
      let splitIdx = buffer.indexOf('\n\n');
      while (splitIdx !== -1) {
        const block = buffer.slice(0, splitIdx);
        buffer = buffer.slice(splitIdx + 2);
        splitIdx = buffer.indexOf('\n\n');
        let eventName = 'message';
        let dataLine = '';
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim();
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        try {
          const parsed = JSON.parse(dataLine) as Record<string, unknown>;
          if (predicate(eventName, parsed)) {
            controller.abort();
            return { eventName, data: parsed };
          }
        } catch {}
      }
    }
  } finally {
    clearTimeout(timer);
  }
}

test('ADR 0028 boundary: no file in src/dashboard/ imports from src/control/', async () => {
  const dashboardDir = resolve('src/dashboard');
  const files = (await readdir(dashboardDir)).filter(name => name.endsWith('.ts'));
  assert.ok(files.length > 0);
  for (const file of files) {
    const source = await readFile(join(dashboardDir, file), 'utf8');
    assert.doesNotMatch(
      source,
      /(?:from\s+['"][^'"]*control\/|import\s*\(\s*['"][^'"]*control\/)/,
      `${file} must not import from src/control/ (ADR 0028)`,
    );
  }
});

test('deriveActorPlanView computes progress metrics and Watchdog stall linkage with proper precedence', () => {
  const runningPlanEvent = createPlanUpdateEvent({
    threadId: 'thr-1',
    turnId: 'turn-1',
    steps: [
      { title: 'Inspect codebase', status: 'done' },
      { title: 'Implement projection', status: 'done' },
      { title: 'Run integration tests', status: 'in_progress' },
      { title: 'Verify UI in VM', status: 'pending' },
      { title: 'Finalize checks', status: 'pending' },
    ],
    explanation: 'Wave 3 plan',
    createdAt: 10_000,
  })!;
  const visiblePlan: VisibleExecution = {
    ...runningPlanEvent,
    key: 'plan-key',
    seq: 1,
    taskId: 'w-1',
  };

  // 1. Healthy running plan.
  const healthyOp = deriveActorOperational(actorInput({ watchdog: null }));
  const healthyView = deriveActorPlanView(visiblePlan, healthyOp, 'turn-1');
  assert.ok(healthyView);
  assert.equal(healthyView.completedCount, 2);
  assert.equal(healthyView.totalCount, 5);
  assert.equal(healthyView.inProgressCount, 1);
  assert.equal(healthyView.pendingCount, 2);
  assert.equal(healthyView.currentStepIndex, 2);
  assert.equal(healthyView.currentStepTitle, 'Run integration tests');
  assert.equal(healthyView.currentStepStartedAt, 10_000);
  assert.equal(healthyView.hasActiveStep, true);
  assert.equal(healthyView.isAllCompleted, false);
  assert.equal(healthyView.stalled, false);
  assert.equal(healthyView.stallLevel, null);
  assert.equal(healthyView.stallLabel, null);
  assert.equal(healthyView.stallDetail, null);

  // 2. Running plan + Watchdog warn / hard_warn.
  const warnWatchdog: WatchdogStallState = {
    taskId: 'w-1',
    threadId: 'thr-1',
    turnId: 'turn-1',
    kind: 'stuck_tool',
    level: 'warn',
    sinceAt: 10_000,
    lastActivityAt: 10_000,
    detectedAt: 20_000,
    idleMs: 22 * 60_000,
    stuckTool: { itemId: 'cmd-1', label: '命令 · Bash', text: '$ npm test', startedAt: 10_000 },
    interruptedAt: null,
    message: '工具持续无响应',
  };
  const warnOp = deriveActorOperational(actorInput({ watchdog: warnWatchdog }));
  const warnView = deriveActorPlanView(visiblePlan, warnOp, 'turn-1');
  assert.ok(warnView);
  assert.equal(warnView.stalled, true);
  assert.equal(warnView.stallLevel, 'warn');
  assert.match(warnView.stallLabel ?? '', /疑似卡顿 · 22m/);
  assert.match(warnView.stallDetail ?? '', /\$ npm test/);

  const hardOp = deriveActorOperational(actorInput({
    watchdog: { ...warnWatchdog, level: 'hard_warn', idleMs: 48 * 60_000 },
  }));
  const hardView = deriveActorPlanView(visiblePlan, hardOp, 'turn-1');
  assert.ok(hardView);
  assert.equal(hardView.stalled, true);
  assert.equal(hardView.stallLevel, 'hard_warn');
  assert.match(hardView.stallLabel ?? '', /严重卡顿 · 48m/);

  // 3. Attention outranks stall -> stalled must be false.
  const attentionOp = deriveActorOperational(actorInput({
    requests: [{ kind: 'approval', prompt: 'Approve command?' }],
    watchdog: { ...warnWatchdog, level: 'hard_warn' },
  }));
  const attentionView = deriveActorPlanView(visiblePlan, attentionOp, 'turn-1');
  assert.equal(attentionView?.stalled, false);
  assert.equal(attentionView?.stallLevel, null);

  // 4. All-completed plan -> stalled must be false even if watchdog warns.
  const doneEvent = createPlanUpdateEvent({
    threadId: 'thr-1',
    turnId: 'turn-1',
    steps: [
      { title: 'Step A', status: 'done' },
      { title: 'Step B', status: 'skipped' },
    ],
    createdAt: 20_000,
  })!;
  const doneView = deriveActorPlanView({ ...doneEvent, key: 'k2', seq: 2, taskId: 'w-1' }, hardOp, 'turn-1');
  assert.equal(doneView?.isAllCompleted, true);
  assert.equal(doneView?.hasActiveStep, false);
  assert.equal(doneView?.stalled, false);

  // 5. Strict turn matching: old turn or earlier reconciled turn must NOT inherit current turn's stall; matching reconciled turn DOES.
  const mismatchView = deriveActorPlanView(visiblePlan, warnOp, 'turn-other');
  assert.equal(mismatchView?.stalled, false);
  const earlierReconciledView = deriveActorPlanView(
    { ...visiblePlan, turnId: 'reconciled:1' },
    warnOp,
    'live-turn-3',
  );
  assert.equal(earlierReconciledView?.stalled, false);
  const matchingReconciledView = deriveActorPlanView(
    { ...visiblePlan, turnId: 'reconciled:2:abcdef0123456789' },
    warnOp,
    'reconciled:2:abcdef0123456789',
  );
  assert.equal(matchingReconciledView?.stalled, true);

  // 6. >40 steps where step 41 is in_progress keeps stall linkage active instead of collapsing to 40/40 done.
  const fortyOneEv = createPlanUpdateEvent({
    threadId: 'thr-1',
    turnId: 'turn-1',
    steps: Array.from({ length: 41 }, (_, idx) => ({
      title: `Task ${idx + 1}`,
      status: idx < 40 ? 'done' : 'in_progress',
    })),
    createdAt: 10_000,
  })!;
  const fortyOneView = deriveActorPlanView({ ...fortyOneEv, key: 'k-41', seq: 3, taskId: 'w-1' }, warnOp, 'turn-1');
  assert.equal(fortyOneView?.isAllCompleted, false);
  assert.equal(fortyOneView?.hasActiveStep, true);
  assert.equal(fortyOneView?.currentStepTitle, 'Task 41');
  assert.equal(fortyOneView?.stalled, true);

  // 7. Null or corrupt plan JSON -> null.
  assert.equal(deriveActorPlanView(null, healthyOp, 'turn-1'), null);
  assert.equal(deriveActorPlanView({ ...visiblePlan, text: '{bad json' }, healthyOp, 'turn-1'), null);
});

test('LiveExecution, Reader, and startDashboard preserve workbench ETag 304 on streaming noise, invalidate on plan/watchdog changes, isolate timeline, and stream SSE plan_update', async t => {
  const root = await mkdtemp(join(tmpdir(), 'plan-dashboard-srv-'));
  const store = new ControlPlaneStore(root);
  const execution = new LiveExecution(undefined, 4096, store);
  const watchdog = new MutableWatchdogSource();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1', projectId: 'app', sourceId: 'coord:src', prompt: 'Coordinate App',
    contextDirectory: root, skillPath: null, createdAt: 10,
  });
  store.actors.saveTask({
    ...coord, status: 'idle', executionStatus: 'idle',
    threadId: 'thr-c', threadBackend: 'codex', chatId: 'oc_coord', updatedAt: 50,
  });

  const worker = store.actors.createWorker({
    id: 'w-1', projectId: 'app', sourceId: 'w-1:src', prompt: 'Implement live todo',
    dispatchedAt: 20, dispatchRequestId: 'req-1', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: 20,
  });
  store.actors.saveTask({
    ...worker, status: 'running', executionStatus: 'running',
    threadId: 'thr-w1', threadBackend: 'codex', turnId: 'turn-1', updatedAt: 100,
  });
  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coord.id,
    title: 'Live Todo UI',
    source: { kind: 'manual', createdAt: 15 },
    now: 15,
  });
  store.projects.assignBusinessTask('app', biz.id, worker.id, coord.id);

  // Seed one normal execution event so workSummary / timeline are populated.
  const route = { backend: 'codex' as const, node: 'local' };
  store.actors.recordExecutionEvent('w-1', route, {
    threadId: 'thr-w1',
    turnId: 'turn-1',
    itemId: 'msg-1',
    kind: 'agent_message',
    label: 'Agent',
    text: 'Investigating dashboard architecture',
    createdAt: 1000,
  });

  const server = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1', execution, watchdog });
  t.after(() => server.close());

  type SnapshotPayload = {
    tasks: Array<{ id: string; currentPlan: ActorPlanView | null; latestActivity: { kind: string; text: string } | null; workSummary: { kind: string; event?: { kind: string; text: string } } }>;
    businessTasks: Array<{ id: string; workers: Array<{ id: string; currentPlan: ActorPlanView | null }> }>;
  };

  // 1. Healthy baseline + 304 ETag caching.
  const res1 = await fetch(`${server.url}/api/snapshot?view=workbench`);
  assert.equal(res1.status, 200);
  const etag1 = res1.headers.get('etag');
  assert.ok(etag1);
  const snap1 = await res1.json() as SnapshotPayload;
  assert.equal(snap1.tasks.find(item => item.id === 'w-1')?.currentPlan, null);
  assert.equal(snap1.businessTasks[0]?.workers[0]?.currentPlan, null);

  const resIdle304 = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } });
  assert.equal(resIdle304.status, 304);

  // 2. Streaming agent_delta and tool_start must NOT invalidate ?view=workbench ETag (PR #96 performance).
  execution.publish('w-1', {
    threadId: 'thr-w1', turnId: 'turn-1', itemId: 'delta-1',
    kind: 'agent_start', label: 'Agent', text: 'Streaming ', createdAt: 2000,
  });
  execution.publish('w-1', {
    threadId: 'thr-w1', turnId: 'turn-1', itemId: 'delta-1',
    kind: 'agent_delta', label: 'Agent', text: 'chunks...', createdAt: 2100,
  });
  execution.publish('w-1', {
    threadId: 'thr-w1', turnId: 'turn-1', itemId: 'tool-1',
    kind: 'tool_start', label: '命令 · Bash', text: '$ npm test', createdAt: 2200,
  });
  const resAfterStream = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } });
  assert.equal(resAfterStream.status, 304, 'streaming agent_delta/tool_start must keep workbench 304 intact');

  // Corrupt plan JSON must be ignored without bumping planRevision.
  const revBeforeCorrupt = execution.planRevision();
  execution.publish('w-1', {
    threadId: 'thr-w1', turnId: 'turn-1', itemId: 'plan',
    kind: 'plan_update', label: '任务步骤', text: 'not-valid-json', createdAt: 2300,
  });
  assert.equal(execution.planRevision(), revBeforeCorrupt);

  // 3. Publishing a valid plan_update immediately invalidates ?view=workbench ETag and populates currentPlan.
  const planEv1 = createPlanUpdateEvent({
    threadId: 'thr-w1',
    turnId: 'turn-1',
    steps: [
      { title: 'Read files', status: 'done' },
      { title: 'Build plan dock', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
    ],
    createdAt: 3000,
  })!;
  execution.publish('w-1', planEv1);

  const resPlan = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } });
  assert.equal(resPlan.status, 200);
  const etagPlan = resPlan.headers.get('etag');
  assert.ok(etagPlan && etagPlan !== etag1);
  const snapPlan = await resPlan.json() as SnapshotPayload;
  const workerCard = snapPlan.tasks.find(item => item.id === 'w-1');
  assert.equal(workerCard?.currentPlan?.completedCount, 1);
  assert.equal(workerCard?.currentPlan?.totalCount, 3);
  assert.equal(workerCard?.currentPlan?.currentStepTitle, 'Build plan dock');
  assert.equal(workerCard?.currentPlan?.currentStepStartedAt, 3000);
  assert.equal(workerCard?.currentPlan?.stalled, false);
  assert.equal(snapPlan.businessTasks[0]?.workers[0]?.currentPlan?.completedCount, 1);

  // Identical duplicate plan_update must NOT bump planRevision or invalidate workbench ETag.
  const revBeforeDup = execution.planRevision();
  execution.publish('w-1', planEv1);
  assert.equal(execution.planRevision(), revBeforeDup);
  const resDup304 = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etagPlan } });
  assert.equal(resDup304.status, 304);

  // Merging a follow-up plan_update in the same turn preserves ongoing step startedAt.
  const planEv1Followup = createPlanUpdateEvent({
    threadId: 'thr-w1',
    turnId: 'turn-1',
    steps: [
      { title: 'Read files', status: 'done' },
      { title: 'Build plan dock', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
    ],
    createdAt: 9000,
  })!;
  execution.publish('w-1', planEv1Followup);
  const mergedLivePlan = parseStoredExecutionPlan(execution.latestLivePlan('w-1', 'thr-w1')!.text);
  assert.equal(mergedLivePlan?.currentStepStartedAt, 3000);

  // 4. Watchdog stall transition invalidates ETag and sets currentPlan.stalled = true.
  const resBeforeStall = await fetch(`${server.url}/api/snapshot?view=workbench`);
  const etagBeforeStall = resBeforeStall.headers.get('etag')!;
  watchdog.set({
    taskId: 'w-1',
    threadId: 'thr-w1',
    turnId: 'turn-1',
    kind: 'stuck_tool',
    level: 'warn',
    sinceAt: 3000,
    lastActivityAt: 3000,
    detectedAt: 5000,
    idleMs: 25 * 60_000,
    stuckTool: { itemId: 'tool-1', label: '命令 · Bash', text: '$ npm test', startedAt: 3000 },
    interruptedAt: null,
    message: '工具持续无结束回报',
  });
  const resStalled = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etagBeforeStall } });
  assert.equal(resStalled.status, 200);
  const snapStalled = await resStalled.json() as SnapshotPayload;
  assert.equal(snapStalled.tasks.find(item => item.id === 'w-1')?.currentPlan?.stalled, true);
  assert.equal(snapStalled.tasks.find(item => item.id === 'w-1')?.currentPlan?.stallLevel, 'warn');
  assert.equal(snapStalled.businessTasks[0]?.workers[0]?.currentPlan?.stalled, true);

  // 5. Isolation: plan_update must NOT pollute workSummary, latestActivity, or chat timelines.
  store.actors.recordExecutionEvent('w-1', route, planEv1);
  const reader = new ProjectDashboardReader(store, execution, watchdog);
  const fullOverview = reader.overview();
  const fullWorker = fullOverview.tasks.find(item => item.id === 'w-1')!;
  assert.notEqual(fullWorker.latestActivity?.kind, 'plan_update');
  assert.equal(fullWorker.workSummary.kind === 'event' ? fullWorker.workSummary.event.kind : '', 'tool_start');
  assert.equal(fullWorker.currentPlan?.stalled, true);

  const taskDetail = await reader.taskDetail('w-1');
  assert.ok(taskDetail);
  assert.equal(taskDetail.timeline.some(entry => entry.text.includes('"steps"')), false);

  const taskDetailPage = await reader.taskDetailPage('w-1', { limit: 50, compact: true });
  assert.ok(taskDetailPage);
  assert.equal(taskDetailPage.timeline.some(entry => entry.text.includes('"steps"')), false);

  const bizDetail = await reader.businessTaskDetail(biz.id);
  assert.ok(bizDetail);
  assert.equal(bizDetail.timeline.some(entry => entry.eventKind === 'plan_update' || entry.text.includes('"steps"')), false);

  // 6. SSE /api/events?taskId=... and /api/events?businessTaskId=... both push intact plan_update JSON.
  const planEv2 = createPlanUpdateEvent({
    threadId: 'thr-w1',
    turnId: 'turn-1',
    steps: [
      { title: 'Read files', status: 'done' },
      { title: 'Build plan dock', status: 'done' },
      { title: 'Run tests', status: 'in_progress' },
    ],
    createdAt: 12_000,
  })!;
  const sseTaskEvent = await readFirstSseEvent(
    `${server.url}/api/events?taskId=w-1&after=${encodeURIComponent(execution.cursor)}&threadId=thr-w1`,
    (name, data) => name === 'execution' && data.kind === 'plan_update',
    () => execution.publish('w-1', planEv2),
  );
  const parsedTaskSse = parseStoredExecutionPlan(String(sseTaskEvent.data.text));
  assert.equal(parsedTaskSse?.completedCount, 2);
  assert.equal(parsedTaskSse?.currentStepTitle, 'Run tests');

  const planEv3 = createPlanUpdateEvent({
    threadId: 'thr-w1',
    turnId: 'turn-1',
    steps: [
      { title: 'Read files', status: 'done' },
      { title: 'Build plan dock', status: 'done' },
      { title: 'Run tests', status: 'done' },
    ],
    createdAt: 15_000,
  })!;
  const sseBizEvent = await readFirstSseEvent(
    `${server.url}/api/events?businessTaskId=${encodeURIComponent(biz.id)}&after=${encodeURIComponent(execution.cursor)}`,
    (name, data) => name === 'execution' && data.kind === 'plan_update',
    () => execution.publish('w-1', planEv3),
  );
  const parsedBizSse = parseStoredExecutionPlan(String(sseBizEvent.data.text));
  assert.equal(parsedBizSse?.completedCount, 3);
  assert.equal(parsedBizSse?.totalCount, 3);
});

test('real HTTP server (compiled dist/ when present) + VM /app.js end-to-end: Todo dock, Watchdog highlight, collapse/expand, scope switch, SSE plan_update, sidebar badges, themes & CSP', async t => {
  const root = await mkdtemp(join(tmpdir(), 'plan-dashboard-vm-'));
  const store = new ControlPlaneStore(root);
  const execution = new LiveExecution(undefined, 4096, store);
  const watchdog = new MutableWatchdogSource();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const now = Date.now();
  store.projects.ensureProjectRow({ id: 'proj-1', name: 'OpenTest', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1', projectId: 'proj-1', sourceId: 'coord:1', prompt: 'Coordinate OpenTest',
    contextDirectory: root, skillPath: null, createdAt: now - 600_000,
  });
  store.actors.saveTask({
    ...coord, status: 'idle', executionStatus: 'idle',
    threadId: 'thr-coord', threadBackend: 'codex', chatId: 'oc_coord', updatedAt: now - 5_000,
  });

  const wRunning = store.actors.createWorker({
    id: 'worker-run', projectId: 'proj-1', sourceId: 'w:run', prompt: '构建工作台实时进度条',
    displayTitle: '构建工作台实时进度条',
    dispatchedAt: now - 300_000, dispatchRequestId: 'req-run', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'win-qa-01' }, createdAt: now - 300_000,
  });
  store.actors.saveTask({
    ...wRunning, status: 'running', executionStatus: 'running',
    threadId: 'thr-run', threadBackend: 'codex', threadNode: 'win-qa-01', turnId: 'turn-run', updatedAt: now - 1_000,
  });

  const wDone = store.actors.createWorker({
    id: 'worker-done', projectId: 'proj-1', sourceId: 'w:done', prompt: '整理发布文档',
    displayTitle: '整理发布文档',
    dispatchedAt: now - 400_000, dispatchRequestId: 'req-done', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: now - 400_000,
  });
  store.actors.saveTask({
    ...wDone, status: 'idle', executionStatus: 'completed',
    threadId: 'thr-done', threadBackend: 'codex', threadNode: 'local', turnId: 'turn-done', updatedAt: now - 2_000,
  });

  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'proj-1',
    coordinatorTaskId: coord.id,
    title: '工作台实时 Todo 面板',
    source: { kind: 'manual', createdAt: now - 500_000 },
    now: now - 500_000,
  });
  store.projects.assignBusinessTask('proj-1', biz.id, wRunning.id, coord.id);
  store.projects.assignBusinessTask('proj-1', biz.id, wDone.id, coord.id);

  const route = { backend: 'codex' as const, node: 'local' };
  store.actors.recordExecutionEvent(wRunning.id, route, createPlanUpdateEvent({
    threadId: 'thr-run',
    turnId: 'turn-run',
    steps: [
      { title: '设计只读投影模型', status: 'done' },
      { title: '更新缓存失效策略', status: 'done' },
      { title: '实现吸顶 Todo 面板', status: 'in_progress' },
      { title: '接入侧栏单行徽章', status: 'pending' },
      { title: '跑通端到端测试', status: 'pending' },
    ],
    createdAt: now - 125_000,
  })!);
  store.actors.recordExecutionEvent(wDone.id, route, createPlanUpdateEvent({
    threadId: 'thr-done',
    turnId: 'turn-done',
    steps: [
      { title: '汇总变更日志', status: 'done' },
      { title: '更新使用文档', status: 'done' },
    ],
    createdAt: now - 60_000,
  })!);

  // Use compiled dist/dashboard/server.js when available to prove compiled assets end-to-end.
  const distServerPath = resolve('dist/dashboard/server.js');
  const startServerFn = existsSync(distServerPath)
    ? ((await import(pathToFileURL(distServerPath).href)) as { startDashboard: typeof startDashboard }).startDashboard
    : startDashboard;

  const server = await startServerFn({ dataDir: root, port: 0, host: '127.0.0.1', execution, watchdog });
  t.after(() => server.close());

  const htmlText = await (await fetch(`${server.url}/`)).text();
  const cssText = await (await fetch(`${server.url}/app.css`)).text();
  const jsText = await (await fetch(`${server.url}/app.js`)).text();

  // Verify HTML & JS CSP hygiene on real HTTP assets AND src assets.
  assert.match(htmlText, /id="board-host"/);
  for (const asset of [htmlText, jsText, dashboardHtml, dashboardScript]) {
    assert.doesNotMatch(asset, /\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/);
    assert.doesNotMatch(asset, /\sstyle\s*=/i);
  }
  assert.doesNotMatch(cssText, /\sstyle\s*=/i);

  // Verify all 9 Todo CSS tokens exist across dark, graphite, and light themes in HTTP-served /app.css.
  const requiredTodoTokens = [
    '--todo-bg',
    '--todo-border',
    '--todo-step-active-bg',
    '--todo-step-active-border',
    '--todo-progress-track',
    '--todo-progress-fill',
    '--todo-badge-bg',
    '--todo-badge-border',
    '--todo-badge-fg',
  ];
  const extractThemeBlock = (css: string, header: string): string => {
    const start = css.indexOf(header);
    assert.ok(start >= 0, `Missing theme block ${header}`);
    const openBrace = css.indexOf('{', start);
    const closeBrace = css.indexOf('}', openBrace);
    return css.slice(openBrace, closeBrace);
  };
  for (const cssSource of [cssText, dashboardCss]) {
    for (const header of [':root,\n[data-theme="dark"]', '[data-theme="graphite"]', '[data-theme="light"]']) {
      const block = extractThemeBlock(cssSource, header);
      for (const token of requiredTodoTokens) {
        assert.ok(block.includes(`${token}:`), `${header} must define ${token}`);
      }
    }
  }

  // Build VM DOM harness wired to the real HTTP server + controllable MockEventSource.
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id === 'mirror-chk' ? 'input' : 'div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const activeEventSources: Array<{ url: string; emit: (event: string, data: unknown) => void }> = [];

  class MockEventSource {
    static OPEN = 1;
    readyState = 1;
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    private readonly handlers = new Map<string, ((msg: { data: string; lastEventId?: string }) => void)[]>();
    constructor(readonly url: string) {
      activeEventSources.push({
        url,
        emit: (eventName: string, data: unknown) => {
          for (const fn of this.handlers.get(eventName) ?? []) {
            fn({ data: JSON.stringify(data), lastEventId: 'mock:1' });
          }
        },
      });
      setTimeout(() => this.onopen?.(), 0);
    }
    addEventListener(name: string, fn: (msg: { data: string; lastEventId?: string }) => void) {
      const list = this.handlers.get(name) ?? [];
      list.push(fn);
      this.handlers.set(name, list);
    }
    close() {
      this.readyState = 2;
    }
  }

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
      createTextNode: (text: string) => { const n = new DomEl('#text'); n.textContent = text; return n; },
      querySelectorAll: () => new MockNodeList<DomEl>(),
      addEventListener() {},
      activeElement: null,
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      setInterval() { return 1; },
      clearInterval() {},
      setTimeout,
      clearTimeout,
      innerWidth: 1440,
    },
    EventSource: MockEventSource,
    fetch: (input: string | URL, init?: RequestInit) => {
      const raw = String(input);
      const target = raw.startsWith('http://') || raw.startsWith('https://') ? raw : `${server.url}${raw}`;
      return fetch(target, init);
    },
    AbortController,
    URLSearchParams,
    console,
    Date,
    Math,
    JSON,
    Set,
    Map,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
  });

  runInContext(jsText, context);
  const settle = () => new Promise(resolveTick => setTimeout(resolveTick, 60));
  const waitUntil = async (predicate: () => boolean, timeoutMs = 3_000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
      await new Promise(resolveTick => setTimeout(resolveTick, 15));
    }
  };
  await waitUntil(() => getEl('board-host').querySelectorAll('.m-item-wrap').some(row => row.dataset.itemId === 'biz:' + biz.id));

  // 1. L1 full-width list shows business row with mini plan progress "2/5" and remote node badge, with ZERO SSE streams opened.
  assert.equal(activeEventSources.length, 0, 'L1 home must not open SSE');
  const bizWrap = getEl('board-host').querySelectorAll('.m-item-wrap').find(row => row.dataset.itemId === 'biz:' + biz.id);
  assert.ok(bizWrap);
  assert.match(bizWrap.textContent, /2\/5/);
  assert.equal(bizWrap.querySelectorAll('.node-badge').length, 1);

  bizWrap.querySelectorAll('.m-row')[0]!.click();
  await waitUntil(() => getEl('dr-body').querySelectorAll('progress').length === 1);
  assert.equal(getEl('detail-drawer').hidden, false);
  assert.equal(activeEventSources.length, 0, 'L2 drawer must not open SSE');
  const drBody = getEl('dr-body');
  const progEls = drBody.querySelectorAll('progress');
  assert.equal(progEls.length, 1, 'primary active worker plan is expanded by default while completed prior worker is collapsed');
  assert.equal(progEls[0]!.getAttribute('max'), '5');
  assert.equal(progEls[0]!.getAttribute('value'), '2');
  assert.equal(drBody.querySelectorAll('.todo-step.done').length, 2, 'done steps render .done class with checkmarks');
  assert.match(drBody.querySelectorAll('.todo-step.done')[0]!.textContent, /✓/);
  assert.match(drBody.textContent, /实现吸顶 Todo 面板/);
  assert.match(drBody.textContent, /此前执行记录 \(1\)/);

  const priorToggle = drBody.descendants().find(el => el.dataset.priorToggle === 'true');
  assert.ok(priorToggle);
  priorToggle.click();
  const priorRow = drBody.descendants().find(el => el.dataset.workerRole === 'prior');
  assert.ok(priorRow, 'expanding prior toggle shows compact prior worker row');
  assert.match(priorRow.textContent, /整理发布文档/);
  const priorAskBtn = priorRow.descendants().find(el => el.classList.contains('round-ask-btn'));
  assert.ok(priorAskBtn);
  priorAskBtn.click();
  assert.ok(drBody.descendants().some(el => el.classList.contains('history-chip')), 'clicking prior worker pins history target chip in unified stream');

  // 3. Trigger Watchdog warn & hard_warn -> refreshSnapshot + reloadDrawerDetail highlights stalled step classes.
  watchdog.set({
    taskId: wRunning.id,
    threadId: 'thr-run',
    turnId: 'turn-run',
    kind: 'stuck_tool',
    level: 'warn',
    sinceAt: now - 23 * 60_000,
    lastActivityAt: now - 23 * 60_000,
    detectedAt: now - 10_000,
    idleMs: 23 * 60_000,
    stuckTool: { itemId: 'cmd-9', label: '命令 · Bash', text: '$ npm test', startedAt: now - 23 * 60_000 },
    interruptedAt: null,
    message: '工具持续 23m 无结束回报',
  });
  await runInContext('refreshSnapshot(true)', context);
  await runInContext('reloadDrawerDetail()', context);
  await settle();
  assert.equal(drBody.querySelectorAll('.todo-step.stalled').length, 1);

  watchdog.set({
    taskId: wRunning.id,
    threadId: 'thr-run',
    turnId: 'turn-run',
    kind: 'stuck_tool',
    level: 'hard_warn',
    sinceAt: now - 47 * 60_000,
    lastActivityAt: now - 47 * 60_000,
    detectedAt: now - 10_000,
    idleMs: 47 * 60_000,
    stuckTool: { itemId: 'cmd-9', label: '命令 · Bash', text: '$ npm test', startedAt: now - 47 * 60_000 },
    interruptedAt: null,
    message: '工具持续 47m 无结束回报',
  });
  await runInContext('refreshSnapshot(true)', context);
  await runInContext('reloadDrawerDetail()', context);
  await settle();
  assert.equal(drBody.querySelectorAll('.todo-step.stalled-hard').length, 1);

  // 4. Switch to L3 diagnostics -> connects SSE on demand, handles live plan_update without leaking raw JSON into L3 trace, and updates L2 upon switching back.
  const l3Tab = getEl('dr-head').descendants().find(el => el.id === 'drawer-tab-diagnostics');
  assert.ok(l3Tab);
  l3Tab.click();
  await settle();
  const latestEs = activeEventSources.at(-1);
  assert.ok(latestEs);
  const ssePlan = createPlanUpdateEvent({
    threadId: 'thr-run',
    turnId: 'turn-run',
    steps: [
      { title: '设计只读投影模型', status: 'done' },
      { title: '更新缓存失效策略', status: 'done' },
      { title: '实现吸顶 Todo 面板', status: 'done' },
      { title: '接入侧栏单行徽章', status: 'in_progress' },
      { title: '跑通端到端测试', status: 'pending' },
    ],
    createdAt: now + 5_000,
  })!;
  latestEs.emit('execution', {
    ...ssePlan,
    key: 'sse-plan-1',
    seq: 99,
    taskId: wRunning.id,
    type: 'PHASE',
  });
  assert.doesNotMatch(drBody.textContent, /"steps"\s*:/, 'SSE plan_update must never leak raw JSON into L3 stream');

  // Switch back to L2 -> updated 3/5 plan is rendered cleanly and old stall highlight is cleared by fresh plan update.
  const l2Tab = getEl('dr-head').descendants().find(el => el.id === 'drawer-tab-overview');
  assert.ok(l2Tab);
  l2Tab.click();
  assert.match(drBody.textContent, /3\/5/);
  assert.match(drBody.textContent, /接入侧栏单行徽章/);
  assert.equal(drBody.querySelectorAll('.todo-step.stalled-hard').length, 0);
});
