import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { applyReloadableConfig, configSchema } from '../src/config.js';
import { ProjectCommandConflictError } from '../src/control/project-commands.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  RetryableCreationError,
  UncertainOperationError,
  type PendingRequest,
} from '../src/domain.js';
import {
  boundWorkerNode,
  isWorkerSlotQueuedReason,
  type ExecutionCapabilities,
} from '../src/execution.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { coordinatorToolCallSchema } from '../src/tools.js';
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

async function createMultiProjectPoolFixture(
  t: TestContext,
  options: {
    localCap?: number;
    neoCap?: number;
    opentestPool?: string[];
    agentLoopPool?: string[];
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-node-pool-')));
  const dataDir = join(root, 'data');
  const openTestDir = join(root, 'opentest');
  const agentLoopDir = join(root, 'agent-loop');
  await mkdir(openTestDir, { recursive: true });
  await mkdir(agentLoopDir, { recursive: true });

  const codexCap = { backend: 'codex' as const, model: testExecution.worker.model, reasoningEffort: testExecution.worker.reasoningEffort };
  const agyCap = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const agyLegacyNeoProfile = { backend: 'agy' as const, node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' as const };

  const config = configSchema.parse({
    dataDir,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 5, maxRetryDelayMs: 100 },
    execution: {
      coordinator: testExecution.coordinator,
      // Include legacy duplicate node profile to verify allowlist deduplication
      worker: [codexCap, agyCap, agyLegacyNeoProfile],
      ...(options.localCap !== undefined ? { maxConcurrentWorkers: { local: options.localCap } } : {}),
      nodes: {
        neo: {
          transport: 'ssh',
          sshTarget: 'dev@neo.local',
          remoteHome: '/home/dev',
          projectDirectories: { opentest: '/home/dev/opentest' },
          ...(options.neoCap !== undefined ? { maxConcurrentWorkers: options.neoCap } : {}),
        },
      },
      backends: {
        agy: { mcpPublicHost: '192.168.1.10' },
      },
    },
    projects: [
      {
        id: 'opentest',
        name: 'OpenTest',
        directory: openTestDir,
        repositories: [],
        nodePool: options.opentestPool ?? ['neo', 'local'],
      },
      {
        id: 'agent-loop',
        name: 'Agent Loop',
        directory: agentLoopDir,
        repositories: [],
        nodePool: options.agentLoopPool ?? ['local'],
      },
    ],
  });

  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agyLocal = new NamedAgyFake('agy-local');
  const agyNeo = new NamedAgyFake('agy-neo');
  const remoteFiles = {
    ensureDirectory: async () => {},
    stageFile: async () => {},
  };

  const buildRuntime = () => new ControlPlaneRuntime(
    config,
    {
      github,
      feishu,
      codex,
      agy: agyLocal,
      routes: { 'agy@neo': agyNeo },
      remoteFiles,
    },
    new ControlPlaneStore(dataDir),
  );

  let loop = buildRuntime();
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const openTestCoord = loop.store.projects.routing('opentest')!.coordinatorTaskId;
  const agentLoopCoord = loop.store.projects.routing('agent-loop')!.coordinatorTaskId;
  for (const coordId of [openTestCoord, agentLoopCoord]) {
    const tCoord = loop.store.actors.task(coordId);
    assert.ok(tCoord.threadId);
    codex.complete(tCoord.threadId, 'Coordinator ready.');
  }
  await loop.tick();

  const dispatch = async (
    coordinatorId: string,
    requestId: string,
    prompt: string,
    opts: {
      execution?: { backend: string; node?: string; model: string; reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh' };
      candidateNodes?: string[];
      priority?: 'high' | 'normal' | 'low';
      deferWakeup?: boolean;
    } = {},
  ) => {
    const title = prompt.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Worker task';
    const call = {
      tool: 'manage_worker' as const,
      arguments: {
        action: 'dispatch' as const,
        requestId,
        title,
        prompt,
        execution: opts.execution ?? agyCap,
        ...(opts.candidateNodes !== undefined ? { candidateNodes: opts.candidateNodes } : {}),
        ...(opts.priority !== undefined ? { priority: opts.priority } : {}),
        newTask: { title, source: { kind: 'manual' as const } },
      },
    };
    const receipt = (opts.deferWakeup
      ? await loop.projects.call(coordinatorId, call)
      : await loop.projectCall(coordinatorId, call)) as {
      taskId: string;
      businessTaskId: string;
      placement: { kind: 'unbound'; candidateNodes: string[] };
      priority: 'high' | 'normal' | 'low';
    };
    if (!opts.deferWakeup) await loop.lanes.drain();
    return receipt;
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
    for (let i = 0; i < 120; i++) {
      if (predicate()) return;
      await loop.lanes.drain();
      if (predicate()) return;
      await delay(5);
    }
    assert.fail(`Timed out waiting for: ${label}`);
  };

  const restart = async () => {
    await loop.close();
    loop = buildRuntime();
    await loop.recover();
  };

  return {
    root,
    dataDir,
    openTestDir,
    agentLoopDir,
    config,
    codexCap,
    agyCap,
    github,
    feishu,
    codex,
    agyLocal,
    agyNeo,
    openTestCoord,
    agentLoopCoord,
    get loop() { return loop; },
    dispatch,
    emitTurnEnd,
    waitUntil,
    restart,
  };
}

test('physical-node cap is shared across projects and backends on local', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 2, neoCap: 1 });

  // Project 1 (agent-loop) runs 1 codex worker on local; Project 2 (opentest) runs 1 agy worker narrowed to local
  const alCodex = await fx.dispatch(fx.agentLoopCoord, 'al-codex-1', 'Agent Loop codex', { execution: fx.codexCap });
  const otAgyLocal = await fx.dispatch(fx.openTestCoord, 'ot-agy-local-1', 'OpenTest agy on local', {
    execution: fx.agyCap,
    candidateNodes: ['local'],
  });
  // Third worker on local (from agent-loop using agy) MUST queue even though agy on local only has 1 running
  const alAgyQueued = await fx.dispatch(fx.agentLoopCoord, 'al-agy-2', 'Agent Loop agy queued', { execution: fx.agyCap });

  await fx.loop.tick();

  assert.equal(fx.loop.store.actors.task(alCodex.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(otAgyLocal.taskId).status, 'running');
  const queued = fx.loop.store.actors.task(alAgyQueued.taskId);
  assert.equal(queued.status, 'pending');
  assert.deepEqual(queued.workerExecution?.placement, { kind: 'unbound', candidateNodes: null });
  assert.ok(isWorkerSlotQueuedReason(queued.reason));

  const snap = fx.loop.workerSlotStatus();
  const localSnap = snap.nodes.find(n => n.node === 'local')!;
  assert.equal(localSnap.limit, 2);
  assert.equal(localSnap.runningTaskIds.length, 2);
  assert.deepEqual(localSnap.runningByProject, { 'agent-loop': 1, opentest: 1 });
  assert.deepEqual(snap.sharedQueue.map(q => q.taskId), [alAgyQueued.taskId]);

  // Complete codex worker -> queued agy worker immediately takes the freed local slot
  fx.emitTurnEnd(fx.codex, fx.loop.store.actors.task(alCodex.taskId).threadId!, 'Codex done');
  await fx.waitUntil(
    () => fx.loop.store.actors.task(alAgyQueued.taskId).status === 'running',
    'queued agy worker starts on local after codex finishes',
  );
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(alAgyQueued.taskId).workerExecution!), 'local');
});

test('project default nodePool late binding eliminates head-of-line blocking and preserves permanent node affinity', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 2, opentestPool: ['neo', 'local'] });

  // Dispatch 4 node-free workers to opentest (pool order: neo -> local)
  const w1 = await fx.dispatch(fx.openTestCoord, 'pool-1', 'Pool worker 1');
  const w2 = await fx.dispatch(fx.openTestCoord, 'pool-2', 'Pool worker 2');
  const w3 = await fx.dispatch(fx.openTestCoord, 'pool-3', 'Pool worker 3');
  const w4 = await fx.dispatch(fx.openTestCoord, 'pool-4', 'Pool worker 4');
  await fx.loop.tick();

  assert.deepEqual(w4.placement, { kind: 'unbound', candidateNodes: ['neo', 'local'] });
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(w1.taskId).workerExecution!), 'neo');
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(w2.taskId).workerExecution!), 'neo');
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(w3.taskId).workerExecution!), 'local');

  const w4Before = fx.loop.store.actors.task(w4.taskId);
  assert.equal(w4Before.status, 'pending');
  assert.deepEqual(w4Before.workerExecution?.placement, { kind: 'unbound', candidateNodes: null });
  assert.deepEqual(fx.loop.workerSlotStatus().sharedQueue.map(q => q.taskId), [w4.taskId]);

  // local finishes first -> w4 dynamically binds to local immediately without waiting on neo!
  fx.emitTurnEnd(fx.agyLocal, fx.loop.store.actors.task(w3.taskId).threadId!, 'W3 done on local');
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w4.taskId).status === 'running',
    'w4 dynamically binds to local when local opens first',
  );
  const w4Bound = fx.loop.store.actors.task(w4.taskId);
  assert.equal(boundWorkerNode(w4Bound.workerExecution!), 'local');
  assert.equal(w4Bound.threadNode, 'local');

  // Now free both neo workers and finish w4; follow-up on w4 stays permanently pinned to local!
  fx.emitTurnEnd(fx.agyNeo, fx.loop.store.actors.task(w1.taskId).threadId!, 'W1 done');
  fx.emitTurnEnd(fx.agyNeo, fx.loop.store.actors.task(w2.taskId).threadId!, 'W2 done');
  fx.emitTurnEnd(fx.agyLocal, w4Bound.threadId!, 'W4 first turn done');
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w4.taskId).status === 'idle',
    'w4 settles to idle',
  );

  const neoStartsBefore = fx.agyNeo.starts.length;
  const localStartsBefore = fx.agyLocal.starts.length;
  await fx.loop.projectCall(fx.openTestCoord, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'followup-affinity',
      taskId: w4.taskId,
      text: 'Continue second step on your bound workspace.',
    },
  });
  await fx.waitUntil(
    () => fx.agyLocal.starts.length === localStartsBefore + 1,
    'w4 follow-up stays pinned to local even though neo is idle',
  );
  assert.equal(fx.agyNeo.starts.length, neoStartsBefore);
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(w4.taskId).workerExecution!), 'local');
});

test('per-dispatch narrowing constrains placement and rejects out-of-bounds or incompatible nodes synchronously', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 2, opentestPool: ['neo', 'local'] });

  // Fill local, leave neo completely empty (0/2)
  const localBlocker = await fx.dispatch(fx.agentLoopCoord, 'narrow-block', 'Block local', { execution: fx.agyCap });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(localBlocker.taskId).status, 'running');

  // Narrow via candidateNodes: ['local'] -> must queue on local, never spill onto idle neo
  const narrowed = await fx.dispatch(fx.openTestCoord, 'narrow-local', 'Must run on local', {
    execution: fx.agyCap,
    candidateNodes: ['local'],
  });
  // Legacy single-node shortcut via execution.node: 'local' -> also narrows to ['local']
  const legacyNarrowed = await fx.dispatch(fx.openTestCoord, 'narrow-legacy-local', 'Legacy local pin', {
    execution: { ...fx.agyCap, node: 'local' },
  });
  await fx.loop.tick();

  assert.equal(fx.loop.store.actors.task(narrowed.taskId).status, 'pending');
  assert.deepEqual(fx.loop.store.actors.task(narrowed.taskId).workerExecution?.placement, {
    kind: 'unbound',
    candidateNodes: ['local'],
  });
  assert.equal(fx.loop.store.actors.task(legacyNarrowed.taskId).status, 'pending');
  assert.deepEqual(fx.loop.store.actors.task(legacyNarrowed.taskId).workerExecution?.placement, {
    kind: 'unbound',
    candidateNodes: ['local'],
  });
  assert.equal(fx.agyNeo.created.length, 0, 'Narrowed local workers must never schedule on neo');

  // Out-of-bounds rejection: agent-loop (nodePool: ['local']) cannot dispatch to neo
  await assert.rejects(
    fx.dispatch(fx.agentLoopCoord, 'oob-1', 'Try neo via candidateNodes', { candidateNodes: ['neo'] }),
    /outside project "agent-loop" nodePool/,
  );
  await assert.rejects(
    fx.dispatch(fx.agentLoopCoord, 'oob-2', 'Try neo via execution.node', {
      execution: { ...fx.agyCap, node: 'neo' },
    }),
    /outside project "agent-loop" nodePool/,
  );

  // Remote backend incompatibility: codex cannot narrow to remote node neo
  await assert.rejects(
    fx.dispatch(fx.openTestCoord, 'bad-backend', 'Codex on neo', {
      execution: fx.codexCap,
      candidateNodes: ['neo'],
    }),
    /remote SSH nodes support only agy/,
  );

  // Conflicting execution.node and candidateNodes rejected at tool schema boundary
  assert.equal(
    coordinatorToolCallSchema.safeParse({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'conflict-1',
        title: 'Conflict',
        prompt: 'Conflict',
        execution: { ...fx.agyCap, node: 'neo' },
        candidateNodes: ['local'],
        newTask: { title: 'Conflict' },
      },
    }).success,
    false,
  );
});

test('clean creation failure automatically fails over to next healthy node while uncertain failure permanently locks bound node', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 2, neoCap: 2, opentestPool: ['neo', 'local'] });

  // 1. Clean failure on neo -> immediately unbinds and fails over to available local slot!
  const origNeoCreate = fx.agyNeo.createThread.bind(fx.agyNeo);
  let failMode: 'none' | 'clean' | 'uncertain' = 'clean';
  fx.agyNeo.createThread = async input => {
    if (failMode === 'clean') {
      failMode = 'none';
      throw new RetryableCreationError('SSH connect refused on neo');
    }
    if (failMode === 'uncertain') {
      failMode = 'none';
      throw new UncertainOperationError('SSH dropped mid session/new on neo');
    }
    return origNeoCreate(input);
  };

  const wFailover = await fx.dispatch(fx.openTestCoord, 'failover-1', 'Fail over cleanly');
  await fx.loop.tick();
  const afterFailover = fx.loop.store.actors.task(wFailover.taskId);
  assert.equal(afterFailover.status, 'running');
  assert.equal(afterFailover.threadNode, 'local');
  assert.equal(boundWorkerNode(afterFailover.workerExecution!), 'local');
  assert.equal(fx.agyLocal.created.length, 1);

  // 2. Uncertain failure on neo -> MUST stay permanently bound to neo and NEVER double-launch on local!
  const localCreatedBefore = fx.agyLocal.created.length;
  failMode = 'uncertain';
  const wUncertain = await fx.dispatch(fx.openTestCoord, 'uncertain-1', 'Uncertain creation');
  await fx.loop.tick();
  const afterUncertain = fx.loop.store.actors.task(wUncertain.taskId);
  assert.equal(afterUncertain.status, 'failed');
  assert.equal(afterUncertain.threadId, null);
  assert.equal(boundWorkerNode(afterUncertain.workerExecution!), 'neo', 'Uncertain failure must permanently lock node=neo');
  assert.equal(fx.agyLocal.created.length, localCreatedBefore, 'Uncertain failure must not double-launch on local');
});

test('native approval and native question release physical-node slots immediately and resume without re-queueing while blocking new normal work during overshoot', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 1, opentestPool: ['local'], agentLoopPool: ['local'] });

  // Part A: Native approval release + immediate recovery
  const w1 = await fx.dispatch(fx.agentLoopCoord, 'appr-w1', 'Worker 1 approval', { execution: fx.codexCap });
  const w2 = await fx.dispatch(fx.agentLoopCoord, 'appr-w2', 'Worker 2 waiting on local', { execution: fx.codexCap });
  await fx.loop.tick();

  const w1Task = fx.loop.store.actors.task(w1.taskId);
  assert.equal(w1Task.status, 'running');
  assert.equal(fx.loop.store.actors.task(w2.taskId).status, 'pending');

  // Inject native approval request on w1 -> next tick detects request, releases local slot, and immediately starts w2!
  const w1Thread = w1Task.threadId!;
  const w1Turn = fx.codex.snapshot(w1Thread).turnId!;
  const approvalReq: PendingRequest = {
    id: 'req-slot-release-1',
    threadId: w1Thread,
    turnId: w1Turn,
    connectionEpoch: 'ep-1',
    kind: 'approval',
    prompt: 'Approve npm publish?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  fx.codex.snapshot(w1Thread).requests = [approvalReq];
  await fx.loop.tick();
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w2.taskId).status === 'running',
    'w2 starts immediately after w1 enters native approval wait',
  );

  const midSnap = fx.loop.workerSlotStatus().nodes.find(n => n.node === 'local')!;
  assert.deepEqual(midSnap.runningTaskIds, [w2.taskId]);
  assert.deepEqual(midSnap.suspendedTaskIds, [w1.taskId]);

  // Queue w3 while w2 runs
  const w3 = await fx.dispatch(fx.agentLoopCoord, 'appr-w3', 'Worker 3 blocked during overshoot', { execution: fx.codexCap });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w3.taskId).status, 'pending');

  // Owner approves w1 -> w1 resumes IMMEDIATELY (no re-queueing), briefly 2/1 on local, while w3 stays blocked!
  await fx.loop.workbench.respondApproval({
    taskId: w1.taskId,
    requestId: approvalReq.id,
    threadId: w1Thread,
    turnId: w1Turn,
    epoch: approvalReq.connectionEpoch,
    decision: 'approve',
    idempotencyKey: 'approve-w1-now',
  });
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w1.taskId).requests.length === 0,
    'w1 approval processed and requests cleared immediately',
  );

  const overshootSnap = fx.loop.workerSlotStatus().nodes.find(n => n.node === 'local')!;
  assert.deepEqual([...overshootSnap.runningTaskIds].sort(), [w1.taskId, w2.taskId].sort());
  assert.deepEqual(overshootSnap.suspendedTaskIds, []);
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w3.taskId).status, 'pending', 'w3 must stay queued during 2/1 overshoot');

  // Finish w1 -> occupancy drops to 1/1 -> w3 still waits; finish w2 -> occupancy drops to 0/1 -> w3 starts!
  fx.emitTurnEnd(fx.codex, w1Thread, 'W1 completed');
  await fx.waitUntil(() => fx.loop.store.actors.task(w1.taskId).status === 'idle', 'w1 settles');
  assert.equal(fx.loop.store.actors.task(w3.taskId).status, 'pending', 'w3 must wait at 1/1');

  fx.emitTurnEnd(fx.codex, fx.loop.store.actors.task(w2.taskId).threadId!, 'W2 completed');
  await fx.waitUntil(() => fx.loop.store.actors.task(w3.taskId).status === 'running', 'w3 starts once local drops to 0/1');

  // Part B: Native question release + immediate recovery without re-queueing
  const w4 = await fx.dispatch(fx.agentLoopCoord, 'quest-w4', 'Worker 4 waiting on question slot', { execution: fx.codexCap });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w4.taskId).status, 'pending');

  const w3Thread = fx.loop.store.actors.task(w3.taskId).threadId!;
  const w3Turn = fx.codex.snapshot(w3Thread).turnId!;
  const questionReq: PendingRequest = {
    id: 'req-question-1',
    threadId: w3Thread,
    turnId: w3Turn,
    connectionEpoch: 'ep-q1',
    kind: 'question',
    prompt: 'Which release branch?',
    method: 'item/question',
    payload: {},
    isBlocking: true,
  };
  fx.codex.snapshot(w3Thread).requests = [questionReq];
  await fx.loop.tick();
  await fx.waitUntil(
    () => fx.loop.store.actors.task(w4.taskId).status === 'running',
    'w4 starts immediately after w3 enters native question wait',
  );

  const w5 = await fx.dispatch(fx.agentLoopCoord, 'quest-w5', 'Worker 5 blocked during question overshoot', { execution: fx.codexCap });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w5.taskId).status, 'pending');

  // Owner replies directly to w3's native question -> immediate resume (2/1 overshoot), w5 stays queued!
  await fx.loop.workbench.sendWorkerMessage({
    taskId: w3.taskId,
    text: 'Use release/v2 branch.',
    idempotencyKey: 'reply-question-w3',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.waitUntil(
    () => fx.codex.replies.some(r => r.request.id === questionReq.id),
    'w3 native question replied immediately without re-queueing',
  );
  assert.equal(fx.loop.store.actors.task(w3.taskId).requests.length, 0);
  const qOvershootSnap = fx.loop.workerSlotStatus().nodes.find(n => n.node === 'local')!;
  assert.deepEqual([...qOvershootSnap.runningTaskIds].sort(), [w3.taskId, w4.taskId].sort());
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(w5.taskId).status, 'pending');
});

test('4-tier priority ordering, FIFO within tier, and narrow-pool anti-starvation', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 1, opentestPool: ['neo', 'local'], agentLoopPool: ['local'] });

  // Fill both neo and local first
  const neoBlocker = await fx.dispatch(fx.openTestCoord, 'prio-neo-0', 'Block neo', { candidateNodes: ['neo'] });
  const localBlocker = await fx.dispatch(fx.agentLoopCoord, 'prio-loc-0', 'Block local', { execution: fx.agyCap });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(neoBlocker.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(localBlocker.taskId).status, 'running');

  // Queue low -> normal (narrow early) -> normal (wide late) -> high on local/pool
  const wLow = await fx.dispatch(fx.agentLoopCoord, 'prio-low', 'Low priority', { execution: fx.agyCap, priority: 'low' });
  await delay(5);
  const wNarrowEarly = await fx.dispatch(fx.agentLoopCoord, 'prio-narrow-early', 'Narrow early normal', { execution: fx.agyCap, priority: 'normal' });
  await delay(5);
  const wWideLate = await fx.dispatch(fx.openTestCoord, 'prio-wide-late', 'Wide late normal', { execution: fx.agyCap, priority: 'normal' });
  await delay(5);
  const wHigh = await fx.dispatch(fx.agentLoopCoord, 'prio-high', 'High priority', { execution: fx.agyCap, priority: 'high' });
  await fx.loop.tick();

  // Verify sharedQueue order: high -> narrowEarly -> wideLate -> low
  assert.deepEqual(
    fx.loop.workerSlotStatus().sharedQueue.map(q => q.taskId),
    [wHigh.taskId, wNarrowEarly.taskId, wWideLate.taskId, wLow.taskId],
  );

  // Release local #1 -> high MUST win
  fx.emitTurnEnd(fx.agyLocal, fx.loop.store.actors.task(localBlocker.taskId).threadId!, 'Local blocker done');
  await fx.waitUntil(() => fx.loop.store.actors.task(wHigh.taskId).status === 'running', 'high priority wins first local opening');
  assert.equal(fx.loop.store.actors.task(wNarrowEarly.taskId).status, 'pending');

  // Release local #2 -> narrowEarly MUST win over wideLate (FIFO, no starvation!)
  fx.emitTurnEnd(fx.agyLocal, fx.loop.store.actors.task(wHigh.taskId).threadId!, 'High done');
  await fx.waitUntil(() => fx.loop.store.actors.task(wNarrowEarly.taskId).status === 'running', 'narrow-pool early normal wins over wide-pool late normal');
  assert.equal(fx.loop.store.actors.task(wWideLate.taskId).status, 'pending');
  assert.equal(fx.loop.store.actors.task(wLow.taskId).status, 'pending');

  // Release neo -> wideLate binds to neo while low stays waiting on local
  fx.emitTurnEnd(fx.agyNeo, fx.loop.store.actors.task(neoBlocker.taskId).threadId!, 'Neo blocker done');
  await fx.waitUntil(() => fx.loop.store.actors.task(wWideLate.taskId).status === 'running', 'wideLate takes freed neo slot');
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(wWideLate.taskId).workerExecution!), 'neo');
  assert.equal(fx.loop.store.actors.task(wLow.taskId).status, 'pending');

  // Release local #3 -> low finally runs
  fx.emitTurnEnd(fx.agyLocal, fx.loop.store.actors.task(wNarrowEarly.taskId).threadId!, 'NarrowEarly done');
  await fx.waitUntil(() => fx.loop.store.actors.task(wLow.taskId).status === 'running', 'low runs after normal finishes');
});

test('coordinator intervention via manage_worker(action: update_queued) supports promote, prompt rewrite, candidateNodes update, hold/unhold, and rejects bound workers', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 1, opentestPool: ['neo', 'local'] });

  const blockerNeo = await fx.dispatch(fx.openTestCoord, 'uq-b-neo', 'Block neo', { candidateNodes: ['neo'] });
  const blockerLocal = await fx.dispatch(fx.openTestCoord, 'uq-b-loc', 'Block local', { candidateNodes: ['local'] });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(blockerNeo.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(blockerLocal.taskId).status, 'running');

  // Bound worker rejects update_queued with conflict error
  await assert.rejects(
    fx.loop.projectCall(fx.openTestCoord, {
      tool: 'manage_worker',
      arguments: {
        action: 'update_queued',
        requestId: 'uq-conflict',
        workerTaskId: blockerNeo.taskId,
        priority: 'high',
      },
    }),
    ProjectCommandConflictError,
  );

  // Queue wA (early normal) and wB (later normal)
  const wA = await fx.dispatch(fx.openTestCoord, 'uq-wa', 'Original prompt A', { candidateNodes: ['local'] });
  await delay(5);
  const wB = await fx.dispatch(fx.openTestCoord, 'uq-wb', 'Original prompt B', { candidateNodes: ['local'] });
  await fx.loop.tick();

  // Promote wB to high and revise its prompt so it jumps ahead of wA and runs with the revised prompt
  await fx.loop.projectCall(fx.openTestCoord, {
    tool: 'manage_worker',
    arguments: {
      action: 'update_queued',
      requestId: 'uq-promote-wb',
      workerTaskId: wB.taskId,
      priority: 'high',
      prompt: 'Revised urgent prompt B',
    },
  });
  await fx.loop.lanes.drain();

  // Hold wA out of queue, then queue wC
  await fx.loop.projectCall(fx.openTestCoord, {
    tool: 'manage_worker',
    arguments: {
      action: 'update_queued',
      requestId: 'uq-hold-wa',
      workerTaskId: wA.taskId,
      hold: true,
    },
  });
  await fx.loop.lanes.drain();
  assert.equal(fx.loop.store.actors.task(wA.taskId).status, 'paused');
  assert.equal(fx.loop.workerSlots.queuedFor(wA.taskId), null);

  await delay(5);
  const wC = await fx.dispatch(fx.openTestCoord, 'uq-wc', 'Prompt C', { candidateNodes: ['local'] });
  await delay(5);

  // Unhold wA -> resets queuedAt to current time so wC (queued earlier) now precedes wA!
  await fx.loop.projectCall(fx.openTestCoord, {
    tool: 'manage_worker',
    arguments: {
      action: 'update_queued',
      requestId: 'uq-unhold-wa',
      workerTaskId: wA.taskId,
      hold: false,
      candidateNodes: ['neo', 'local'],
    },
  });
  await fx.loop.lanes.drain();
  assert.equal(fx.loop.store.actors.task(wA.taskId).status, 'pending');
  assert.ok(
    fx.loop.store.actors.task(wA.taskId).workerExecution!.queuedAt > fx.loop.store.actors.task(wC.taskId).workerExecution!.queuedAt,
    'unhold must reset queuedAt to resume time',
  );

  // Free local -> wB (high) runs FIRST and receives its revised prompt directly!
  fx.emitTurnEnd(fx.agyLocal, fx.loop.store.actors.task(blockerLocal.taskId).threadId!, 'Local free');
  await fx.waitUntil(() => fx.loop.store.actors.task(wB.taskId).status === 'running', 'promoted wB jumps ahead');
  const wBThread = fx.loop.store.actors.task(wB.taskId).threadId!;
  const wBStart = fx.agyLocal.starts.find(s => s.threadId === wBThread)!;
  assert.ok(
    wBStart.input.some(part => part.kind === 'text' && part.text.includes('Revised urgent prompt B')),
    'wB first turn must receive revised prompt directly',
  );

  // Free neo -> wA (which widened candidateNodes to ['neo', 'local']) now binds to neo!
  fx.emitTurnEnd(fx.agyNeo, fx.loop.store.actors.task(blockerNeo.taskId).threadId!, 'Neo free');
  await fx.waitUntil(() => fx.loop.store.actors.task(wA.taskId).status === 'running', 'wA uses updated candidateNodes on neo');
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(wA.taskId).workerExecution!), 'neo');

  // Out-of-bounds candidateNodes in update_queued rejected synchronously
  await assert.rejects(
    fx.loop.projectCall(fx.agentLoopCoord, {
      tool: 'manage_worker',
      arguments: {
        action: 'update_queued',
        requestId: 'uq-oob',
        workerTaskId: (await fx.dispatch(fx.agentLoopCoord, 'uq-al-q', 'Queued AL', { execution: fx.agyCap })).taskId,
        candidateNodes: ['neo'],
      },
    }),
    /outside project "agent-loop" nodePool/,
  );
});

test('two-phase restart recovery reconciles bound workers before scheduling unbound queued workers without overshoot', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 2, opentestPool: ['neo'] });

  // 2 bound running workers on neo (cap=2) + 2 unbound queued workers on neo
  const w1 = await fx.dispatch(fx.openTestCoord, 'rec-1', 'Bound neo 1');
  const w2 = await fx.dispatch(fx.openTestCoord, 'rec-2', 'Bound neo 2');
  const w3 = await fx.dispatch(fx.openTestCoord, 'rec-3', 'Unbound neo 3', { priority: 'normal' });
  const w4 = await fx.dispatch(fx.openTestCoord, 'rec-4', 'Unbound neo 4', { priority: 'high' });
  await fx.loop.tick();

  assert.equal(fx.loop.store.actors.task(w1.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(w2.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(w3.taskId).status, 'pending');
  assert.equal(fx.loop.store.actors.task(w4.taskId).status, 'pending');

  // Restart while w1 & w2 are still running on neo -> zero overshoot, both w3 & w4 stay unbound queued
  const neoCreatedBefore = fx.agyNeo.created.length;
  await fx.restart();
  assert.equal(fx.agyNeo.created.length, neoCreatedBefore, 'Restart must not launch unbound workers when bound workers fill cap');
  assert.equal(fx.loop.store.actors.task(w1.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(w2.taskId).status, 'running');
  assert.deepEqual(fx.loop.store.actors.task(w3.taskId).workerExecution?.placement, { kind: 'unbound', candidateNodes: null });
  assert.deepEqual(fx.loop.store.actors.task(w4.taskId).workerExecution?.placement, { kind: 'unbound', candidateNodes: null });

  // Now simulate w1 completing while control plane is down -> on restart Phase 1 reconciles w1 to idle,
  // then Phase 2 schedules ONLY high-priority w4 (not w3) onto the 1 freed neo slot!
  fx.agyNeo.complete(fx.loop.store.actors.task(w1.taskId).threadId!, 'Finished during downtime');
  await fx.restart();
  assert.equal(fx.loop.store.actors.task(w1.taskId).status, 'idle');
  assert.equal(fx.loop.store.actors.task(w2.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(w4.taskId).status, 'running', 'High-priority w4 must win the 1 freed slot in Phase 2');
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(w4.taskId).workerExecution!), 'neo');
  assert.equal(fx.loop.store.actors.task(w3.taskId).status, 'pending');
  assert.deepEqual(fx.loop.store.actors.task(w3.taskId).workerExecution?.placement, { kind: 'unbound', candidateNodes: null });
});

test('hot reload raises/lowers caps safely, updates default-pool unbound workers, and fails narrowed workers whose node was removed', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 1, opentestPool: ['neo'] });

  // Fill neo (1/1), queue 1 default-pool worker and 1 narrowed ['neo'] worker
  const wRun = await fx.dispatch(fx.openTestCoord, 'hr-run', 'Running on neo');
  const wDefault = await fx.dispatch(fx.openTestCoord, 'hr-default', 'Default pool worker');
  const wNarrow = await fx.dispatch(fx.openTestCoord, 'hr-narrow', 'Narrowed neo worker', { candidateNodes: ['neo'] });
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wRun.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(wDefault.taskId).status, 'pending');
  assert.equal(fx.loop.store.actors.task(wNarrow.taskId).status, 'pending');

  // 1. Hot-reload project nodePool from ['neo'] to ['local']:
  //    - wRun stays running on neo (permanent affinity, not killed!)
  //    - wDefault dynamically follows new default pool ['local'] and starts immediately on free local!
  //    - wNarrow (narrowed to ['neo'], now removed from opentest nodePool) fails cleanly & notifies coordinator!
  const coordInputsBefore = fx.loop.store.mailbox.inputs(fx.openTestCoord).length;
  const nextConfig1 = configSchema.parse({
    ...fx.config,
    projects: fx.config.projects.map(p => (p.id === 'opentest' ? { ...p, nodePool: ['local'] } : p)),
  });
  applyReloadableConfig(fx.config, nextConfig1);
  await fx.loop.onConfigReload();
  await fx.waitUntil(() => fx.loop.store.actors.task(wDefault.taskId).status === 'running', 'wDefault launches on updated local pool');

  assert.equal(fx.loop.store.actors.task(wRun.taskId).status, 'running', 'Running bound worker must not be killed');
  assert.equal(boundWorkerNode(fx.loop.store.actors.task(wDefault.taskId).workerExecution!), 'local');
  const failedNarrow = fx.loop.store.actors.task(wNarrow.taskId);
  assert.equal(failedNarrow.status, 'failed');
  assert.equal(failedNarrow.executionStatus, 'failed');
  assert.match(failedNarrow.reason ?? '', /候选物理机不可用/);
  const coordInputsAfter = fx.loop.store.mailbox.inputs(fx.openTestCoord);
  assert.ok(coordInputsAfter.length > coordInputsBefore);
  assert.ok(
    coordInputsAfter.some(item => item.message.text.includes(wNarrow.taskId) && item.message.text.includes('候选物理机不可用')),
    'Coordinator must be notified when narrowed node becomes unavailable',
  );

  // 2. Lowering cap does not kill running worker, and raising cap wakes queued worker immediately
  const wQueuedLocal = await fx.dispatch(fx.openTestCoord, 'hr-q-local', 'Queued on local');
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wQueuedLocal.taskId).status, 'pending');

  const nextRaise = configSchema.parse({
    ...fx.config,
    execution: { ...fx.config.execution, maxConcurrentWorkers: { local: 2 } },
  });
  applyReloadableConfig(fx.config, nextRaise);
  await fx.loop.onConfigReload();
  await fx.waitUntil(() => fx.loop.store.actors.task(wQueuedLocal.taskId).status === 'running', 'raising local cap wakes queued worker');

  // Now lower local cap back to 1 -> both running workers keep running, third worker is blocked
  const nextLower = configSchema.parse({
    ...fx.config,
    execution: { ...fx.config.execution, maxConcurrentWorkers: { local: 1 } },
  });
  applyReloadableConfig(fx.config, nextLower);
  await fx.loop.onConfigReload();
  assert.equal(fx.loop.store.actors.task(wDefault.taskId).status, 'running');
  assert.equal(fx.loop.store.actors.task(wQueuedLocal.taskId).status, 'running');
  const wBlockedAfterLower = await fx.dispatch(fx.openTestCoord, 'hr-after-lower', 'Blocked after cap lowered');
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(wBlockedAfterLower.taskId).status, 'pending');
});

test('coordinator context and project_board expose node-free capability profiles, projectNodePool, physical-node workerSlots, and unbound worker metadata', async t => {
  const fx = await createMultiProjectPoolFixture(t, { localCap: 1, neoCap: 1, opentestPool: ['neo', 'local'] });

  const wBound = await fx.dispatch(fx.openTestCoord, 'ctx-bound', 'Bound on neo', { candidateNodes: ['neo'] });
  const wLocal = await fx.dispatch(fx.openTestCoord, 'ctx-local', 'Bound on local', { candidateNodes: ['local'] });
  const wUnbound = await fx.dispatch(fx.openTestCoord, 'ctx-unbound', 'Unbound waiting', { priority: 'high' });
  await fx.loop.tick();

  // Put wBound into native approval wait to verify suspendedTaskIds exposure
  const wBoundThread = fx.loop.store.actors.task(wBound.taskId).threadId!;
  const wBoundTurn = fx.agyNeo.snapshot(wBoundThread).turnId!;
  fx.agyNeo.snapshot(wBoundThread).requests = [{
    id: 'ctx-appr',
    threadId: wBoundThread,
    turnId: wBoundTurn,
    connectionEpoch: 'ep-ctx',
    kind: 'approval',
    prompt: 'Approve remote op',
    method: 'exec/approve',
    payload: {},
    isBlocking: true,
  }];
  // Re-block neo with another worker? Wait: when wBound suspends, wUnbound will grab neo!
  // So hold wUnbound first if we want to inspect BOTH suspendedTaskIds AND an unbound worker at the same time,
  // or dispatch a 4th unbound worker wUnbound2!
  const wUnbound2 = await fx.dispatch(fx.openTestCoord, 'ctx-unbound-2', 'Still unbound after wUnbound takes neo', { priority: 'low' });
  await fx.loop.tick();
  await fx.waitUntil(() => fx.loop.store.actors.task(wUnbound.taskId).status === 'running', 'wUnbound takes neo while wBound suspended');
  await fx.loop.tick();

  const activeBoard = await fx.loop.projectCall(fx.openTestCoord, {
    tool: 'project_board',
    arguments: { view: 'active' },
  }) as {
    projectNodePool: string[];
    workerExecutionProfiles: Array<Record<string, unknown>>;
    workerSlots: {
      nodes: Array<{
        node: string;
        limit: number | null;
        runningByProject: Record<string, number>;
        suspendedTaskIds: string[];
        runningTaskIds: string[];
      }>;
      sharedQueue: Array<{ taskId: string; candidateNodes: string[]; priority: string }>;
    };
    items: Array<{
      id: string;
      workers?: Array<{
        taskId: string;
        node: string | null;
        placementStatus: 'bound' | 'unbound';
        candidateNodes?: string[];
        queuePriority: string;
      }>;
    }>;
  };

  assert.deepEqual(activeBoard.projectNodePool, ['neo', 'local']);
  assert.equal(activeBoard.workerExecutionProfiles.length, 2, 'Duplicate capability profiles across nodes must be deduplicated');
  for (const profile of activeBoard.workerExecutionProfiles) {
    assert.equal('node' in profile, false, 'workerExecutionProfiles must not expose node field');
  }

  const neoSlot = activeBoard.workerSlots.nodes.find(n => n.node === 'neo')!;
  assert.deepEqual(neoSlot.runningTaskIds, [wUnbound.taskId]);
  assert.deepEqual(neoSlot.runningByProject, { opentest: 1 });
  assert.deepEqual(neoSlot.suspendedTaskIds, [wBound.taskId]);
  assert.deepEqual(activeBoard.workerSlots.sharedQueue.map(q => q.taskId), [wUnbound2.taskId]);
  assert.deepEqual(activeBoard.workerSlots.sharedQueue[0]?.candidateNodes, ['neo', 'local']);
  assert.equal(activeBoard.workerSlots.sharedQueue[0]?.priority, 'low');

  const allBoardWorkers = activeBoard.items.flatMap(item => item.workers ?? []);
  const boundRow = allBoardWorkers.find(w => w.taskId === wLocal.taskId)!;
  assert.equal(boundRow.node, 'local');
  assert.equal(boundRow.placementStatus, 'bound');

  const unboundRow = allBoardWorkers.find(w => w.taskId === wUnbound2.taskId)!;
  assert.equal(unboundRow.node, null);
  assert.equal(unboundRow.placementStatus, 'unbound');
  assert.deepEqual(unboundRow.candidateNodes, ['neo', 'local']);
  assert.equal(unboundRow.queuePriority, 'low');

  // Task detail also exposes unbound placement metadata cleanly
  const detail = await fx.loop.projectCall(fx.openTestCoord, {
    tool: 'project_board',
    arguments: { view: 'task_detail', businessTaskId: wUnbound2.businessTaskId },
  }) as { workers: Array<{ taskId: string; node: string | null; placementStatus: string; candidateNodes?: string[]; queuePriority: string }> };
  assert.equal(detail.workers[0]?.node, null);
  assert.equal(detail.workers[0]?.placementStatus, 'unbound');
  assert.deepEqual(detail.workers[0]?.candidateNodes, ['neo', 'local']);
  assert.equal(detail.workers[0]?.queuePriority, 'low');

  // Hot context includes projectNodePool, deduplicated capability profiles, and physical-node slots
  const hotContext = fx.loop.projects.context(fx.openTestCoord);
  assert.match(hotContext, /项目默认候选节点池（数据）：\["neo","local"\]/);
  assert.match(hotContext, /各物理机实时 Worker 槽位与共享队列/);
  assert.match(hotContext, /"suspendedTaskIds":\["/);
  assert.match(hotContext, /"placementStatus":"unbound"/);
});
