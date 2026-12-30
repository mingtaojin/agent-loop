import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  deriveActorOperational,
  deriveActorSupervisory,
  deriveBusinessRollup,
  formatStallDuration,
  type ActorOperationalInput,
  type BusinessRollupTaskInput,
} from '../src/dashboard/view-model.js';
import { formatWatchdogDetail } from '../src/project-model.js';
import type { WatchdogStallState, WatchdogStatusSource } from '../src/domain.js';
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

test('deriveActorOperational and deriveBusinessRollup project stall levels, preserve precedence, and keep non-stalled views clean', () => {
  assert.equal(formatStallDuration(45_000), '45s');
  assert.equal(formatStallDuration(21 * 60_000), '21m');
  assert.equal(formatStallDuration(90 * 60_000), '1h30m');
  assert.equal(formatStallDuration(120 * 60_000), '2h');

  const healthy = deriveActorOperational(actorInput({ watchdog: null }));
  assert.equal(healthy.status, 'running');
  assert.equal(healthy.subLabel, '推进中');
  assert.equal('stall' in healthy, false);

  const warnState: WatchdogStallState = {
    taskId: 'w-1',
    threadId: 'thr-1',
    turnId: 'turn-1',
    kind: 'stuck_tool',
    level: 'warn',
    sinceAt: 1000,
    lastActivityAt: 1000,
    detectedAt: 2000,
    idleMs: 21 * 60_000,
    stuckTool: { itemId: 'cmd-1', label: '命令 · Bash', text: '$ npm test', startedAt: 1000 },
    interruptedAt: null,
    message: '工具持续无结束回报',
  };
  const warnView = deriveActorOperational(actorInput({ watchdog: warnState }));
  assert.equal(warnView.status, 'running');
  assert.equal(warnView.subLabel, '疑似卡顿 · 21m');
  assert.equal(warnView.stall?.level, 'warn');
  assert.equal(warnView.stall?.kind, 'stuck_tool');
  assert.match(warnView.stall?.detail ?? '', /\$ npm test/);

  const hardState: WatchdogStallState = {
    ...warnState,
    taskId: 'w-2',
    kind: 'inactivity',
    level: 'hard_warn',
    idleMs: 46 * 60_000,
    stuckTool: null,
    message: '已连续 46m 无任何活动',
  };
  const hardView = deriveActorOperational(actorInput({ watchdog: hardState }));
  assert.equal(hardView.status, 'running');
  assert.equal(hardView.subLabel, '严重卡顿 · 46m');
  assert.equal(hardView.stall?.level, 'hard_warn');

  const interruptedState: WatchdogStallState = {
    ...hardState,
    level: 'interrupted',
    interruptedAt: 99_000,
    message: 'Watchdog 已自动中断',
  };
  const interruptedView = deriveActorOperational(actorInput({
    status: 'idle',
    executionStatus: 'interrupted',
    watchdog: interruptedState,
  }));
  assert.equal(interruptedView.status, 'idle');
  assert.equal(interruptedView.subLabel, '超时已中断');
  assert.equal(interruptedView.stall?.level, 'interrupted');
  assert.equal(interruptedView.stall?.interruptedAt, 99_000);

  // Attention still outranks running+stall.
  const attentionView = deriveActorOperational(actorInput({
    requests: [{ kind: 'approval', prompt: 'Approve?' }],
    watchdog: hardState,
  }));
  assert.equal(attentionView.status, 'attention');
  assert.equal('stall' in attentionView, false);

  const active: BusinessRollupTaskInput = { declaredStatus: 'open', closureOutcome: null, statusNote: '', summary: 'In progress' };
  const rollupWarnOverHealthy = deriveBusinessRollup(active, [healthy, warnView]);
  assert.equal(rollupWarnOverHealthy.status, 'running');
  assert.equal(rollupWarnOverHealthy.subLabel, '疑似卡顿 · 21m');
  assert.equal(rollupWarnOverHealthy.stall?.level, 'warn');

  const rollupHardOverWarn = deriveBusinessRollup(active, [warnView, hardView, healthy]);
  assert.equal(rollupHardOverWarn.status, 'running');
  assert.equal(rollupHardOverWarn.subLabel, '严重卡顿 · 46m');
  assert.equal(rollupHardOverWarn.stall?.level, 'hard_warn');

  const rollupHealthyOnly = deriveBusinessRollup(active, [healthy]);
  assert.equal(rollupHealthyOnly.subLabel, '推进中');
  assert.equal('stall' in rollupHealthyOnly, false);
});

test('ProjectDashboardReader and startDashboard invalidate ETag on watchdog transitions and preserve stall in ?view=workbench', async t => {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-dashboard-srv-'));
  const store = new ControlPlaneStore(root);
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
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', chatId: 'oc_coord', updatedAt: 50 });

  const worker = store.actors.createWorker({
    id: 'w-1', projectId: 'app', sourceId: 'w-1:src', prompt: 'Build release',
    dispatchedAt: 20, dispatchRequestId: 'req-1', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: 20,
  });
  store.actors.saveTask({
    ...worker, status: 'running', executionStatus: 'running',
    threadId: 'thr-1', threadBackend: 'codex', turnId: 'turn-1', updatedAt: 100,
  });
  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coord.id,
    title: 'Release build',
    source: { kind: 'manual', createdAt: 15 },
    now: 15,
  });
  store.projects.assignBusinessTask('app', biz.id, worker.id, coord.id);

  // Reader unit check.
  const reader = new ProjectDashboardReader(store, undefined, watchdog);
  assert.equal(reader.overview().tasks.find(item => item.id === worker.id)?.watchdog, null);

  const server = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1', watchdog });
  t.after(() => server.close());

  // 1. Healthy baseline + 304 ETag caching preserved.
  const res1 = await fetch(`${server.url}/api/snapshot?view=workbench`);
  assert.equal(res1.status, 200);
  const etag1 = res1.headers.get('etag');
  assert.ok(etag1);
  const body1 = await res1.json() as {
    tasks: Array<{ id: string; watchdog: WatchdogStallState | null; operational: { stall?: unknown } }>;
    businessTasks: Array<{ id: string; rollup: { stall?: unknown }; workers: Array<{ id: string; watchdog: unknown; operational: { stall?: unknown } }> }>;
  };
  assert.equal(body1.tasks.find(item => item.id === 'w-1')?.watchdog, null);
  assert.equal(body1.businessTasks[0]?.rollup.stall, undefined);

  const res304 = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } });
  assert.equal(res304.status, 304);

  // 2. Watchdog transitions to stuck_tool warn -> ETag invalidates immediately and workbench view preserves full stall data.
  watchdog.set({
    taskId: 'w-1',
    threadId: 'thr-1',
    turnId: 'turn-1',
    kind: 'stuck_tool',
    level: 'warn',
    sinceAt: 1000,
    lastActivityAt: 1000,
    detectedAt: 2000,
    idleMs: 22 * 60_000,
    stuckTool: { itemId: 'tool-9', label: '命令 · Bash', text: '$ npm run build', startedAt: 1000 },
    interruptedAt: null,
    message: '工具持续 22m 无结束回报',
  });

  const res2 = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } });
  assert.equal(res2.status, 200);
  const etag2 = res2.headers.get('etag');
  assert.ok(etag2 && etag2 !== etag1);
  const body2 = await res2.json() as typeof body1;
  const wCard = body2.tasks.find(item => item.id === 'w-1');
  assert.equal(wCard?.watchdog?.kind, 'stuck_tool');
  assert.equal(wCard?.watchdog?.stuckTool?.text, '$ npm run build');
  assert.ok(wCard?.operational.stall);
  assert.ok(body2.businessTasks[0]?.rollup.stall);
  assert.ok(body2.businessTasks[0]?.workers[0]?.watchdog);
  assert.ok(body2.businessTasks[0]?.workers[0]?.operational.stall);

  // 3. Clearing stall invalidates ETag again and returns clean view.
  watchdog.delete('w-1');
  const res3 = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag2 } });
  assert.equal(res3.status, 200);
  const body3 = await res3.json() as typeof body1;
  assert.equal(body3.tasks.find(item => item.id === 'w-1')?.watchdog, null);
  assert.equal(body3.businessTasks[0]?.rollup.stall, undefined);
});

test('formatWatchdogDetail does not duplicate stuck tool prefix when watchdog message already describes it', () => {
  const fullMessage = '工具「命令 · in_progress」（$ npm test）已持续 20m 未返回结束事件（最近活动 17:23）。';
  const stallWithFullMessage: WatchdogStallState = {
    taskId: 'w-dup',
    threadId: 'thr-dup',
    turnId: 'turn-dup',
    kind: 'stuck_tool',
    level: 'warn',
    sinceAt: 1000,
    lastActivityAt: 1000,
    detectedAt: 2000,
    idleMs: 20 * 60_000,
    stuckTool: { itemId: 'cmd-dup', label: '命令 · in_progress', text: '$ npm test', startedAt: 1000 },
    interruptedAt: null,
    message: fullMessage,
  };

  assert.equal(formatWatchdogDetail(stallWithFullMessage, '20m'), fullMessage);

  const op = deriveActorOperational(actorInput({ watchdog: stallWithFullMessage }));
  assert.equal(op.stall?.detail, fullMessage);

  const sup = deriveActorSupervisory({
    status: 'running',
    executionStatus: 'running',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    uncertainBarrierCount: 0,
    oldestUncertainBarrierAt: null,
    openDecisions: [],
    nextReminder: null,
    watchdog: stallWithFullMessage,
    updatedAt: 2000,
  });
  assert.equal(sup.detail, fullMessage);

  // Short or empty messages without tool context still get the tool prefix.
  const shortStall: WatchdogStallState = { ...stallWithFullMessage, message: '工具持续无结束回报' };
  assert.equal(
    formatWatchdogDetail(shortStall, '20m'),
    '工具「命令 · in_progress」 ($ npm test) 已持续 20m 未结束 · 工具持续无结束回报',
  );
  const emptyMsgStall: WatchdogStallState = { ...stallWithFullMessage, message: '' };
  assert.equal(
    formatWatchdogDetail(emptyMsgStall, '20m'),
    '工具「命令 · in_progress」 ($ npm test) 已持续 20m 未结束',
  );
});
