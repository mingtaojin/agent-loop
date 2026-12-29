import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyReloadableConfig, configSchema, type WatchdogConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { ExecutionEvent } from '../src/execution-events.js';
import type { PendingRequest } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { dispatchWorker, testProject, workerGroupCount } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

interface WatchdogHarness {
  root: string;
  config: ReturnType<typeof configSchema.parse>;
  codex: CodexFake;
  feishu: FeishuFake;
  github: GitHubFake;
  loop: ControlPlaneRuntime;
  now: () => number;
  advanceClock: (ms: number) => number;
  setClock: (ms: number) => void;
  cleanup: () => Promise<void>;
}

function makeConfig(
  root: string,
  watchdog?: Partial<WatchdogConfig>,
) {
  return configSchema.parse({
    dataDir: join(root, 'data'),
    projects: [testProject(root)],
    feishu: { userOpenId: 'ou_operator' },
    execution: {
      coordinator: testExecution.coordinator,
      worker: [testExecution.worker],
    },
    ...(watchdog ? { watchdog } : {}),
  });
}

async function createHarness(
  watchdog?: Partial<WatchdogConfig>,
  initialNow = Date.now() + 10_000,
): Promise<WatchdogHarness> {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-test-'));
  let currentNow = initialNow;
  const now = () => currentNow;
  const config = makeConfig(root, watchdog);
  const codex = new CodexFake();
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex }, undefined, { now });
  return {
    root,
    config,
    codex,
    feishu,
    github,
    loop,
    now,
    advanceClock(ms: number) {
      currentNow += ms;
      return currentNow;
    },
    setClock(ms: number) {
      currentNow = ms;
    },
    async cleanup() {
      await loop.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function emit(
  codex: CodexFake,
  patch: Partial<ExecutionEvent> & { threadId: string; kind: ExecutionEvent['kind']; createdAt: number },
): void {
  codex.onEvent?.({
    turnId: null,
    itemId: null,
    label: '事件',
    text: '',
    ...patch,
  });
}

function coordinatorWatchdogInputs(loop: ControlPlaneRuntime, projectId = 'fixture') {
  const coordId = loop.store.actors.coordinatorIdForProject(projectId);
  assert.ok(coordId);
  return loop.store.mailbox.inputs(coordId).filter(
    input => input.provenance.kind === 'agent' && input.provenance.eventId.includes(':watchdog:'),
  );
}

test('watchdog config parses defaults, partial overrides, rejects unknown keys, and hot-reloads', () => {
  const defaults = configSchema.parse({
    feishu: { userOpenId: 'ou_1' },
    execution: { coordinator: testExecution.coordinator, worker: [testExecution.worker] },
  });
  assert.deepEqual(defaults.watchdog, {
    enabled: true,
    inactivityWarnMs: 15 * 60_000,
    stuckToolWarnMs: 20 * 60_000,
    hardTimeoutMs: 45 * 60_000,
    hardAction: 'warn_only',
    mirrorWarnToFeishu: false,
  });

  const partial = configSchema.parse({
    feishu: { userOpenId: 'ou_1' },
    execution: { coordinator: testExecution.coordinator, worker: [testExecution.worker] },
    watchdog: { inactivityWarnMs: 60_000, hardAction: 'interrupt_and_report', mirrorWarnToFeishu: true },
  });
  assert.equal(partial.watchdog.enabled, true);
  assert.equal(partial.watchdog.inactivityWarnMs, 60_000);
  assert.equal(partial.watchdog.stuckToolWarnMs, 20 * 60_000);
  assert.equal(partial.watchdog.hardTimeoutMs, 45 * 60_000);
  assert.equal(partial.watchdog.hardAction, 'interrupt_and_report');
  assert.equal(partial.watchdog.mirrorWarnToFeishu, true);

  assert.throws(() => configSchema.parse({
    feishu: { userOpenId: 'ou_1' },
    execution: { coordinator: testExecution.coordinator, worker: [testExecution.worker] },
    watchdog: { unknownField: 123 },
  }));

  applyReloadableConfig(defaults, partial);
  assert.deepEqual(defaults.watchdog, partial.watchdog);
});

test('healthy running worker with ongoing events and closed tools never triggers stall', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 6 * 60_000,
    hardTimeoutMs: 15 * 60_000,
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Run healthy build');
  assert.ok(worker.threadId && worker.turnId);

  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId, itemId: 'tool-1',
    kind: 'tool_start', label: '命令 · Bash', text: '$ npm test', createdAt: h.now(),
  });

  h.advanceClock(3 * 60_000);
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId, itemId: 'tool-1',
    kind: 'tool_output', label: '命令 · Bash', text: 'running suite...', createdAt: h.now(),
  });
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);

  h.advanceClock(2 * 60_000);
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId, itemId: 'tool-1',
    kind: 'tool_end', label: '命令 · Bash', text: 'all passed', createdAt: h.now(),
  });
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);

  h.advanceClock(4 * 60_000);
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId,
    kind: 'agent_delta', label: '思考', text: 'summarizing', createdAt: h.now(),
  });
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);
  assert.equal(coordinatorWatchdogInputs(h.loop).length, 0);
});

test('inactivity past inactivityWarnMs triggers deduplicated L1 warn and clears on new activity', async t => {
  const h = await createHarness({
    inactivityWarnMs: 10 * 60_000,
    stuckToolWarnMs: 20 * 60_000,
    hardTimeoutMs: 45 * 60_000,
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Investigate flaky integration');
  assert.ok(worker.threadId && worker.turnId);
  const startAt = h.now();
  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: startAt });

  const revBefore = h.loop.watchdog.revision();
  h.advanceClock(12 * 60_000);
  await h.loop.tick();

  const stall = h.loop.watchdog.get(worker.id);
  assert.ok(stall);
  assert.equal(stall.level, 'warn');
  assert.equal(stall.kind, 'inactivity');
  assert.equal(stall.sinceAt, startAt);
  assert.equal(stall.lastActivityAt, startAt);
  assert.equal(stall.idleMs, 12 * 60_000);
  assert.equal(stall.stuckTool, null);
  assert.equal(stall.interruptedAt, null);
  const revAfterWarn = h.loop.watchdog.revision();
  assert.ok(revAfterWarn > revBefore);

  const notices = coordinatorWatchdogInputs(h.loop);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]!.provenance.kind, 'agent');
  if (notices[0]!.provenance.kind === 'agent') {
    assert.equal(notices[0]!.provenance.eventId, `${worker.id}:watchdog:stalled:${worker.turnId}:inactivity`);
  }

  // Repeated tick within the same minute does not spam coordinator or churn revision unnecessarily.
  h.advanceClock(10_000);
  await h.loop.tick();
  assert.equal(coordinatorWatchdogInputs(h.loop).length, 1);
  assert.equal(h.loop.watchdog.revision(), revAfterWarn);

  // Minute boundary updates revision for UI display without duplicating coordinator notice.
  h.advanceClock(60_000);
  await h.loop.tick();
  assert.equal(coordinatorWatchdogInputs(h.loop).length, 1);
  assert.ok(h.loop.watchdog.revision() > revAfterWarn);

  // Activity resumes -> clears stall immediately and bumps revision.
  const revBeforeClear = h.loop.watchdog.revision();
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId,
    kind: 'agent_delta', label: '回复', text: 'back online', createdAt: h.now(),
  });
  assert.equal(h.loop.watchdog.get(worker.id), null);
  assert.ok(h.loop.watchdog.revision() > revBeforeClear);
});

test('unclosed tool_start triggers stuck_tool warn even with tool_output streaming, and clears on tool_end', async t => {
  const h = await createHarness({
    inactivityWarnMs: 15 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 25 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Run long test suite');
  assert.ok(worker.threadId && worker.turnId);
  const toolStartAt = h.now();
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId, itemId: 'cmd-1',
    kind: 'tool_start', label: '命令 · Bash', text: '$ npm test\nsecond line ignored', createdAt: toolStartAt,
  });

  // Keep streaming tool_output every 5m for 30m -> exceeds stuckToolWarnMs (10m) and hardTimeoutMs (25m),
  // but inactivity stays <= 5m so L2 hard interrupt must NOT fire while tool_output streams!
  for (let i = 0; i < 6; i++) {
    h.advanceClock(5 * 60_000);
    emit(h.codex, {
      threadId: worker.threadId, turnId: worker.turnId, itemId: 'cmd-1',
      kind: 'tool_output', label: '命令 · Bash', text: `tick ${i}`, createdAt: h.now(),
    });
    await h.loop.tick();
  }

  const stall = h.loop.watchdog.get(worker.id);
  assert.ok(stall);
  assert.equal(stall.level, 'warn');
  assert.equal(stall.kind, 'stuck_tool');
  assert.equal(stall.sinceAt, toolStartAt);
  assert.deepEqual(stall.stuckTool, {
    itemId: 'cmd-1',
    label: '命令 · Bash',
    text: '$ npm test',
    startedAt: toolStartAt,
  });
  assert.equal(h.codex.interrupts.length, 0);

  const notices = coordinatorWatchdogInputs(h.loop);
  assert.equal(notices.length, 1);
  if (notices[0]!.provenance.kind === 'agent') {
    assert.equal(notices[0]!.provenance.eventId, `${worker.id}:watchdog:stalled:${worker.turnId}:stuck_tool`);
  }

  // Closing the tool clears stuck_tool immediately.
  h.advanceClock(1_000);
  emit(h.codex, {
    threadId: worker.threadId, turnId: worker.turnId, itemId: 'cmd-1',
    kind: 'tool_end', label: '命令 · Bash', text: 'exit 0', createdAt: h.now(),
  });
  assert.equal(h.loop.watchdog.get(worker.id), null);
});

test('pending native requests freeze watchdog timer and clear existing stalls without counting frozen wait time', async t => {
  const h = await createHarness({
    inactivityWarnMs: 10 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 20 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Deploy with approval');
  assert.ok(worker.threadId && worker.turnId);
  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });

  // Advance 8m (not yet warned), then enter native approval wait for 40m (way past hardTimeoutMs).
  h.advanceClock(8 * 60_000);
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);

  const pendingReq: PendingRequest = {
    id: 'req-approve-1',
    threadId: worker.threadId,
    turnId: worker.turnId,
    kind: 'approval',
    prompt: 'Allow git push?',
    method: 'exec',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'fake-epoch',
  };
  h.codex.snapshot(worker.threadId).requests = [pendingReq];
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);

  // Wait 40 minutes while human reviews the approval card.
  h.advanceClock(40 * 60_000);
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);
  assert.equal(h.codex.interrupts.length, 0);

  // Approval resolves: frozen 40 minutes must be excluded (only 8m elapsed before freeze).
  h.codex.snapshot(worker.threadId).requests = [];
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);
  assert.equal(h.codex.interrupts.length, 0);

  // Another 1m -> total active inactivity is 9m (< 10m warn threshold).
  h.advanceClock(60_000);
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);

  // Another 2m -> total active inactivity is 11m (>= 10m warn threshold, < 20m hard timeout).
  h.advanceClock(2 * 60_000);
  await h.loop.tick();
  const stall = h.loop.watchdog.get(worker.id);
  assert.ok(stall);
  assert.equal(stall.level, 'warn');
  assert.equal(h.codex.interrupts.length, 0);
});

test('paused and formally completed workers clear stalls and never alert or interrupt', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 5 * 60_000,
    hardTimeoutMs: 10 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const workerPaused = await dispatchWorker(h.loop, 'Work that gets paused', { requestId: 'd-pause' });
  const workerDone = await dispatchWorker(h.loop, 'Work that gets completed', { requestId: 'd-done' });
  assert.ok(workerPaused.threadId && workerPaused.turnId);
  assert.ok(workerDone.threadId && workerDone.turnId);

  emit(h.codex, { threadId: workerPaused.threadId, turnId: workerPaused.turnId, kind: 'turn_start', createdAt: h.now() });
  emit(h.codex, { threadId: workerDone.threadId, turnId: workerDone.turnId, kind: 'turn_start', createdAt: h.now() });

  // Trigger L1 warn on both.
  h.advanceClock(6 * 60_000);
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(workerPaused.id)?.level, 'warn');
  assert.equal(h.loop.watchdog.get(workerDone.id)?.level, 'warn');

  // Pause first worker and formally complete second worker.
  const latestPaused = h.loop.store.actors.task(workerPaused.id);
  h.loop.store.actors.saveTask({ ...latestPaused, status: 'paused', reason: 'Operator paused' });

  const coordId = h.loop.store.actors.coordinatorIdForProject('fixture')!;
  h.loop.store.actors.recordCompletion({
    taskId: workerDone.id,
    callerId: coordId,
    projectId: 'fixture',
    requestId: 'complete-1',
    outcome: 'delivered',
    summary: 'Delivered cleanly',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
  });

  // Advance well beyond hardTimeoutMs -> stalls cleared and zero interrupts called.
  h.advanceClock(30 * 60_000);
  await h.loop.watchdog.check();
  assert.equal(h.loop.watchdog.get(workerPaused.id), null);
  assert.equal(h.loop.watchdog.get(workerDone.id), null);
  assert.equal(h.codex.interrupts.length, 0);
});

test('cold-start restart backfills lastActivityAt and openTools from persisted execution_events while ignoring refreshed updatedAt and older turns', async t => {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-coldstart-'));
  const dataDir = join(root, 'data');
  t.after(() => rm(root, { recursive: true, force: true }));

  const t0 = 1_760_000_000_000;
  const store = new ControlPlaneStore(dataDir);
  store.projects.ensureProjectRow({ id: 'fixture', name: 'Fixture', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1', projectId: 'fixture', sourceId: 'project:fixture:coordinator',
    prompt: 'Coordinate', contextDirectory: join(dataDir, 'tasks', 'coord-1'), skillPath: null, createdAt: t0,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', updatedAt: t0 });

  const workerWithTool = store.actors.createWorker({
    id: 'w-tool', projectId: 'fixture', sourceId: 'w-tool:src', prompt: 'Tool task',
    dispatchedAt: t0, dispatchRequestId: 'r-1', dispatchedByActorId: coord.id,
    contextDirectory: join(dataDir, 'tasks', 'w-tool'), skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: t0,
  });
  // Simulate restart recover() refreshing updatedAt to t0 + 24m even though real tool_start happened at t0 + 1m.
  store.actors.saveTask({
    ...workerWithTool, status: 'running', executionStatus: 'running',
    threadId: 'thr-tool', threadBackend: 'codex', turnId: 'turn-2', updatedAt: t0 + 24 * 60_000,
  });
  // Older turn event must be ignored.
  store.actors.recordExecutionEvent('w-tool', { backend: 'codex', node: 'local' }, {
    threadId: 'thr-tool', turnId: 'turn-1', itemId: 'old-tool',
    kind: 'tool_start', label: '旧工具', text: '$ old-cmd', createdAt: t0 - 60 * 60_000,
  });
  // Current turn has an unclosed tool_start at t0 + 1m and a closed tool_end at t0 + 2m.
  store.actors.recordExecutionEvent('w-tool', { backend: 'codex', node: 'local' }, {
    threadId: 'thr-tool', turnId: 'turn-2', itemId: 'stuck-cmd',
    kind: 'tool_start', label: '命令 · Bash', text: '$ pytest -k slow', createdAt: t0 + 1 * 60_000,
  });
  store.actors.recordExecutionEvent('w-tool', { backend: 'codex', node: 'local' }, {
    threadId: 'thr-tool', turnId: 'turn-2', itemId: 'done-cmd',
    kind: 'tool_start', label: '命令 · Bash', text: '$ echo hi', createdAt: t0 + 1 * 60_000,
  });
  store.actors.recordExecutionEvent('w-tool', { backend: 'codex', node: 'local' }, {
    threadId: 'thr-tool', turnId: 'turn-2', itemId: 'done-cmd',
    kind: 'tool_end', label: '命令 · Bash', text: 'hi', createdAt: t0 + 2 * 60_000,
  });

  // Second worker has NO persisted events for its current turn (only an older turn) -> must fall back to task.updatedAt.
  const workerNoEvents = store.actors.createWorker({
    id: 'w-fallback', projectId: 'fixture', sourceId: 'w-fb:src', prompt: 'Fallback task',
    dispatchedAt: t0, dispatchRequestId: 'r-2', dispatchedByActorId: coord.id,
    contextDirectory: join(dataDir, 'tasks', 'w-fallback'), skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: t0,
  });
  store.actors.saveTask({
    ...workerNoEvents, status: 'running', executionStatus: 'running',
    threadId: 'thr-fb', threadBackend: 'codex', turnId: 'turn-new', updatedAt: t0 + 20 * 60_000,
  });
  store.actors.recordExecutionEvent('w-fallback', { backend: 'codex', node: 'local' }, {
    threadId: 'thr-fb', turnId: 'turn-old', itemId: null,
    kind: 'agent_message', label: '旧消息', text: 'old turn', createdAt: t0,
  });
  store.close();

  const restartNow = t0 + 25 * 60_000;
  const config = makeConfig(root, {
    inactivityWarnMs: 15 * 60_000,
    stuckToolWarnMs: 20 * 60_000,
    hardTimeoutMs: 45 * 60_000,
  });
  const codex = new CodexFake();
  codex.threads.set('thr-tool', {
    threadId: 'thr-tool', turnId: 'turn-2', status: 'running', requests: [], outputs: [], seenInputIds: [], error: null,
  });
  codex.threads.set('thr-fb', {
    threadId: 'thr-fb', turnId: 'turn-new', status: 'running', requests: [], outputs: [], seenInputIds: [], error: null,
  });
  const loop = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu: new FeishuFake(), codex }, undefined, { now: () => restartNow });
  t.after(() => loop.close());

  await loop.watchdog.check();

  const toolStall = loop.watchdog.get('w-tool');
  assert.ok(toolStall);
  assert.equal(toolStall.kind, 'stuck_tool');
  assert.equal(toolStall.level, 'warn');
  assert.equal(toolStall.lastActivityAt, t0 + 2 * 60_000);
  assert.equal(toolStall.sinceAt, t0 + 1 * 60_000);
  assert.equal(toolStall.idleMs, 24 * 60_000);
  assert.equal(toolStall.stuckTool?.itemId, 'stuck-cmd');
  assert.equal(toolStall.stuckTool?.text, '$ pytest -k slow');

  // w-fallback has updatedAt at t0 + 20m, so at t0 + 25m only 5m elapsed (< 15m warn) -> NOT falsely alerted using turn-old!
  assert.equal(loop.watchdog.get('w-fallback'), null);

  // Advance 12 more minutes (total 17m since updatedAt) -> now triggers inactivity warn.
  await loop.watchdog.check(restartNow + 12 * 60_000);
  const fbStall = loop.watchdog.get('w-fallback');
  assert.ok(fbStall);
  assert.equal(fbStall.kind, 'inactivity');
  assert.equal(fbStall.sinceAt, t0 + 20 * 60_000);
});

test('L2 warn_only upgrades to hard_warn, notifies coordinator and records diagnostic once, without interrupting', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 15 * 60_000,
    hardAction: 'warn_only',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Silent worker');
  assert.ok(worker.threadId && worker.turnId);
  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });

  h.advanceClock(20 * 60_000);
  await h.loop.tick();
  await h.loop.tick();

  const stall = h.loop.watchdog.get(worker.id);
  assert.ok(stall);
  assert.equal(stall.level, 'hard_warn');
  assert.equal(stall.interruptedAt, null);
  assert.equal(h.codex.interrupts.length, 0);

  const notices = coordinatorWatchdogInputs(h.loop);
  assert.equal(notices.length, 1);
  if (notices[0]!.provenance.kind === 'agent') {
    assert.equal(notices[0]!.provenance.eventId, `${worker.id}:watchdog:hard_warn:${worker.turnId}`);
  }

  const diags = h.loop.store.diagnostics().filter(item => item.scope === `watchdog:${worker.id}`);
  assert.equal(diags.length, 1);
});

test('L2 interrupt_and_report interrupts worker at most once per turnId, hands off safely without recovery loops, and clears on next turn', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 8 * 60_000,
    hardTimeoutMs: 15 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Stuck build worker');
  assert.ok(worker.threadId && worker.turnId);
  const stuckTurnId = worker.turnId;
  emit(h.codex, { threadId: worker.threadId, turnId: stuckTurnId, kind: 'turn_start', createdAt: h.now() });

  h.advanceClock(20 * 60_000);
  await h.loop.tick();

  assert.equal(h.codex.interrupts.length, 1);
  assert.deepEqual(h.codex.interrupts[0], { threadId: worker.threadId, turnId: stuckTurnId });

  const afterWorker = h.loop.store.actors.task(worker.id);
  assert.equal(afterWorker.status, 'idle');
  assert.equal(afterWorker.executionStatus, 'interrupted');
  assert.equal(afterWorker.lastHandledTurnId, stuckTurnId);

  const stall = h.loop.watchdog.get(worker.id);
  assert.ok(stall);
  assert.equal(stall.level, 'interrupted');
  assert.equal(stall.interruptedAt, h.now());

  const diags = h.loop.store.diagnostics().filter(item => item.scope === `watchdog:${worker.id}`);
  assert.equal(diags.length, 1);

  const notices = coordinatorWatchdogInputs(h.loop);
  assert.equal(notices.length, 1);
  if (notices[0]!.provenance.kind === 'agent') {
    assert.equal(notices[0]!.provenance.eventId, `${worker.id}:watchdog:interrupted:${stuckTurnId}`);
  }

  // Subsequent ticks must NOT re-interrupt, must NOT trigger reconciler fault/recovery loops, and must keep 'interrupted' visible.
  const startsBefore = h.codex.starts.length;
  for (let i = 0; i < 4; i++) {
    h.advanceClock(10 * 60_000);
    await h.loop.tick();
  }
  assert.equal(h.codex.interrupts.length, 1);
  assert.equal(h.codex.starts.length, startsBefore);
  assert.equal(h.loop.store.actors.task(worker.id).status, 'idle');
  assert.equal(h.loop.store.actors.task(worker.id).recovery.attempts, 0);
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');

  // Starting a new turn clears the previous turn's 'interrupted' badge immediately.
  emit(h.codex, {
    threadId: worker.threadId, turnId: 'turn-next',
    kind: 'turn_start', label: '新回合', text: '', createdAt: h.now(),
  });
  assert.equal(h.loop.watchdog.get(worker.id), null);
});

test('coordinator is NEVER auto-interrupted even when hardAction is interrupt_and_report', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 8 * 60_000,
    hardTimeoutMs: 15 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  await h.loop.projects.ensure();
  await h.loop.tick();
  const coordId = h.loop.store.actors.coordinatorIdForProject('fixture')!;
  const coord = h.loop.store.actors.task(coordId);
  assert.ok(coord.threadId && coord.turnId);
  assert.equal(coord.status, 'running');

  emit(h.codex, { threadId: coord.threadId, turnId: coord.turnId, kind: 'turn_start', createdAt: h.now() });
  h.advanceClock(30 * 60_000);
  await h.loop.tick();

  assert.equal(h.codex.interrupts.length, 0);
  const coordStall = h.loop.watchdog.get(coordId);
  assert.ok(coordStall);
  assert.equal(coordStall.level, 'hard_warn');
  assert.equal(coordStall.interruptedAt, null);
  assert.equal(h.loop.store.actors.task(coordId).status, 'running');
});

test('mirrorWarnToFeishu sends deduplicated alerts ONLY to project coordinator Feishu group and never creates or posts to worker groups', async t => {
  // Default mirrorWarnToFeishu: false sends nothing to Feishu.
  const hOff = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    hardTimeoutMs: 45 * 60_000,
    mirrorWarnToFeishu: false,
  });
  t.after(() => hOff.cleanup());

  const workerOff = await dispatchWorker(hOff.loop, 'No feishu mirror');
  assert.ok(workerOff.threadId && workerOff.turnId);
  const coordOffId = hOff.loop.store.actors.coordinatorIdForProject('fixture')!;
  const coordOffChatId = hOff.loop.store.actors.task(coordOffId).chatId;
  assert.ok(coordOffChatId);

  const sentBeforeOff = hOff.feishu.sent.length;
  emit(hOff.codex, { threadId: workerOff.threadId, turnId: workerOff.turnId, kind: 'turn_start', createdAt: hOff.now() });
  hOff.advanceClock(10 * 60_000);
  await hOff.loop.tick();
  assert.equal(hOff.feishu.sent.length, sentBeforeOff);
  assert.equal(workerGroupCount(hOff.loop, hOff.feishu), 0);

  // Enabled mirrorWarnToFeishu: true sends deduplicated notice ONLY to coordinator group.
  const hOn = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    hardTimeoutMs: 45 * 60_000,
    mirrorWarnToFeishu: true,
  });
  t.after(() => hOn.cleanup());

  const workerOn = await dispatchWorker(hOn.loop, 'Mirror to coordinator group');
  assert.ok(workerOn.threadId && workerOn.turnId);
  const coordOnId = hOn.loop.store.actors.coordinatorIdForProject('fixture')!;
  const coordOn = hOn.loop.store.actors.task(coordOnId);
  assert.ok(coordOn.chatId && coordOn.threadId);
  const coordOnChatId = coordOn.chatId;
  // Let coordinator finish its dispatch turn so only the worker is running and stalls.
  hOn.codex.complete(coordOn.threadId, 'dispatched');
  await hOn.loop.tick();

  const sentBeforeOn = hOn.feishu.sent.length;
  emit(hOn.codex, { threadId: workerOn.threadId, turnId: workerOn.turnId, kind: 'turn_start', createdAt: hOn.now() });
  hOn.advanceClock(10 * 60_000);
  await hOn.loop.tick();
  hOn.advanceClock(2 * 60_000);
  await hOn.loop.watchdog.check();

  const newFeishuMsgs = hOn.feishu.sent.slice(sentBeforeOn);
  assert.equal(newFeishuMsgs.length, 1);
  assert.equal(newFeishuMsgs[0]!.chatId, coordOnChatId);
  assert.match(newFeishuMsgs[0]!.text, new RegExp(workerOn.id));
  assert.equal(workerGroupCount(hOn.loop, hOn.feishu), 0);
});

test('disabling watchdog clears active stalls and stops all checks', async t => {
  const h = await createHarness({
    enabled: true,
    inactivityWarnMs: 5 * 60_000,
    hardTimeoutMs: 15 * 60_000,
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Disable watchdog test');
  assert.ok(worker.threadId && worker.turnId);
  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });

  h.advanceClock(8 * 60_000);
  await h.loop.tick();
  assert.ok(h.loop.watchdog.get(worker.id));

  const revBeforeDisable = h.loop.watchdog.revision();
  h.config.watchdog.enabled = false;
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);
  assert.equal(h.loop.watchdog.snapshot().size, 0);
  assert.ok(h.loop.watchdog.revision() > revBeforeDisable);
});

test('activity arriving right after approval resolution before next tick is never shifted into the future', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 20 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Freeze unfreeze activity regression');
  assert.ok(worker.threadId && worker.turnId);
  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });

  h.advanceClock(4 * 60_000);
  const req: PendingRequest = {
    id: 'req-freeze-1',
    threadId: worker.threadId,
    turnId: worker.turnId,
    kind: 'approval',
    prompt: 'Approve git push?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'fake-epoch',
  };
  h.codex.snapshot(worker.threadId).requests = [req];
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id), null);

  h.advanceClock(40 * 60_000);
  h.codex.snapshot(worker.threadId).requests = [];
  const saved = h.loop.store.actors.task(worker.id);
  saved.requests = [];
  h.loop.store.actors.saveTask(saved);

  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'cmd-push',
    kind: 'tool_start',
    label: '命令 · 执行中',
    text: '$ git push',
    createdAt: h.now(),
  });

  h.advanceClock(25 * 60_000);
  await h.loop.tick();

  assert.equal(h.codex.interrupts.length, 1);
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');
  assert.equal(h.loop.store.actors.task(worker.id).status, 'idle');
});

test('failed L2 interrupt notifies coordinator once, keeps accurate failure guidance, and continues updating elapsed stall duration', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 20 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Failed interrupt reporting');
  assert.ok(worker.threadId && worker.turnId);
  const coordId = h.loop.store.actors.coordinatorIdForProject('fixture')!;
  const coord = h.loop.store.actors.task(coordId);
  if (coord.threadId) {
    h.codex.complete(coord.threadId, 'dispatched');
    await h.loop.tick();
  }

  let interruptCalls = 0;
  h.codex.interrupt = async () => {
    interruptCalls++;
    throw new Error('app-server RPC timed out');
  };

  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });
  h.advanceClock(20 * 60_000);
  await h.loop.tick();

  assert.equal(interruptCalls, 1);
  const stallAt20m = h.loop.watchdog.get(worker.id);
  assert.ok(stallAt20m);
  assert.equal(stallAt20m.level, 'hard_warn');
  assert.match(stallAt20m.message, /自动中断尝试失败/);
  assert.doesNotMatch(stallAt20m.message, /当前策略仅告警不自动中断/);

  const coordInputs = h.loop.store.mailbox.inputs(coordId).filter(item =>
    item.provenance.kind === 'agent' && item.provenance.eventId.includes(`watchdog:interrupt_failed:${worker.turnId}`),
  );
  assert.equal(coordInputs.length, 1);

  const revAt20m = h.loop.watchdog.revision();
  h.advanceClock(30 * 60_000);
  await h.loop.tick();

  assert.equal(interruptCalls, 1);
  const stallAt50m = h.loop.watchdog.get(worker.id);
  assert.ok(stallAt50m);
  assert.equal(stallAt50m.level, 'hard_warn');
  assert.equal(Math.floor(stallAt50m.idleMs / 60_000), 50);
  assert.match(stallAt50m.message, /自动中断尝试失败/);
  assert.ok(h.loop.watchdog.revision() > revAt20m);
});

test('late events from the interrupted turn do not wipe the interrupted stall state until a new turn starts', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 20 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Late tool_end after interrupt');
  assert.ok(worker.threadId && worker.turnId);
  const interruptedTurnId = worker.turnId;

  emit(h.codex, {
    threadId: worker.threadId,
    turnId: interruptedTurnId,
    itemId: 'cmd-hang',
    kind: 'tool_start',
    label: '命令 · 执行中',
    text: '$ npm test',
    createdAt: h.now(),
  });

  h.advanceClock(25 * 60_000);
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');

  emit(h.codex, {
    threadId: worker.threadId,
    turnId: interruptedTurnId,
    itemId: 'cmd-hang',
    kind: 'tool_end',
    label: '命令 · 已终止',
    text: '$ npm test',
    createdAt: h.now() + 500,
  });
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');

  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');

  emit(h.codex, {
    threadId: worker.threadId,
    turnId: 'turn-fresh-next',
    kind: 'turn_start',
    createdAt: h.now() + 2_000,
  });
  assert.equal(h.loop.watchdog.get(worker.id), null);
});

test('restart backfill preserves persisted open tools even when a live event arrives before the first check', async t => {
  const root = await mkdtemp(join(tmpdir(), 'watchdog-restart-order-'));
  let currentNow = Date.now() + 10_000;
  const now = () => currentNow;
  const config = makeConfig(root, {
    inactivityWarnMs: 15 * 60_000,
    stuckToolWarnMs: 20 * 60_000,
    hardTimeoutMs: 45 * 60_000,
    hardAction: 'warn_only',
  });
  const codex1 = new CodexFake();
  const feishu1 = new FeishuFake();
  const github1 = new GitHubFake();
  const loop1 = new ControlPlaneRuntime(config, { github: github1, feishu: feishu1, codex: codex1 }, undefined, { now });

  let loop2: ControlPlaneRuntime | null = null;
  t.after(async () => {
    await loop2?.close().catch(() => undefined);
    await loop1.close().catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const worker = await dispatchWorker(loop1, 'Event before check after restart');
  assert.ok(worker.threadId && worker.turnId);
  emit(codex1, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'stuck-cmd',
    kind: 'tool_start',
    label: '命令 · 执行中',
    text: '$ npm test',
    createdAt: currentNow,
  });
  await loop1.close();

  currentNow += 24 * 60_000;
  const codex2 = new CodexFake();
  codex2.threads.set(worker.threadId, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    status: 'running',
    requests: [],
    outputs: [],
    seenInputIds: [],
    error: null,
  });
  const store2 = new ControlPlaneStore(config.dataDir);
  loop2 = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu: new FeishuFake(), codex: codex2 }, store2, { now });

  emit(codex2, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'stuck-cmd',
    kind: 'tool_output',
    label: '命令 · 输出',
    text: 'still waiting...',
    createdAt: currentNow,
  });

  await loop2.watchdog.check(currentNow);
  const stall = loop2.watchdog.get(worker.id);
  assert.ok(stall);
  assert.equal(stall.level, 'warn');
  assert.equal(stall.kind, 'stuck_tool');
  assert.equal(stall.stuckTool?.itemId, 'stuck-cmd');
});

test('stuck_tool hard_warn downgrades immediately to warn when live output resumes', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 20 * 60_000,
    hardAction: 'warn_only',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Downgrade hard_warn on activity');
  assert.ok(worker.threadId && worker.turnId);
  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'long-build',
    kind: 'tool_start',
    label: '命令 · 执行中',
    text: '$ npm run build',
    createdAt: h.now(),
  });

  h.advanceClock(25 * 60_000);
  await h.loop.tick();
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'hard_warn');

  const revBefore = h.loop.watchdog.revision();
  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'long-build',
    kind: 'tool_output',
    label: '命令 · 输出',
    text: 'compiling module 42/100',
    createdAt: h.now() + 1_000,
  });
  const afterOutput = h.loop.watchdog.get(worker.id);
  assert.ok(afterOutput);
  assert.equal(afterOutput.level, 'warn');
  assert.equal(afterOutput.kind, 'stuck_tool');
  assert.ok(h.loop.watchdog.revision() > revBefore);
});

test('host MCP tool mirror tool_end closes watchdog open tool without persisting mirror events', async t => {
  const h = await createHarness({
    inactivityWarnMs: 15 * 60_000,
    stuckToolWarnMs: 20 * 60_000,
    hardTimeoutMs: 45 * 60_000,
    hardAction: 'warn_only',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Verify host MCP mirror pairing');
  assert.ok(worker.threadId && worker.turnId);
  const eventsBefore = h.loop.store.actors.readExecutionEvents(worker.id).length;

  // Simulate AGY emitting mirror tool_start, host executing project_board, then AGY emitting mirror tool_end.
  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'call_mirror_pb_1',
    kind: 'tool_start',
    label: '命令 · in_progress',
    text: '$ MCP Tool project_board',
    createdAt: h.now(),
  });
  await h.loop.projectCall(
    worker.id,
    { tool: 'project_board', arguments: { view: 'my_task', offset: 0, limit: 20 } },
    undefined,
    { threadId: worker.threadId, turnId: worker.turnId, connectionEpoch: 'epoch-1' },
    'mcp:host-pb-1',
  );
  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'call_mirror_pb_1',
    kind: 'tool_end',
    label: '命令 · completed',
    text: '$ MCP Tool project_board',
    createdAt: h.now() + 500,
  });

  // Only the structured host-tool event is persisted; mirror start/end remain deduplicated.
  const persisted = h.loop.store.actors.readExecutionEvents(worker.id);
  assert.equal(persisted.length, eventsBefore + 1);
  assert.ok(persisted.at(-1)?.itemId?.startsWith('host-tool:'));

  // Worker keeps working normally past stuckToolWarnMs (20m). Watchdog must NOT falsely flag project_board as stuck.
  for (let i = 1; i <= 5; i++) {
    h.advanceClock(5 * 60_000);
    emit(h.codex, {
      threadId: worker.threadId,
      turnId: worker.turnId,
      itemId: `real_cmd_${i}`,
      kind: 'tool_start',
      label: '命令 · in_progress',
      text: `$ echo step ${i}`,
      createdAt: h.now(),
    });
    emit(h.codex, {
      threadId: worker.threadId,
      turnId: worker.turnId,
      itemId: `real_cmd_${i}`,
      kind: 'tool_end',
      label: '命令 · completed',
      text: `$ echo step ${i}`,
      createdAt: h.now() + 1_000,
    });
    await h.loop.tick();
    assert.equal(h.loop.watchdog.get(worker.id), null, `should not stall at +${i * 5}m`);
  }
  assert.equal(coordinatorWatchdogInputs(h.loop).length, 0);

  // If a mirrored host tool genuinely never ends, watchdog still flags it and clears when mirror tool_end arrives.
  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'call_mirror_stuck_2',
    kind: 'tool_start',
    label: '命令 · in_progress',
    text: '$ MCP Tool project_board',
    createdAt: h.now(),
  });
  h.advanceClock(21 * 60_000);
  await h.loop.tick();
  const genuineStall = h.loop.watchdog.get(worker.id);
  assert.ok(genuineStall);
  assert.equal(genuineStall.kind, 'stuck_tool');
  assert.equal(genuineStall.stuckTool?.itemId, 'call_mirror_stuck_2');

  emit(h.codex, {
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: 'call_mirror_stuck_2',
    kind: 'tool_end',
    label: '命令 · completed',
    text: '$ MCP Tool project_board',
    createdAt: h.now() + 1_000,
  });
  assert.equal(h.loop.watchdog.get(worker.id), null);
});

test('watchdog.check tracks running stalls, preserves interrupted stalls, and prunes completed actors without scanning all actors', async t => {
  const h = await createHarness({
    inactivityWarnMs: 5 * 60_000,
    stuckToolWarnMs: 10 * 60_000,
    hardTimeoutMs: 20 * 60_000,
    hardAction: 'interrupt_and_report',
  });
  t.after(() => h.cleanup());

  const worker = await dispatchWorker(h.loop, 'Scoped watchdog check');
  assert.ok(worker.threadId && worker.turnId);
  const coordId = h.loop.store.actors.coordinatorIdForProject('fixture')!;
  const coord = h.loop.store.actors.task(coordId);
  for (let i = 0; i < 60; i++) {
    const id = `settled-watchdog-worker-${i}`;
    h.loop.store.actors.createWorker({
      id,
      projectId: 'fixture',
      sourceId: `dispatch:fixture:settled-wd-${i}`,
      prompt: `historical worker ${i}`,
      dispatchedAt: h.now(),
      dispatchRequestId: `req-settled-wd-${i}`,
      dispatchedByActorId: coordId,
      contextDirectory: coord.contextDirectory,
      skillPath: null,
      capability: { backend: 'codex', model: 'gpt-5.4', reasoningEffort: 'high' },
      placement: { kind: 'bound', node: 'local' },
    });
    const historical = h.loop.store.actors.task(id);
    historical.status = 'idle';
    historical.executionStatus = 'completed';
    h.loop.store.actors.saveTask(historical);
    h.loop.store.actors.recordCompletion({
      taskId: id,
      callerId: coordId,
      projectId: 'fixture',
      requestId: `settled-wd-finish-${i}`,
      outcome: 'delivered',
      summary: 'done',
      deliveryReferences: [],
      inboxSequence: 0,
      pendingInputIds: [],
      at: h.now(),
    });
  }

  emit(h.codex, { threadId: worker.threadId, turnId: worker.turnId, kind: 'turn_start', createdAt: h.now() });

  const originalTasks = h.loop.store.actors.tasks.bind(h.loop.store.actors);
  let fullTasksScans = 0;
  h.loop.store.actors.tasks = () => {
    fullTasksScans++;
    return originalTasks();
  };

  h.advanceClock(6 * 60_000);
  await h.loop.watchdog.check();
  assert.equal(fullTasksScans, 0);
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'warn');

  h.advanceClock(15 * 60_000);
  await h.loop.watchdog.check();
  assert.equal(fullTasksScans, 0);
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');

  await h.loop.watchdog.check();
  assert.equal(fullTasksScans, 0);
  assert.equal(h.loop.watchdog.get(worker.id)?.level, 'interrupted');

  h.loop.store.actors.recordCompletion({
    taskId: worker.id,
    callerId: coordId,
    projectId: 'fixture',
    requestId: 'wd-worker-finish',
    outcome: 'delivered',
    summary: 'finished',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
    at: h.now(),
  });
  await h.loop.watchdog.check();
  assert.equal(fullTasksScans, 0);
  assert.equal(h.loop.watchdog.get(worker.id), null);
});
