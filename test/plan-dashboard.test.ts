import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { LiveExecution } from '../src/dashboard/live-execution.js';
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

