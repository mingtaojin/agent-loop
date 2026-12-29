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
  formatWorkerSlotQueuedReason,
  isWorkerSlotQueuedReason,
  normalizeExecutionNode,
  resolvePhysicalNodeSlotLimit,
  workerCapabilityFromProfile,
  type ExecutionCapabilities,
} from '../src/execution.js';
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
    nodePool?: string[];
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

  const workerProfiles = [codexProfile, agyLocalProfile];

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
    projects: [{
      id: 'slot-proj',
      name: 'Slots Project',
      directory: root,
      repositories: [],
      ...(options.nodePool
        ? { nodePool: options.nodePool }
        : options.includeNeo
          ? { nodePool: ['local', 'neo'] }
          : {}),
    }],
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
    dispatchOptions: { deferWakeup?: boolean; candidateNodes?: string[]; priority?: 'high' | 'normal' | 'low' } = {},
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
        ...(dispatchOptions.priority ? { priority: dispatchOptions.priority } : {}),
        ...(dispatchOptions.candidateNodes ? { candidateNodes: dispatchOptions.candidateNodes } : {}),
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

test('maxConcurrentWorkers accepts only physical nodes, rejects legacy per-backend route keys, and hot-reloads node limits', async t => {
  const legacy = configSchema.parse({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
  });
  assert.equal(resolvePhysicalNodeSlotLimit(legacy.execution, 'local'), null);

  // Precedence: remote node inline > map[node] > scalar > null
  const layered = configSchema.parse({
    execution: {
      coordinator: testExecution.coordinator,
      worker: [
        testExecution.worker,
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      maxConcurrentWorkers: { local: 4, neo: 9 },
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
  assert.equal(resolvePhysicalNodeSlotLimit(layered.execution, 'local'), 4);
  assert.equal(resolvePhysicalNodeSlotLimit(layered.execution, 'neo'), 3);

  // Reject legacy per-backend route keys and undeclared nodes cleanly at boundary
  for (const invalidMap of [
    { codex: 1 },
    { agy: 2 },
    { 'codex@local': 2 },
    { 'agy@neo': 2 },
    { ghost: 2 },
  ]) {
    const parsed = configSchema.safeParse({
      execution: {
        coordinator: testExecution.coordinator,
        worker: [testExecution.worker, { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' }],
        maxConcurrentWorkers: invalidMap,
        nodes: { neo: { transport: 'ssh', sshTarget: 'dev@neo.local' } },
        backends: { agy: { mcpPublicHost: '192.168.1.10' } },
      },
      feishu: { userOpenId: 'owner' },
    });
    assert.equal(parsed.success, false, `Expected rejection for ${JSON.stringify(invalidMap)}`);
    assert.match(parsed.error.issues[0]!.message, /physical node/i);
  }
  assert.equal(configSchema.safeParse({
    execution: { ...testExecution, maxConcurrentWorkers: 0 },
    feishu: { userOpenId: 'owner' },
  }).success, false);

  // Queued reason helpers match both new physical-node prefix and legacy node prefix
  assert.equal(isWorkerSlotQueuedReason('排队等待物理机槽位（neo：4/4，高优先级排队中）'), true);
  assert.equal(isWorkerSlotQueuedReason('排队等待节点槽位（agy@neo：2/2）'), true);
  assert.equal(isWorkerSlotQueuedReason('普通原因'), false);
  assert.equal(
    formatWorkerSlotQueuedReason({
      node: 'neo',
      candidateNodes: ['neo'],
      priority: 'high',
      nodeStatuses: [{ node: 'neo', activeCount: 4, limit: 4 }],
    }),
    '排队等待物理机槽位（neo：4/4，高优先级排队中）',
  );
  assert.equal(
    formatWorkerSlotQueuedReason({
      node: null,
      candidateNodes: ['neo', 'local'],
      priority: 'normal',
      nodeStatuses: [
        { node: 'neo', activeCount: 4, limit: 4 },
        { node: 'local', activeCount: 3, limit: 3 },
      ],
    }),
    '排队等待物理机槽位（候选：neo 4/4、local 3/3）',
  );
  assert.equal(
    formatWorkerSlotQueuedReason({
      node: null,
      candidateNodes: ['neo', 'local'],
      priority: 'low',
      nodeStatuses: [
        { node: 'neo', activeCount: 2, limit: 2 },
        { node: 'local', activeCount: 1, limit: 1 },
      ],
    }),
    '排队等待物理机槽位（候选：neo 2/2、local 1/1，低优先级排队中）',
  );

  // Hot-reload node maxConcurrentWorkers succeeds; changing sshTarget still throws
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-slot-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const writeCfg = (neoLimit: number, sshTarget = 'dev@neo.local', localLimit?: number) => writeFile(configPath, JSON.stringify({
    execution: {
      coordinator: testExecution.coordinator,
      worker: [
        testExecution.worker,
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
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
  assert.equal(resolvePhysicalNodeSlotLimit(loaded.execution, 'local'), 3);
  assert.equal(errors.length, 0);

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

test('enforces physical-node worker caps shared across backends, never limits coordinator, and exposes observable queued status', async t => {
  const fx = await createSlotsFixture(t, {
    includeNeo: true,
    nodePool: ['local', 'neo'],
    maxConcurrentWorkers: { local: 2 },
    neoMaxConcurrentWorkers: 1,
  });

  // local cap=2 is shared across codex AND agy!
  const localCodex1 = await fx.dispatch('w-lc-1', 'Codex local 1', fx.codexProfile, { candidateNodes: ['local'] });
  const localAgy1 = await fx.dispatch('w-la-1', 'AGY local 1', fx.agyLocalProfile, { candidateNodes: ['local'] });
  const localQueued = await fx.dispatch('w-la-2', 'AGY local 2 queued', fx.agyLocalProfile, { candidateNodes: ['local'] });
  const neoAgy1 = await fx.dispatch('w-an-1', 'AGY neo 1', fx.agyLocalProfile, { candidateNodes: ['neo'] });
  const neoQueued = await fx.dispatch('w-an-2', 'AGY neo 2 queued', fx.agyLocalProfile, { candidateNodes: ['neo'] });

  await fx.loop.tick();

  assert.equal(fx.loop.store.actors.task(localCodex1).status, 'running');
  assert.equal(fx.loop.store.actors.task(localAgy1).status, 'running');
  assert.equal(fx.loop.store.actors.task(neoAgy1).status, 'running');

  const queuedLocal = fx.loop.store.actors.task(localQueued);
  const queuedNeo = fx.loop.store.actors.task(neoQueued);
  assert.equal(queuedLocal.status, 'pending');
  assert.equal(queuedLocal.executionStatus, 'unbound');
  assert.equal(queuedLocal.recovery.attempts, 0);
  assert.ok(isWorkerSlotQueuedReason(queuedLocal.reason), `Expected queued reason, got: ${queuedLocal.reason}`);
  assert.equal(queuedNeo.status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(queuedNeo.reason));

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

  // Coordinator on local is NEVER blocked even though local worker cap (2/2) is full
  const coordStartsBefore = fx.codex.starts.length;
  await fx.loop.workbench.sendCoordinatorMessage({
    projectId: 'slot-proj',
    text: 'Coordinator urgent check while local workers are full',
    idempotencyKey: 'coord-never-limited',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();
  assert.equal(fx.codex.starts.length, coordStartsBefore + 1);
  assert.equal(fx.loop.store.actors.task(fx.coordinatorId).status, 'running');

  const statusSnapshot = fx.loop.workerSlotStatus();
  const localSnap = statusSnapshot.nodes.find(item => item.node === 'local');
  const neoSnap = statusSnapshot.nodes.find(item => item.node === 'neo');
  assert.equal(localSnap?.limit, 2);
  assert.deepEqual(localSnap?.runningTaskIds, [localCodex1, localAgy1]);
  assert.deepEqual(localSnap?.runningByProject, { 'slot-proj': 2 });
  assert.equal(neoSnap?.limit, 1);
  assert.deepEqual(neoSnap?.runningTaskIds, [neoAgy1]);
  assert.deepEqual(
    statusSnapshot.sharedQueue.map(entry => entry.taskId).sort(),
    [localQueued, neoQueued].sort(),
  );
});

test('user follow-up worker preempts via +1 reserved slot and outranks normal queued workers on immediate turn_end wake', async t => {
  const fx = await createSlotsFixture(t, { maxConcurrentWorkers: { local: 1 } });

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

  const w1 = await fx.dispatch('w-1', 'Normal worker 1', fx.agyLocalProfile);
  const w2 = await fx.dispatch('w-2', 'Normal worker 2', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w1).status, 'running');
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(w2).reason));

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

  const w1Thread = fx.loop.store.actors.task(w1).threadId!;
  fx.emitTurnEnd(fx.agyLocal, w1Thread, 'W1 finished.');
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w1).status === 'idle' && fx.loop.store.actors.task(w4).status === 'running',
    'immediate turn_end wake of W4 before W2 without tick',
  );
  assert.equal(fx.loop.store.actors.task(w2).status, 'pending', 'W2 must still wait while W3 and W4 occupy 2 slots');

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
    maxConcurrentWorkers: { local: 1 },
    now: () => clock,
    watchdog: {
      enabled: true,
      inactivityWarnMs: 60_000,
      stuckToolWarnMs: 60_000,
      hardTimeoutMs: 120_000,
      hardAction: 'interrupt_and_report',
    },
  });

  const wUser = await fx.dispatch('w-prio-user', 'Initial W_user', fx.agyLocalProfile);
  await fx.loop.tick();
  const wUserThread = fx.loop.store.actors.task(wUser).threadId!;
  fx.emitTurnEnd(fx.agyLocal, wUserThread, 'W_user idle');
  await fx.waitUntil(() => fx.loop.store.actors.task(wUser).status === 'idle', 'W_user settles to idle');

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

  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wUser).status, 'running');
  assert.equal(fx.loop.store.actors.task(wNormal).status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(wNormal).reason));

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

  clock += 130_000;
  await fx.loop.watchdog.check(clock);
  await fx.loop.watchdog.drain();
  assert.equal(fx.loop.watchdog.get(wNormal), null, 'Queued worker must never trigger watchdog stall');
  assert.equal(fx.loop.watchdog.get(wUser)?.level, 'interrupted');
  await fx.waitUntil(() => fx.loop.store.actors.task(wNormal).status === 'running', 'W_normal wakes after watchdog interrupts W_user');

  const wExtra = await fx.dispatch('w-extra', 'Extra worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wExtra).status, 'pending');

  await fx.loop.control(wNormal, 'pause');
  await fx.waitUntil(() => fx.loop.store.actors.task(wExtra).status === 'running', 'W_extra wakes after pause');

  const wReload = await fx.dispatch('w-reload', 'Reload worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wReload).status, 'pending');

  fx.config.execution.maxConcurrentWorkers = { local: 2 };
  await fx.loop.onConfigReload();
  await fx.waitUntil(() => fx.loop.store.actors.task(wReload).status === 'running', 'W_reload wakes on limit increase reload');
});

test('slot queueing does not interfere with exponential backoff retries or consume retry attempts while queued', async t => {
  const fx = await createSlotsFixture(t, {
    maxConcurrentWorkers: { local: 1 },
    recovery: { maxAttempts: 2, retryDelayMs: 30, maxRetryDelayMs: 200 },
  });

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
  assert.deepEqual(afterFault.workerExecution?.placement, { kind: 'unbound', candidateNodes: null });

  const wHolder = await fx.dispatch('w-holder', 'Holder worker', fx.agyLocalProfile);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wHolder).status, 'running');

  await delay(50);
  await fx.loop.tick();
  const queuedRetry = fx.loop.store.actors.task(wRetry);
  assert.equal(queuedRetry.status, 'pending');
  assert.equal(queuedRetry.recovery.attempts, 0, 'Queued wait must not burn retry attempts');
  assert.ok(isWorkerSlotQueuedReason(queuedRetry.reason));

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

test('pause failure during interrupt still releases physical slot, and completing a queued worker clears stale queued reason', async t => {
  const fx = await createSlotsFixture(t, { maxConcurrentWorkers: { local: 1 } });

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
    includeNeo: true,
    nodePool: ['local', 'neo'],
    neoMaxConcurrentWorkers: 1,
    recovery: { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 50 },
  });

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
      capability: workerCapabilityFromProfile(fx.codexProfile),
      placement: { kind: 'bound', node: 'local' },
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

  const wCompletedResume = await fx.dispatch('cand-b', 'Completed continuation worker', fx.codexProfile);
  await fx.loop.tick();
  fx.codex.complete(fx.loop.store.actors.task(wCompletedResume).threadId!, 'B done');
  await fx.loop.tick();
  await finishWorker(wCompletedResume, 'finish-cand-b');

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

  const wPaused = await fx.dispatch('cand-d', 'Paused worker', fx.codexProfile);
  await fx.loop.tick();
  await fx.loop.control(wPaused, 'pause');

  const wCompletedOutbox = await fx.dispatch('cand-e', 'Completed outbox worker', fx.codexProfile);
  await fx.loop.tick();
  fx.codex.complete(fx.loop.store.actors.task(wCompletedOutbox).threadId!, 'E done');
  await fx.loop.tick();
  await finishWorker(wCompletedOutbox, 'finish-cand-e');

  const wRecovery = await fx.dispatch('cand-f', 'Recovery due worker', fx.codexProfile);
  await fx.loop.tick();
  const wRecoveryThread = fx.loop.store.actors.task(wRecovery).threadId!;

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

  const wRelease = await fx.dispatch('cand-h', 'Pending release worker', fx.codexProfile);
  await fx.loop.tick();
  const wReleaseThread = fx.loop.store.actors.task(wRelease).threadId!;
  fx.codex.complete(wReleaseThread, 'H done');
  await fx.loop.tick();
  fx.codex.releaseErrors.set(wReleaseThread, new Error('Transient thread release error'));
  await finishWorker(wRelease, 'finish-cand-h');
  assert.equal(fx.codex.releasedThreads.includes(wReleaseThread), false);

  const wNeoHolder = await fx.dispatch('cand-i-holder', 'Neo holder worker', fx.agyLocalProfile, { candidateNodes: ['neo'] });
  const wNeoQueued = await fx.dispatch('cand-i-queued', 'Neo queued worker', fx.agyLocalProfile, { candidateNodes: ['neo'] });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wNeoHolder).status, 'running');
  assert.equal(fx.loop.store.actors.task(wNeoQueued).status, 'pending');
  assert.ok(isWorkerSlotQueuedReason(fx.loop.store.actors.task(wNeoQueued).reason));

  fx.codex.inspectErrors.set(wRecoveryThread, new Error('Transient transport drop'));
  await fx.loop.tick();
  fx.codex.inspectErrors.delete(wRecoveryThread);
  await delay(10);
  const recoveryTaskBefore = fx.loop.store.actors.task(wRecovery);
  assert.ok(recoveryTaskBefore.recovery.nextAttemptAt !== null && recoveryTaskBefore.recovery.nextAttemptAt <= Date.now());
  const recoveriesBefore = fx.codex.recoveries;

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

  const coordChatId = fx.loop.store.actors.task(fx.coordinatorId).chatId ?? '';
  const coordMsg = makeMsg('cand-a-input', coordChatId, 'Coordinator follow-up');
  assert.equal(fx.loop.store.mailbox.receive(fx.coordinatorId, coordMsg, 'user', { kind: 'user', message: coordMsg }), true);

  const bMsg = makeMsg('cand-b-input', '', 'Continue completed worker');
  assert.equal(fx.loop.store.mailbox.receive(wCompletedResume, bMsg, 'user', { kind: 'user', message: bMsg }), true);

  const cMsg = makeMsg('cand-c-input', '', 'Resume failed worker');
  assert.equal(fx.loop.store.mailbox.receive(wFailedResume, cMsg, 'user', { kind: 'user', message: cMsg }), true);

  const dMsg = makeMsg('cand-d-input', '', 'Hold while paused');
  assert.equal(fx.loop.store.mailbox.receive(wPaused, dMsg, 'user', { kind: 'user', message: dMsg }), true);

  const outboxId = fx.loop.store.outbox.enqueue(wCompletedOutbox, 'Pending completed outbox', 'cand-e-outbox');
  assert.equal(fx.loop.store.outbox.outputs(wCompletedOutbox).find(o => o.id === outboxId)?.status, 'pending');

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

  fx.codex.releaseErrors.delete(wReleaseThread);
  fx.agyNeo!.complete(fx.loop.store.actors.task(wNeoHolder).threadId!, 'Holder finished.');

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
    wNeoHolder,
    wNeoQueued,
  ]) {
    assert.equal(candidateIds.has(expectedId), true, `Expected actionable actor ${expectedId} in tickCandidateActorIds`);
  }

  await fx.loop.tick();
  await fx.loop.lanes.drain();

  assert.equal(fx.loop.store.mailbox.input(fx.coordinatorId, 'cand-a-input')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(fx.coordinatorId).status, 'running');
  assert.equal(fx.loop.store.mailbox.input(wCompletedResume, 'cand-b-input')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(wCompletedResume).status, 'running');
  assert.equal(fx.loop.store.mailbox.input(wFailedResume, 'cand-c-input')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(wFailedResume).status, 'running');
  assert.equal(fx.loop.store.actors.task(wPaused).status, 'paused');
  assert.equal(fx.loop.store.mailbox.input(wPaused, 'cand-d-input')?.status, 'held');
  assert.equal(fx.loop.store.outbox.outputs(wCompletedOutbox).find(o => o.id === outboxId)?.status, 'dropped');
  assert.equal(fx.codex.recoveries, recoveriesBefore + 1);
  assert.equal(fx.loop.store.actors.task(wRecovery).recovery.nextAttemptAt, null);
  assert.equal(fx.codex.approvals.some(item => item.request.id === approvalReq.id && item.decision === 'approve'), true);
  assert.equal(fx.loop.store.outbox.approvals(wApproval)[0]?.status, 'confirmed');
  assert.equal(fx.codex.releasedThreads.includes(wReleaseThread), true);

  await fx.waitUntil(
    () => fx.loop.store.actors.task(wNeoHolder).status === 'idle' && fx.loop.store.actors.task(wNeoQueued).status === 'running',
    'queued worker advances after holder completes during tick',
  );
  assert.equal(fx.loop.store.actors.task(wNeoQueued).reason, null);
});

test('workerSlotStatus matches physical nodes, limits, running, reserved, suspended, and sharedQueue with settled workers present', async t => {
  const fx = await createSlotsFixture(t, {
    includeNeo: true,
    nodePool: ['local', 'neo'],
    maxConcurrentWorkers: { local: 1 },
    neoMaxConcurrentWorkers: 2,
  });

  const profiles = [fx.codexProfile, fx.agyLocalProfile, fx.agyNeoProfile] as const;
  const baseTime = Date.now() - 100_000;
  for (let i = 0; i < 60; i++) {
    const id = `slot-settled-${i}`;
    const profile = profiles[i % profiles.length]!;
    fx.loop.store.actors.createWorker({
      id,
      projectId: 'slot-proj',
      sourceId: `slot-settled-source-${i}`,
      prompt: `Settled worker ${i}`,
      dispatchedAt: baseTime + i,
      dispatchRequestId: `slot-settled-req-${i}`,
      dispatchedByActorId: fx.coordinatorId,
      contextDirectory: fx.root,
      skillPath: null,
      capability: workerCapabilityFromProfile(profile),
      placement: { kind: 'bound', node: normalizeExecutionNode('node' in profile ? profile.node : undefined) },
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

  const localRunning = await fx.dispatch('slot-local-1', 'Local running', fx.agyLocalProfile, { candidateNodes: ['local'] });
  const localQueued = await fx.dispatch('slot-local-2', 'Local queued', fx.agyLocalProfile, { candidateNodes: ['local'] });
  const neoRunning = await fx.dispatch('slot-neo-1', 'Neo running', fx.agyLocalProfile, { candidateNodes: ['neo'] });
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
        execution: fx.agyLocalProfile,
        candidateNodes: ['neo'],
        newTask: { title: 'Neo reserved', source: { kind: 'manual' } },
      },
    }) as { taskId: string };
    neoReservedId = receipt.taskId;
    await createEntered;

    const status = fx.loop.workerSlotStatus();
    assert.deepEqual(status.nodes.map(item => item.node), ['local', 'neo']);

    const localSnap = status.nodes.find(item => item.node === 'local')!;
    assert.equal(localSnap.limit, 1);
    assert.deepEqual(localSnap.runningTaskIds, [localRunning]);
    assert.deepEqual(localSnap.runningByProject, { 'slot-proj': 1 });
    assert.deepEqual(localSnap.reservedTaskIds, []);
    assert.deepEqual(localSnap.suspendedTaskIds, []);

    const neoSnap = status.nodes.find(item => item.node === 'neo')!;
    assert.equal(neoSnap.limit, 2);
    assert.deepEqual(neoSnap.runningTaskIds, [neoRunning]);
    assert.deepEqual(neoSnap.reservedTaskIds, [neoReservedId]);
    assert.deepEqual(neoSnap.queued, []);

    assert.deepEqual(status.sharedQueue.map(entry => entry.taskId), [localQueued]);
  } finally {
    releaseCreate();
  }

  await fx.loop.lanes.drain();
  const afterStatus = fx.loop.workerSlotStatus();
  const neoAfter = afterStatus.nodes.find(item => item.node === 'neo')!;
  assert.deepEqual(neoAfter.runningTaskIds, [neoRunning, neoReservedId]);
  assert.deepEqual(neoAfter.reservedTaskIds, []);
});
