import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { applyReloadableConfig, configSchema, ExecutionConfigWatcher, loadConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { deriveActorOperational } from '../src/dashboard/view-model.js';
import { RetryableCreationError, type PendingRequest } from '../src/domain.js';
import {
  isWorkerSlotQueuedReason,
  resolveWorkerSlotLimit,
  type ExecutionCapabilities,
} from '../src/execution.js';
import { tickWithCoordinator } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

class NamedAgyFake extends CodexFake {
  readonly capabilities: ExecutionCapabilities = {
    backend: 'agy',
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: true,
    supportsBatchDelivery: true,
  };

  constructor(private readonly prefix: string) {
    super();
  }

  override async createThread(input: Parameters<CodexFake['createThread']>[0]): Promise<string> {
    const rawId = await super.createThread(input);
    const id = `${this.prefix}-${rawId}`;
    const snap = this.threads.get(rawId)!;
    this.threads.delete(rawId);
    snap.threadId = id;
    this.threads.set(id, snap);
    return id;
  }
}

async function createSlotsFixture(
  t: TestContext,
  options: {
    maxConcurrentWorkers?: number | Record<string, number>;
    neoMaxConcurrentWorkers?: number;
    includeNeo?: boolean;
    watchdog?: {
      enabled?: boolean;
      inactivityWarnMs?: number;
      stuckToolWarnMs?: number;
      hardTimeoutMs?: number;
      hardAction?: 'warn_only' | 'interrupt_and_report';
    };
    now?: () => number;
    recovery?: { maxAttempts?: number; retryDelayMs?: number; maxRetryDelayMs?: number };
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-slots-'));
  const codexProfile = testExecution.worker;
  const agyLocalProfile = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const agyNeoProfile = { backend: 'agy' as const, node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' as const };

  const workerProfiles = options.includeNeo
    ? [codexProfile, agyLocalProfile, agyNeoProfile]
    : [codexProfile, agyLocalProfile];

  const config = configSchema.parse({
    execution: {
      coordinator: testExecution.coordinator,
      worker: workerProfiles,
      ...(options.maxConcurrentWorkers !== undefined ? { maxConcurrentWorkers: options.maxConcurrentWorkers } : {}),
      ...(options.includeNeo
        ? {
            nodes: {
              neo: {
                transport: 'ssh',
                sshTarget: 'dev@neo.local',
                remoteHome: '/home/dev',
                ...(options.neoMaxConcurrentWorkers !== undefined
                  ? { maxConcurrentWorkers: options.neoMaxConcurrentWorkers }
                  : {}),
              },
            },
            backends: {
              agy: {
                mcpPublicHost: '192.168.1.10',
              },
            },
          }
        : {}),
    },
    ...(options.watchdog ? { watchdog: options.watchdog } : {}),
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: {
      maxAttempts: options.recovery?.maxAttempts ?? 2,
      retryDelayMs: options.recovery?.retryDelayMs ?? 1,
      maxRetryDelayMs: options.recovery?.maxRetryDelayMs ?? 100,
    },
    projects: [{ id: 'slot-proj', name: 'Slots Project', directory: root, repositories: [] }],
  });

  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agyLocal = new NamedAgyFake('agy-local');
  const agyNeo = options.includeNeo ? new NamedAgyFake('agy-neo') : undefined;
  const remoteFiles = options.includeNeo
    ? {
        ensureDirectory: async () => {},
        stageFile: async () => {},
      }
    : undefined;

  const loop = new ControlPlaneRuntime(
    config,
    {
      github,
      feishu,
      codex,
      agy: agyLocal,
      ...(agyNeo ? { routes: { 'agy@neo': agyNeo } } : {}),
      ...(remoteFiles ? { remoteFiles } : {}),
    },
    undefined,
    options.now ? { now: options.now } : undefined,
  );

  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.routing('slot-proj')!.coordinatorTaskId;
  const coordinator = loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId);
  codex.complete(coordinator.threadId, 'Coordinator ready.');
  await loop.tick();

  const dispatch = async (
    requestId: string,
    prompt: string,
    profile: typeof codexProfile | typeof agyLocalProfile | typeof agyNeoProfile = agyLocalProfile,
    dispatchOptions: { deferWakeup?: boolean } = {},
  ) => {
    const title = prompt.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Worker task';
    const call = {
      tool: 'manage_worker' as const,
      arguments: {
        action: 'dispatch' as const,
        requestId,
        title,
        prompt,
        execution: profile,
        newTask: { title, source: { kind: 'manual' as const } },
      },
    };
    const receipt = (dispatchOptions.deferWakeup
      ? await loop.projects.call(coordinatorId, call)
      : await loop.projectCall(coordinatorId, call)) as { taskId: string };
    if (!dispatchOptions.deferWakeup) await loop.lanes.drain();
    return receipt.taskId;
  };

  const emitTurnEnd = (fake: CodexFake, threadId: string, summary = 'Done.') => {
    const turnId = fake.snapshot(threadId).turnId!;
    fake.complete(threadId, summary);
    fake.onEvent?.({
      threadId,
      turnId,
      itemId: null,
      kind: 'turn_end',
      label: '完成',
      text: '',
      createdAt: Date.now(),
    });
  };

  const waitUntil = async (predicate: () => boolean, label: string) => {
    for (let i = 0; i < 100; i++) {
      if (predicate()) return;
      await loop.lanes.drain();
      if (predicate()) return;
      await delay(5);
    }
    assert.fail(`Timed out waiting for: ${label}`);
  };

  return {
    root,
    config,
    github,
    feishu,
    codex,
    agyLocal,
    agyNeo,
    codexProfile,
    agyLocalProfile,
    agyNeoProfile,
    loop,
    coordinatorId,
    dispatch,
    emitTurnEnd,
    waitUntil,
  };
}

test('maxConcurrentWorkers config validates routes/nodes, resolves precedence, and hot-reloads node slot limits while still rejecting topology edits', async t => {
  // Unconfigured -> unlimited (null)
  const legacy = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
  });
  assert.equal(resolveWorkerSlotLimit(legacy.execution, { backend: 'codex', node: 'local' }), null);
  assert.equal(resolveWorkerSlotLimit(legacy.execution, { backend: 'agy', node: 'local' }), null);

  // Precedence: exact route > node inline > node map > numeric fallback
  const layered = configSchema.parse({
    execution: {
      coordinator: testExecution.coordinator,
      worker: [
        testExecution.worker,
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
        { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      maxConcurrentWorkers: { local: 4, codex: 2, 'agy@neo': 5 },
      nodes: {
        neo: {
          transport: 'ssh',
          sshTarget: 'dev@neo.local',
          maxConcurrentWorkers: 3,
        },
      },
      backends: { agy: { mcpPublicHost: '192.168.1.10' } },
    },
    feishu: { userOpenId: 'owner' },
  });
  assert.equal(resolveWorkerSlotLimit(layered.execution, { backend: 'codex', node: 'local' }), 2);
  assert.equal(resolveWorkerSlotLimit(layered.execution, { backend: 'agy', node: 'local' }), 4);
  assert.equal(resolveWorkerSlotLimit(layered.execution, { backend: 'agy', node: 'neo' }), 5);

  // Invalid keys rejected at boundary
  assert.equal(configSchema.safeParse({
    execution: { ...testExecution, maxConcurrentWorkers: { ghost: 2 } },
    feishu: { userOpenId: 'owner' },
  }).success, false);
  assert.equal(configSchema.safeParse({
    execution: { ...testExecution, maxConcurrentWorkers: 0 },
    feishu: { userOpenId: 'owner' },
  }).success, false);
  assert.equal(configSchema.safeParse({
    execution: { ...testExecution, maxConcurrentWorkers: { codex: 1, 'codex@local': 2 } },
    feishu: { userOpenId: 'owner' },
  }).success, false);

  // Hot-reload node maxConcurrentWorkers succeeds; changing sshTarget still throws
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-slot-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const writeCfg = (neoLimit: number, sshTarget = 'dev@neo.local', localLimit?: number) => writeFile(configPath, JSON.stringify({
    execution: {
      coordinator: testExecution.coordinator,
      worker: [
        testExecution.worker,
        { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      ...(localLimit !== undefined ? { maxConcurrentWorkers: { local: localLimit } } : {}),
      nodes: {
        neo: {
          transport: 'ssh',
          sshTarget,
          maxConcurrentWorkers: neoLimit,
        },
      },
      backends: { agy: { mcpPublicHost: '192.168.1.10' } },
    },
    feishu: { userOpenId: 'owner' },
  }));

  await writeCfg(1, 'dev@neo.local', 2);
  const loaded = await loadConfig(configPath);
  const errors: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, loaded, err => errors.push(err));
  watcher.start();
  t.after(() => watcher.close());

  await writeCfg(4, 'dev@neo.local', 3);
  for (let i = 0; i < 100 && loaded.execution.nodes?.neo?.maxConcurrentWorkers !== 4; i++) await delay(10);
  assert.equal(loaded.execution.nodes?.neo?.maxConcurrentWorkers, 4);
  assert.equal(resolveWorkerSlotLimit(loaded.execution, { backend: 'codex', node: 'local' }), 3);
  assert.equal(errors.length, 0);

  // Changing sshTarget must still be rejected by reload guard
  const nextChangedHost = configSchema.parse({
    ...loaded,
    execution: {
      ...loaded.execution,
      nodes: {
        neo: { ...loaded.execution.nodes!.neo!, sshTarget: 'dev@other.local' },
      },
    },
  });
  assert.throws(() => applyReloadableConfig(loaded, nextChangedHost), /restart Agent Loop/);
});

test('enforces per-(backend, node) worker slot caps, never limits coordinator, and exposes observable queued status without failing', async t => {
  const fx = await createSlotsFixture(t, {
    includeNeo: true,
    maxConcurrentWorkers: { codex: 1, agy: 1 },
    neoMaxConcurrentWorkers: 1,
  });

  // Dispatch 2 workers on agy@local, 2 on agy@neo, and 1 on codex@local
  const agyLocal1 = await fx.dispatch('w-al-1', 'AGY local 1', fx.agyLocalProfile);
  const agyLocal2 = await fx.dispatch('w-al-2', 'AGY local 2', fx.agyLocalProfile);
  const agyNeo1 = await fx.dispatch('w-an-1', 'AGY neo 1', fx.agyNeoProfile);
  const agyNeo2 = await fx.dispatch('w-an-2', 'AGY neo 2', fx.agyNeoProfile);
  const codex1 = await fx.dispatch('w-cx-1', 'Codex local 1', fx.codexProfile);

  await fx.loop.tick();

  // Exactly 1 running per route; excess workers remain cleanly queued (pending, not failed)
  assert.equal(fx.loop.store.actors.task(agyLocal1).status, 'running');
  assert.equal(fx.loop.store.actors.task(agyNeo1).status, 'running');
  assert.equal(fx.loop.store.actors.task(codex1).status, 'running');

  const queuedLocal = fx.loop.store.actors.task(agyLocal2);
  const queuedNeo = fx.loop.store.actors.task(agyNeo2);
  assert.equal(queuedLocal.status, 'pending');
  assert.equal(queuedLocal.executionStatus, 'unbound');
  assert.equal(queuedLocal.recovery.attempts, 0);
  assert.ok(isWorkerSlotQueuedReason(queuedLocal.reason), `Expected queued reason, got: ${queuedLocal.reason}`);
  assert.equal(queuedNeo.status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(queuedNeo.reason));

  // Dashboard read-only view-model surfaces queued subLabel cleanly under idle (never failed/attention)
  const opView = deriveActorOperational({
    role: 'worker',
    status: queuedLocal.status,
    executionStatus: queuedLocal.executionStatus,
    formalCompletion: 'active',
    reason: queuedLocal.reason,
    requests: [],
    recovery: queuedLocal.recovery,
    chatId: null,
  });
  assert.equal(opView.status, 'idle');
  assert.equal(opView.subLabel, '排队等待槽位');

  // Coordinator on codex@local is NEVER blocked even though codex@local worker slot is 1/1 full!
  const coordStartsBefore = fx.codex.starts.length;
  await fx.loop.workbench.sendCoordinatorMessage({
    projectId: 'slot-proj',
    text: 'Coordinator urgent check while workers are full',
    idempotencyKey: 'coord-never-limited',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();
  assert.equal(fx.codex.starts.length, coordStartsBefore + 1);
  assert.equal(fx.loop.store.actors.task(fx.coordinatorId).status, 'running');

  // Slot status snapshot matches active/queued per route
  const statusSnapshot = fx.loop.workerSlotStatus();
  const agyLocalSnap = statusSnapshot.find(item => item.routeKey === 'agy');
  const agyNeoSnap = statusSnapshot.find(item => item.routeKey === 'agy@neo');
  assert.equal(agyLocalSnap?.limit, 1);
  assert.deepEqual(agyLocalSnap?.runningTaskIds, [agyLocal1]);
  assert.deepEqual(agyLocalSnap?.queued.map(q => q.taskId), [agyLocal2]);
  assert.equal(agyNeoSnap?.limit, 1);
  assert.deepEqual(agyNeoSnap?.runningTaskIds, [agyNeo1]);
  assert.deepEqual(agyNeoSnap?.queued.map(q => q.taskId), [agyNeo2]);
});

test('user follow-up worker preempts via +1 reserved slot and outranks normal queued workers on immediate turn_end wake', async t => {
  const fx = await createSlotsFixture(t, { maxConcurrentWorkers: { agy: 1 } });

  // Bootstrap W3 and W4 as existing idle workers first so they can receive direct user follow-ups
  const w3 = await fx.dispatch('w-3', 'Worker 3 initial', fx.agyLocalProfile);
  await fx.loop.tick();
  const w3Thread = fx.loop.store.actors.task(w3).threadId!;
  fx.emitTurnEnd(fx.agyLocal, w3Thread, 'W3 idle');
  await fx.waitUntil(() => fx.loop.store.actors.task(w3).status === 'idle', 'W3 settles to idle after turn_end');

  const w4 = await fx.dispatch('w-4', 'Worker 4 initial', fx.agyLocalProfile);
  await fx.loop.tick();
  const w4Thread = fx.loop.store.actors.task(w4).threadId!;
  fx.emitTurnEnd(fx.agyLocal, w4Thread, 'W4 idle');
  await fx.waitUntil(() => fx.loop.store.actors.task(w4).status === 'idle', 'W4 settles to idle after turn_end');

  // Now fill the 1 normal slot with W1 and queue normal W2
  const w1 = await fx.dispatch('w-1', 'Normal worker 1', fx.agyLocalProfile);
  const w2 = await fx.dispatch('w-2', 'Normal worker 2', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w1).status, 'running');
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(w2).reason));

  // Direct human follow-up (origin === 'user') to W3 preempts immediately using the +1 reserved slot!
  await fx.loop.workbench.sendWorkerMessage({
    taskId: w3,
    text: 'User direct follow-up on W3',
    idempotencyKey: 'user-preempt-w3',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.waitUntil(() => fx.loop.store.actors.task(w3).status === 'running', 'W3 +1 slot preemption');
  assert.equal(fx.loop.store.actors.task(w1).status, 'running');
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending');

  // A second concurrent user follow-up to W4 reaches limit+1 (2/1) -> queued with user_followup priority (bounded, not unbounded)
  await fx.loop.workbench.sendWorkerMessage({
    taskId: w4,
    text: 'User direct follow-up on W4',
    idempotencyKey: 'user-queue-w4',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  assert.equal(fx.loop.store.actors.task(w4).status, 'idle');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(w4).reason));

  // Emit turn_end on W1 WITHOUT calling loop.tick(): W4 (user_followup) must wake immediately BEFORE normal W2!
  const w1Thread = fx.loop.store.actors.task(w1).threadId!;
  fx.emitTurnEnd(fx.agyLocal, w1Thread, 'W1 finished.');
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w1).status === 'idle' && fx.loop.store.actors.task(w4).status === 'running',
    'immediate turn_end wake of W4 before W2 without tick',
  );
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending', 'W2 must still wait while W3 and W4 occupy 2 slots');

  // Finish W3 (1 running left: W4) -> still 1/1 full so W2 waits; then finish W4 (0 running) -> W2 wakes immediately without tick!
  fx.emitTurnEnd(fx.agyLocal, w3Thread, 'W3 finished.');
  await fx.waitUntil(() => fx.loop.store.actors.task(w3).status === 'idle', 'W3 idle');
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending');

  fx.emitTurnEnd(fx.agyLocal, w4Thread, 'W4 finished.');
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w4).status === 'idle' && fx.loop.store.actors.task(w2).status === 'running',
    'immediate turn_end wake of normal W2 when slot opens',
  );
  assert.equal(fx.loop.store.actors.task(w2).reason, null);
});

test('user follow-up outranks earlier normal dispatch when both contend for an empty slot, and pause/reload/watchdog-interrupt release slots immediately', async t => {
  let clock = Date.now();
  const fx = await createSlotsFixture(t, {
    maxConcurrentWorkers: { agy: 1 },
    now: () => clock,
    watchdog: {
      enabled: true,
      inactivityWarnMs: 60_000,
      stuckToolWarnMs: 60_000,
      hardTimeoutMs: 120_000,
      hardAction: 'interrupt_and_report',
    },
  });

  // Create idle worker W_user
  const wUser = await fx.dispatch('w-prio-user', 'Initial W_user', fx.agyLocalProfile);
  await fx.loop.tick();
  const wUserThread = fx.loop.store.actors.task(wUser).threadId!;
  fx.emitTurnEnd(fx.agyLocal, wUserThread, 'W_user idle');
  await fx.waitUntil(() => fx.loop.store.actors.task(wUser).status === 'idle', 'W_user settles to idle');

  // Dispatch a normal worker W_normal AND enqueue a user follow-up on W_user before next tick
  const wNormal = await fx.dispatch('w-prio-normal', 'Normal work', fx.agyLocalProfile, { deferWakeup: true });
  fx.loop.store.mailbox.receive(
    wUser,
    {
      id: 'dashboard:prio-u1',
      chatId: '',
      senderId: 'owner',
      chatType: 'group',
      text: 'Urgent user question',
      attachments: [],
      createdAt: clock,
    },
    'user',
  );

  // Single tick: W_user MUST win the empty slot over W_normal
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wUser).status, 'running');
  assert.equal(fx.loop.store.actors.task(wNormal).status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(wNormal).reason));

  // Seed turn_start at `clock` so watchdog tracks inactivity relative to `clock`
  const wUserActiveTurnId = fx.loop.store.actors.task(wUser).turnId!;
  fx.agyLocal.onEvent?.({
    threadId: wUserThread,
    turnId: wUserActiveTurnId,
    itemId: null,
    kind: 'turn_start',
    label: '开始',
    text: '',
    createdAt: clock,
  });

  // Verify Watchdog NEVER flags queued W_normal, and Watchdog L2 interrupt on W_user immediately wakes W_normal!
  clock += 130_000;
  await fx.loop.watchdog.check(clock);
  await fx.loop.watchdog.drain();
  assert.equal(fx.loop.watchdog.get(wNormal), null, 'Queued worker must never trigger watchdog stall');
  assert.equal(fx.loop.watchdog.get(wUser)?.level, 'interrupted');
  await fx.waitUntil(() => fx.loop.store.actors.task(wNormal).status === 'running', 'W_normal wakes after watchdog interrupts W_user');

  // Queue another normal worker W_extra and verify operator pause on W_normal wakes W_extra immediately
  const wExtra = await fx.dispatch('w-extra', 'Extra worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wExtra).status, 'pending');

  await fx.loop.control(wNormal, 'pause');
  await fx.waitUntil(() => fx.loop.store.actors.task(wExtra).status === 'running', 'W_extra wakes after pause');

  // Queue W_reload while W_extra runs, raise limit via hot-reload + onConfigReload() -> W_reload wakes immediately
  const wReload = await fx.dispatch('w-reload', 'Reload worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wReload).status, 'pending');

  fx.config.execution.maxConcurrentWorkers = { agy: 2 };
  await fx.loop.onConfigReload();
  await fx.waitUntil(() => fx.loop.store.actors.task(wReload).status === 'running', 'W_reload wakes on limit increase reload');
});

test('slot queueing does not interfere with P0-2 exponential backoff retries or consume retry attempts while queued', async t => {
  const fx = await createSlotsFixture(t, {
    maxConcurrentWorkers: { agy: 1 },
    recovery: { maxAttempts: 2, retryDelayMs: 30, maxRetryDelayMs: 200 },
  });

  // Make first createThread fail with RetryableCreationError
  const origCreate = fx.agyLocal.createThread.bind(fx.agyLocal);
  let failOnce = true;
  fx.agyLocal.createThread = async input => {
    if (failOnce) {
      failOnce = false;
      throw new RetryableCreationError('Transient cold-start EOF');
    }
    return origCreate(input);
  };

  const wRetry = await fx.dispatch('w-retry', 'Retryable creation worker', fx.agyLocalProfile);
  await fx.loop.tick();

  const afterFault = fx.loop.store.actors.task(wRetry);
  assert.equal(afterFault.status, 'pending');
  assert.equal(afterFault.recovery.attempts, 0);
  assert.ok(afterFault.recovery.nextAttemptAt !== null && afterFault.recovery.nextAttemptAt > Date.now());

  // While wRetry is waiting in backoff, wHolder takes the 1 available slot cleanly (backoff worker does NOT hold a slot)
  const wHolder = await fx.dispatch('w-holder', 'Holder worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wHolder).status, 'running');

  // Wait past wRetry backoff deadline while slot is still full -> wRetry queues WITHOUT consuming recovery.attempts!
  await delay(50);
  await fx.loop.tick();
  const queuedRetry = fx.loop.store.actors.task(wRetry);
  assert.equal(queuedRetry.status, 'pending');
  assert.equal(queuedRetry.recovery.attempts, 0, 'Queued wait must not burn retry attempts');
  assert.ok(isWorkerSlotQueuedReason(queuedRetry.reason));

  // Release wHolder via turn_end -> wRetry wakes immediately, executes its retry, and succeeds cleanly!
  const holderThread = fx.loop.store.actors.task(wHolder).threadId!;
  fx.emitTurnEnd(fx.agyLocal, holderThread, 'Holder done.');
  await fx.waitUntil(() => fx.loop.store.actors.task(wRetry).status === 'running', 'wRetry resumes and succeeds once slot opens');
  const recovered = fx.loop.store.actors.task(wRetry);
  assert.ok(recovered.threadId);
  assert.equal(recovered.recovery.attempts, 0);
  assert.equal(recovered.recovery.lastError, null);
  assert.equal(recovered.reason, null);
  assert.equal(fx.agyLocal.created.length, 2);
});

test('pause failure during interrupt still releases worker slot, and completing a queued worker clears stale queued reason', async t => {
  const fx = await createSlotsFixture(t, { maxConcurrentWorkers: { agy: 1 } });

  const w1 = await fx.dispatch('w-pause-err-1', 'Running worker', fx.agyLocalProfile);
  const w2 = await fx.dispatch('w-pause-err-2', 'Queued worker 2', fx.agyLocalProfile);
  const w3 = await fx.dispatch('w-pause-err-3', 'Queued worker 3 to complete', fx.agyLocalProfile);
  await fx.loop.tick();

  assert.equal(fx.loop.store.actors.task(w1).status, 'running');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(w2).reason));
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(w3).reason));

  await fx.loop.projectCall(fx.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'complete-queued-w3',
      workerTaskId: w3,
      outcome: 'terminated',
      summary: 'Cancelled while queued.',
      deliverables: [],
    },
  });
  await fx.loop.lanes.drain();
  assert.equal(fx.loop.store.actors.task(w3).reason, null);

  const origInterrupt = fx.agyLocal.interrupt.bind(fx.agyLocal);
  let failInterruptOnce = true;
  fx.agyLocal.interrupt = async input => {
    if (failInterruptOnce) {
      failInterruptOnce = false;
      throw new Error('Transient interrupt RPC failure');
    }
    return origInterrupt(input);
  };

  await assert.rejects(() => fx.loop.control(w1, 'pause'), /Transient interrupt RPC failure/);
  assert.equal(fx.loop.store.actors.task(w1).status, 'paused');
  await fx.waitUntil(() => fx.loop.store.actors.task(w2).status === 'running', 'W2 wakes even when pause interrupt threw');
});

test('tick excludes settled completed historical workers while advancing every actionable actor category', async t => {
  const fx = await createSlotsFixture(t, {
    maxConcurrentWorkers: { agy: 1 },
    recovery: { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 50 },
  });

  // Seed 200 settled completed historical workers
  const settledIds: string[] = [];
  const baseTime = Date.now() - 100_000;
  for (let i = 0; i < 200; i++) {
    const id = `settled-worker-${i}`;
    fx.loop.store.actors.createWorker({
      id,
      projectId: 'slot-proj',
      sourceId: `settled-source-${i}`,
      prompt: `Historical settled task ${i}`,
      dispatchedAt: baseTime + i,
      dispatchRequestId: `settled-req-${i}`,
      dispatchedByActorId: fx.coordinatorId,
      contextDirectory: fx.root,
      skillPath: null,
      execution: fx.codexProfile,
      createdAt: baseTime + i,
    });
    const settled = fx.loop.store.actors.task(id);
    settled.status = 'idle';
    settled.executionStatus = 'completed';
    settled.updatedAt = baseTime + i;
    fx.loop.store.actors.saveTask(settled);
    fx.loop.store.actors.recordCompletion({
      taskId: id,
      callerId: fx.coordinatorId,
      projectId: 'slot-proj',
      requestId: `settled-finish-${i}`,
      outcome: 'delivered',
      summary: `Settled ${i}`,
      deliveryReferences: [],
      inboxSequence: 0,
      pendingInputIds: [],
      at: baseTime + i,
    });
    settledIds.push(id);
  }

  const finishWorker = async (workerTaskId: string, requestId: string) => {
    await fx.loop.projectCall(fx.coordinatorId, {
      tool: 'manage_worker',
      arguments: {
        action: 'finish',
        requestId,
        workerTaskId,
        outcome: 'delivered',
        summary: `Completed ${workerTaskId}`,
        deliverables: [],
      },
    });
    await fx.loop.lanes.drain();
  };

  // (b) Completed worker that will receive a continuation user input
  const wCompletedResume = await fx.dispatch('cand-b', 'Completed continuation worker', fx.codexProfile);
  await fx.loop.tick();
  fx.codex.complete(fx.loop.store.actors.task(wCompletedResume).threadId!, 'B done');
  await fx.loop.tick();
  await finishWorker(wCompletedResume, 'finish-cand-b');

  // (c) Failed worker that will receive a continuation user input
  const wFailedResume = await fx.dispatch('cand-c', 'Failed continuation worker', fx.codexProfile);
  await fx.loop.tick();
  fx.codex.complete(fx.loop.store.actors.task(wFailedResume).threadId!, 'C done');
  await fx.loop.tick();
  {
    const failed = fx.loop.store.actors.task(wFailedResume);
    failed.status = 'failed';
    failed.executionStatus = 'unknown';
    failed.recovery.lastUserInputSeq = 0;
    fx.loop.store.actors.saveTask(failed);
  }

  // (d) Paused worker that will receive a new pending input (must become held)
  const wPaused = await fx.dispatch('cand-d', 'Paused worker', fx.codexProfile);
  await fx.loop.tick();
  await fx.loop.control(wPaused, 'pause');

  // (e) Completed worker that will have a pending outbox output (must flush)
  const wCompletedOutbox = await fx.dispatch('cand-e', 'Completed outbox worker', fx.codexProfile);
  await fx.loop.tick();
  fx.codex.complete(fx.loop.store.actors.task(wCompletedOutbox).threadId!, 'E done');
  await fx.loop.tick();
  await finishWorker(wCompletedOutbox, 'finish-cand-e');

  // (f) Worker that will fault on transport inspect and schedule recovery_next_attempt_at
  const wRecovery = await fx.dispatch('cand-f', 'Recovery due worker', fx.codexProfile);
  await fx.loop.tick();
  const wRecoveryThread = fx.loop.store.actors.task(wRecovery).threadId!;

  // (g) Worker with a live native approval request waiting for a pending approval action
  const wApproval = await fx.dispatch('cand-g', 'Pending approval worker', fx.codexProfile);
  await fx.loop.tick();
  const wApprovalTask = fx.loop.store.actors.task(wApproval);
  const wApprovalThread = wApprovalTask.threadId!;
  const wApprovalTurn = fx.codex.snapshot(wApprovalThread).turnId!;
  const approvalReq: PendingRequest = {
    id: 'cand-approval-req',
    threadId: wApprovalThread,
    turnId: wApprovalTurn,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve command execution?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  fx.codex.snapshot(wApprovalThread).requests = [approvalReq];
  await fx.loop.tick();

  // (h) Completed worker whose initial thread release failed (tracked in pendingThreadReleases)
  const wRelease = await fx.dispatch('cand-h', 'Pending release worker', fx.codexProfile);
  await fx.loop.tick();
  const wReleaseThread = fx.loop.store.actors.task(wRelease).threadId!;
  fx.codex.complete(wReleaseThread, 'H done');
  await fx.loop.tick();
  fx.codex.releaseErrors.set(wReleaseThread, new Error('Transient thread release error'));
  await finishWorker(wRelease, 'finish-cand-h');
  assert.equal(fx.codex.releasedThreads.includes(wReleaseThread), false);

  // (i) Worker queued in worker slots behind an active agy@local holder
  const wAgyHolder = await fx.dispatch('cand-i-holder', 'AGY holder worker', fx.agyLocalProfile);
  const wAgyQueued = await fx.dispatch('cand-i-queued', 'AGY queued worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wAgyHolder).status, 'running');
  assert.equal(fx.loop.store.actors.task(wAgyQueued).status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(wAgyQueued).reason));

  // Trigger (f) recovery fault right before staging the final tick so earlier setup ticks do not consume it
  fx.codex.inspectErrors.set(wRecoveryThread, new Error('Transient transport drop'));
  await fx.loop.tick();
  fx.codex.inspectErrors.delete(wRecoveryThread);
  await delay(10);
  const recoveryTaskBefore = fx.loop.store.actors.task(wRecovery);
  assert.ok(recoveryTaskBefore.recovery.nextAttemptAt !== null && recoveryTaskBefore.recovery.nextAttemptAt <= Date.now());
  const recoveriesBefore = fx.codex.recoveries;

  // Now stage actionable work for every category (a)-(i) before a single tick()
  const now = Date.now();
  const makeMsg = (id: string, chatId: string, text: string) => ({
    id,
    chatId,
    chatType: 'group' as const,
    senderId: 'owner',
    text,
    attachments: [],
    createdAt: now + 10,
  });

  // (a) Active coordinator receives a new user input
  const coordChatId = fx.loop.store.actors.task(fx.coordinatorId).chatId ?? '';
  const coordMsg = makeMsg('cand-a-input', coordChatId, 'Coordinator follow-up');
  assert.equal(fx.loop.store.mailbox.receive(fx.coordinatorId, coordMsg, 'user', { kind: 'user', message: coordMsg }), true);

  // (b) Completed worker receives a continuation user input
  const bMsg = makeMsg('cand-b-input', '', 'Continue completed worker');
  assert.equal(fx.loop.store.mailbox.receive(wCompletedResume, bMsg, 'user', { kind: 'user', message: bMsg }), true);

  // (c) Failed worker receives a continuation user input
  const cMsg = makeMsg('cand-c-input', '', 'Resume failed worker');
  assert.equal(fx.loop.store.mailbox.receive(wFailedResume, cMsg, 'user', { kind: 'user', message: cMsg }), true);

  // (d) Paused worker receives a pending input
  const dMsg = makeMsg('cand-d-input', '', 'Hold while paused');
  assert.equal(fx.loop.store.mailbox.receive(wPaused, dMsg, 'user', { kind: 'user', message: dMsg }), true);

  // (e) Completed worker has a pending outbox item
  const outboxId = fx.loop.store.outbox.enqueue(wCompletedOutbox, 'Pending completed outbox', 'cand-e-outbox');
  assert.equal(fx.loop.store.outbox.outputs(wCompletedOutbox).find(o => o.id === outboxId)?.status, 'pending');

  // (g) Worker has a pending approval action
  assert.equal(fx.loop.store.outbox.queueApproval({
    id: 'cand-g-approval-action',
    taskId: wApproval,
    threadId: wApprovalThread,
    turnId: wApprovalTurn,
    requestId: approvalReq.id,
    decision: 'approve',
    chatId: 'dashboard',
    senderId: 'owner',
    epoch: approvalReq.connectionEpoch,
  }), true);

  // (h) Clear transient thread release error so tick() retries release via pendingThreadReleases
  fx.codex.releaseErrors.delete(wReleaseThread);

  // (i) Complete holder on backend (without turn_end event) so tick() observes completion and wakes queued worker
  fx.agyLocal.complete(fx.loop.store.actors.task(wAgyHolder).threadId!, 'Holder finished.');

  // Verify tickCandidateActorIds excludes all 200 settled completed historical workers (and wRelease, which is retried via pendingThreadReleases)
  const candidateIds = new Set(fx.loop.store.actors.tickCandidateActorIds(now));
  for (const id of settledIds) {
    assert.equal(candidateIds.has(id), false, `Settled historical worker ${id} must be excluded from tickCandidateActorIds`);
  }
  assert.equal(candidateIds.has(wRelease), false, 'Settled worker awaiting release retry is driven by pendingThreadReleases');
  for (const expectedId of [
    fx.coordinatorId,
    wCompletedResume,
    wFailedResume,
    wPaused,
    wCompletedOutbox,
    wRecovery,
    wApproval,
    wAgyHolder,
    wAgyQueued,
  ]) {
    assert.equal(candidateIds.has(expectedId), true, `Expected actionable actor ${expectedId} in tickCandidateActorIds`);
  }

  // Run tick() and verify every single actionable category (a)-(i) advances properly
  await fx.loop.tick();
  await fx.loop.lanes.drain();

  // (a) Active coordinator advanced
  assert.equal(fx.loop.store.mailbox.input(fx.coordinatorId, 'cand-a-input')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(fx.coordinatorId).status, 'running');

  // (b) Completed worker resumed via continuation input
  assert.equal(fx.loop.store.mailbox.input(wCompletedResume, 'cand-b-input')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(wCompletedResume).status, 'running');

  // (c) Failed worker resumed via continuation input
  assert.equal(fx.loop.store.mailbox.input(wFailedResume, 'cand-c-input')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(wFailedResume).status, 'running');

  // (d) Paused worker transitioned new pending input to held
  assert.equal(fx.loop.store.actors.task(wPaused).status, 'paused');
  assert.equal(fx.loop.store.mailbox.input(wPaused, 'cand-d-input')?.status, 'held');

  // (e) Completed worker flushed its pending outbox output
  assert.equal(fx.loop.store.outbox.outputs(wCompletedOutbox).find(o => o.id === outboxId)?.status, 'dropped');

  // (f) Due recovery worker executed recovery and cleared nextAttemptAt
  assert.equal(fx.codex.recoveries, recoveriesBefore + 1);
  assert.equal(fx.loop.store.actors.task(wRecovery).recovery.nextAttemptAt, null);

  // (g) Pending approval action was processed and confirmed
  assert.equal(fx.codex.approvals.some(item => item.request.id === approvalReq.id && item.decision === 'approve'), true);
  assert.equal(fx.loop.store.outbox.approvals(wApproval)[0]?.status, 'confirmed');

  // (h) Pending thread release retried and succeeded
  assert.equal(fx.codex.releasedThreads.includes(wReleaseThread), true);

  // (i) Queued worker woke up once holder settled
  await fx.waitUntil(
    () => fx.loop.store.actors.task(wAgyHolder).status === 'idle' && fx.loop.store.actors.task(wAgyQueued).status === 'running',
    'queued worker advances after holder completes during tick',
  );
  assert.equal(fx.loop.store.actors.task(wAgyQueued).reason, null);
});

test('workerSlotStatus matches routes, limits, running, reserved, and queued workers with settled completed workers present', async t => {
  const fx = await createSlotsFixture(t, {
    includeNeo: true,
    maxConcurrentWorkers: { codex: 2, agy: 1 },
    neoMaxConcurrentWorkers: 2,
  });

  // Seed settled completed workers across codex, agy, and agy@neo routes
  const profiles = [fx.codexProfile, fx.agyLocalProfile, fx.agyNeoProfile] as const;
  const baseTime = Date.now() - 100_000;
  for (let i = 0; i < 60; i++) {
    const id = `slot-settled-${i}`;
    const profile = profiles[i % profiles.length]!;
    fx.loop.store.actors.createWorker({
      id,
      projectId: 'slot-proj',
      sourceId: `slot-settled-source-${i}`,
      prompt: `Settled route worker ${i}`,
      dispatchedAt: baseTime + i,
      dispatchRequestId: `slot-settled-req-${i}`,
      dispatchedByActorId: fx.coordinatorId,
      contextDirectory: fx.root,
      skillPath: null,
      execution: profile,
      createdAt: baseTime + i,
    });
    const settled = fx.loop.store.actors.task(id);
    settled.status = 'idle';
    settled.executionStatus = 'completed';
    settled.updatedAt = baseTime + i;
    fx.loop.store.actors.saveTask(settled);
    fx.loop.store.actors.recordCompletion({
      taskId: id,
      callerId: fx.coordinatorId,
      projectId: 'slot-proj',
      requestId: `slot-settled-finish-${i}`,
      outcome: 'delivered',
      summary: `Done ${i}`,
      deliveryReferences: [],
      inboxSequence: 0,
      pendingInputIds: [],
      at: baseTime + i,
    });
  }

  // agy@local: 1 running + 1 queued
  const agyRunning = await fx.dispatch('slot-agy-1', 'AGY running', fx.agyLocalProfile);
  const agyQueued = await fx.dispatch('slot-agy-2', 'AGY queued', fx.agyLocalProfile);
  // agy@neo: 1 running + 1 in-flight createThread (reserved)
  const neoRunning = await fx.dispatch('slot-neo-1', 'Neo running', fx.agyNeoProfile);
  await fx.loop.tick();

  let enteredCreate!: () => void;
  let releaseCreate!: () => void;
  const createEntered = new Promise<void>(resolve => { enteredCreate = resolve; });
  const createGate = new Promise<void>(resolve => { releaseCreate = resolve; });
  const origNeoCreate = fx.agyNeo!.createThread.bind(fx.agyNeo!);
  let gateNext = true;
  fx.agyNeo!.createThread = async input => {
    if (gateNext) {
      gateNext = false;
      enteredCreate();
      await createGate;
    }
    return origNeoCreate(input);
  };

  let neoReservedId!: string;
  try {
    const receipt = await fx.loop.projectCall(fx.coordinatorId, {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'slot-neo-2',
        title: 'Neo reserved',
        prompt: 'Neo reserved',
        execution: fx.agyNeoProfile,
        newTask: { title: 'Neo reserved', source: { kind: 'manual' } },
      },
    }) as { taskId: string };
    neoReservedId = receipt.taskId;
    await createEntered;

    const status = fx.loop.workerSlotStatus();
    assert.deepEqual(status.map(item => item.routeKey), ['agy', 'agy@neo', 'codex']);

    const agySnap = status.find(item => item.routeKey === 'agy')!;
    assert.equal(agySnap.limit, 1);
    assert.deepEqual(agySnap.runningTaskIds, [agyRunning]);
    assert.deepEqual(agySnap.reservedTaskIds, []);
    assert.deepEqual(agySnap.queued.map(q => q.taskId), [agyQueued]);

    const neoSnap = status.find(item => item.routeKey === 'agy@neo')!;
    assert.equal(neoSnap.limit, 2);
    assert.deepEqual(neoSnap.runningTaskIds, [neoRunning]);
    assert.deepEqual(neoSnap.reservedTaskIds, [neoReservedId]);
    assert.deepEqual(neoSnap.queued, []);

    const codexSnap = status.find(item => item.routeKey === 'codex')!;
    assert.equal(codexSnap.limit, 2);
    assert.deepEqual(codexSnap.runningTaskIds, []);
    assert.deepEqual(codexSnap.reservedTaskIds, []);
    assert.deepEqual(codexSnap.queued, []);
  } finally {
    releaseCreate();
  }

  await fx.loop.lanes.drain();
  const afterStatus = fx.loop.workerSlotStatus();
  const neoAfter = afterStatus.find(item => item.routeKey === 'agy@neo')!;
  assert.deepEqual(neoAfter.runningTaskIds, [neoRunning, neoReservedId]);
  assert.deepEqual(neoAfter.reservedTaskIds, []);
});

