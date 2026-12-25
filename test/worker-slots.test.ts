import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { applyReloadableConfig, configSchema, ExecutionConfigWatcher, loadConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { deriveActorOperational } from '../src/dashboard/view-model.js';
import { RetryableCreationError } from '../src/domain.js';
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
  ) => {
    const receipt = await loop.projectAction(coordinatorId, {
      action: 'dispatch',
      requestId,
      role: 'worker',
      prompt,
      execution: profile,
    }) as { taskId: string };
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

  // Changing maxConcurrentWorkers alone does NOT flag remote topology reload; changing sshTarget flags remoteExecutionChanged
  const nextSameHost = configSchema.parse({
    ...loaded,
    execution: {
      ...loaded.execution,
      nodes: {
        neo: { ...loaded.execution.nodes!.neo!, maxConcurrentWorkers: 6 },
      },
    },
  });
  const limitOnlyChanges = applyReloadableConfig(loaded, nextSameHost);
  assert.equal(limitOnlyChanges.remoteExecutionChanged, undefined);
  assert.equal(loaded.execution.nodes?.neo?.maxConcurrentWorkers, 6);

  const nextChangedHost = configSchema.parse({
    ...loaded,
    execution: {
      ...loaded.execution,
      nodes: {
        neo: { ...loaded.execution.nodes!.neo!, sshTarget: 'dev@other.local' },
      },
    },
  });
  const topologyChanges = applyReloadableConfig(loaded, nextChangedHost);
  assert.equal(topologyChanges.remoteExecutionChanged, true);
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
    formalCompletion: 'open',
    reason: queuedLocal.reason,
    requests: [],
    recovery: queuedLocal.recovery,
    chatId: null,
  });
  assert.equal(opView.status, 'idle');
  assert.equal(opView.subLabel, '排队等待槽位');

  // Coordinator on codex@local is NEVER blocked even though codex@local worker slot is 1/1 full!
  const coordStartsBefore = fx.codex.starts.length;
  await fx.loop.commandPort().sendActorMessage!({
    taskId: fx.coordinatorId,
    text: 'Coordinator urgent check while workers are full',
    channel: 'local_web',
    actorIdentity: 'owner',
    idempotencyKey: 'coord-never-limited',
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
  await fx.loop.commandPort().sendActorMessage!({
    taskId: w3,
    text: 'User direct follow-up on W3',
    channel: 'local_web',
    actorIdentity: 'owner',
    idempotencyKey: 'user-preempt-w3',
  });
  await fx.waitUntil(() => fx.loop.store.actors.task(w3).status === 'running', 'W3 +1 slot preemption');
  assert.equal(fx.loop.store.actors.task(w1).status, 'running');
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending');

  // A second concurrent user follow-up to W4 reaches limit+1 (2/1) -> queued with user_followup priority (bounded, not unbounded)
  await fx.loop.commandPort().sendActorMessage!({
    taskId: w4,
    text: 'User direct follow-up on W4',
    channel: 'local_web',
    actorIdentity: 'owner',
    idempotencyKey: 'user-queue-w4',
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
  const wNormal = await fx.dispatch('w-prio-normal', 'Normal work', fx.agyLocalProfile);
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
    recovery: { maxAttempts: 2, retryDelayMs: 250, maxRetryDelayMs: 1000 },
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
  await delay(300);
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

  await fx.loop.projectAction(fx.coordinatorId, {
    action: 'complete_task',
    requestId: 'complete-queued-w3',
    taskId: w3,
    outcome: 'terminated',
    summary: 'Cancelled while queued.',
    deliveryReferences: [],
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

test('delivery_batch worker outranks earlier normal queued workers on slot release while staying below user_followup', async t => {
  const fx = await createSlotsFixture(t, { maxConcurrentWorkers: { agy: 1 } });

  const wHolder = await fx.dispatch('w-batch-prio-holder', 'Initial running task', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wHolder).status, 'running');

  // Dispatch a normal worker FIRST, then a delivery_batch worker SECOND while slot is full
  const wNormal = await fx.dispatch('w-batch-prio-normal', 'Normal bug fix investigation', fx.agyLocalProfile);
  await delay(15);
  const wBatchReceipt = await fx.loop.projectAction(fx.coordinatorId, {
    action: 'dispatch',
    requestId: 'w-batch-prio-batch',
    role: 'worker',
    title: '【内部插件仓批量真机验收与批量 PR 发车】crysound/OpenTest-Plugins-Internal（#1878 + #1872）',
    prompt: '执行批量真机验收与批量 PR 发车',
    execution: fx.agyLocalProfile,
  }) as { taskId: string };
  const wBatch = wBatchReceipt.taskId;
  await fx.loop.tick();

  assert.equal(fx.loop.store.actors.task(wNormal).status, 'pending');
  assert.equal(fx.loop.store.actors.task(wBatch).status, 'pending');
  assert.match(fx.loop.store.actors.task(wBatch).reason ?? '', /合批发车优先排队中/);

  // Inspect slot snapshot queue ordering: delivery_batch must precede earlier normal worker
  const snapBefore = fx.loop.workerSlotStatus().find(s => s.routeKey === 'agy')!;
  assert.deepEqual(snapBefore.queued.map(q => q.taskId), [wBatch, wNormal]);
  assert.equal(snapBefore.queued[0]?.priority, 'delivery_batch');
  assert.equal(snapBefore.queued[1]?.priority, 'normal');

  // Complete holder -> wBatch MUST take the freed slot ahead of earlier wNormal!
  const holderThread = fx.loop.store.actors.task(wHolder).threadId!;
  fx.emitTurnEnd(fx.agyLocal, holderThread, 'Holder done.');
  await fx.waitUntil(() => fx.loop.store.actors.task(wBatch).status === 'running', 'delivery_batch worker wakes first');
  assert.equal(fx.loop.store.actors.task(wNormal).status, 'pending');

  // Complete wBatch -> wNormal finally runs
  const batchThread = fx.loop.store.actors.task(wBatch).threadId!;
  fx.emitTurnEnd(fx.agyLocal, batchThread, 'Batch done.');
  await fx.waitUntil(() => fx.loop.store.actors.task(wNormal).status === 'running', 'normal worker runs after batch finishes');
});

test('tick and slot context resolve dispatched delivery_batch priority without scanning listBusinessTasks', async t => {
  const fx = await createSlotsFixture(t, { maxConcurrentWorkers: { agy: 1 } });

  const wHolder = await fx.dispatch('w-perf-holder', 'Initial running task', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wHolder).status, 'running');

  const biz = fx.loop.store.projects.createBusinessTask('slot-proj', fx.coordinatorId, {
    kind: 'manual',
    messageId: 'msg-perf-dispatched',
    chatId: 'chat-perf-dispatched',
    senderId: 'owner',
    text: '普通缺陷工单',
    createdAt: Date.now(),
  });
  const wNormal = await fx.dispatch('w-perf-normal', 'Normal queued task', fx.agyLocalProfile);
  await delay(15);
  const wDispatched = await fx.dispatch('w-perf-dispatched', 'Linked dispatched worker without batch keywords', fx.agyLocalProfile);
  fx.loop.store.projects.assignBusinessTask('slot-proj', biz.id, wDispatched, fx.coordinatorId);
  fx.loop.store.projects.markBusinessTasksDeliveryDispatched('slot-proj', [biz.id]);

  let reconcilerListBusinessTasksCalls = 0;
  const origListBusinessTasks = fx.loop.store.projects.listBusinessTasks.bind(fx.loop.store.projects);
  fx.loop.store.projects.listBusinessTasks = projectId => {
    const callerFrame = (new Error().stack ?? '').split('\n')[2] ?? '';
    if (callerFrame.includes('reconciler')) {
      reconcilerListBusinessTasksCalls += 1;
    }
    return origListBusinessTasks(projectId);
  };

  await fx.loop.tick();
  assert.equal(reconcilerListBusinessTasksCalls, 0, 'tick/buildSlotContext must not call listBusinessTasks()');

  const snap = fx.loop.workerSlotStatus().find(s => s.routeKey === 'agy')!;
  assert.deepEqual(snap.queued.map(q => q.taskId), [wDispatched, wNormal]);
  assert.equal(snap.queued[0]?.priority, 'delivery_batch');

  const holderThread = fx.loop.store.actors.task(wHolder).threadId!;
  fx.emitTurnEnd(fx.agyLocal, holderThread, 'Holder finished.');
  await fx.waitUntil(() => fx.loop.store.actors.task(wDispatched).status === 'running', 'dispatched worker wakes first');
  assert.equal(reconcilerListBusinessTasksCalls, 0, 'scheduleQueuedWorkers must not call listBusinessTasks()');
});



