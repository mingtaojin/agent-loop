import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { configSchema } from '../src/config.js';
import {
  PLANNED_RESTART_FILE,
  PlannedRestartStore,
  RUNTIME_CONTROL_FILE,
  removeRuntimeControlFileIfOwned,
  writeRuntimeControlFile,
} from '../src/control/planned-restart.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LoopbackCsrfGuard } from '../src/dashboard/auth-guard.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { ExecutionSnapshot, PendingRequest, Task } from '../src/domain.js';
import type { ExecutionCapabilities, ExecutionProfile } from '../src/execution.js';
import { openDirectGroup, tickWithCoordinator } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function dispatchTestWorker(
  loop: ControlPlaneRuntime,
  prompt: string,
  options: { requestId: string; openGroup?: boolean; execution?: ExecutionProfile } ,
): Promise<Task> {
  await loop.projects.ensure();
  await loop.tick();
  const project = loop.config.projects[0]!;
  const state = loop.store.projects.project(project.id)!;
  const receipt = await loop.projectAction(state.coordinatorTaskId, {
    action: 'dispatch',
    execution: options.execution ?? testExecution.worker,
    requestId: options.requestId,
    role: 'worker',
    prompt,
  }) as { taskId: string };
  if (options.openGroup) await openDirectGroup(loop, receipt.taskId);
  await tickWithCoordinator(loop);
  return loop.store.actors.task(receipt.taskId);
}

async function settleCoordinator(loop: ControlPlaneRuntime, codex: CodexFake): Promise<string> {
  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.project(loop.config.projects[0]!.id)!.coordinatorTaskId;
  const coordinator = loop.store.actors.task(coordinatorId);
  if (coordinator.threadId) {
    codex.complete(coordinator.threadId, 'Coordinator ready.');
    await loop.tick();
  }
  return coordinatorId;
}

function gate() {
  let resolveGate = () => {};
  const promise = new Promise<void>(done => { resolveGate = done; });
  return { promise, resolve: resolveGate };
}

class HeuristicReplayAgyFake extends CodexFake {
  readonly capabilities: ExecutionCapabilities = {
    backend: 'agy',
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: false,
  };

  override async createThread(input: Parameters<CodexFake['createThread']>[0]): Promise<string> {
    const rawId = await super.createThread(input);
    const agyId = `agy-${rawId}`;
    const snap = this.threads.get(rawId)!;
    this.threads.delete(rawId);
    snap.threadId = agyId;
    this.threads.set(agyId, snap);
    return agyId;
  }
}

async function createRuntimeFixture(
  t: TestContext,
  options: { agyWorker?: boolean; maxAttempts?: number; retryDelayMs?: number } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-planned-restart-'));
  const agyWorkerProfile = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const config = configSchema.parse({
    execution: options.agyWorker
      ? { coordinator: testExecution.coordinator, worker: [testExecution.worker, agyWorkerProfile] }
      : testExecution,
    dataDir: root,
    feishu: { userOpenId: 'ou_owner' },
    recovery: {
      maxAttempts: options.maxAttempts ?? 2,
      retryDelayMs: options.retryDelayMs ?? 1,
    },
    projects: [{ id: 'pr', name: 'Planned restart fixture', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agy = options.agyWorker ? new HeuristicReplayAgyFake() : undefined;
  const ports = agy ? { github, feishu, codex, agy } : { github, feishu, codex };
  let loop = new ControlPlaneRuntime(config, ports);
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    config,
    github,
    feishu,
    codex,
    agy,
    agyWorkerProfile,
    ports,
    get loop() { return loop; },
    setLoop(next: ControlPlaneRuntime) { loop = next; },
  };
}

function sendRawHttp(
  urlString: string,
  options: { method: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((done, reject) => {
    const req = httpRequest(urlString, { method: options.method, headers: options.headers, agent: false }, res => {
      const chunks: Buffer[] = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => done({
        status: res.statusCode ?? 0,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

test('planned immediate restart drains critical in-flight createThread & startTurn, captures active work, and auto-resumes AGY heuristic completion once', async t => {
  const fx = await createRuntimeFixture(t, { agyWorker: true });
  const coordinatorId = await settleCoordinator(fx.loop, fx.codex);

  const idleWorker = await dispatchTestWorker(fx.loop, 'Finish quickly', {
    requestId: 'pr-idle',
    openGroup: true,
    execution: fx.agyWorkerProfile,
  });
  fx.agy!.complete(idleWorker.threadId!, 'Already finished before restart.');
  await tickWithCoordinator(fx.loop);
  assert.equal(fx.loop.store.actors.task(idleWorker.id).status, 'idle');

  const pausedWorker = await dispatchTestWorker(fx.loop, 'Stay paused', {
    requestId: 'pr-paused',
    openGroup: true,
    execution: fx.agyWorkerProfile,
  });
  await fx.loop.control(pausedWorker.id, 'pause');

  const activeReceipt = await fx.loop.projectAction(coordinatorId, {
    action: 'dispatch',
    requestId: 'pr-active',
    role: 'worker',
    prompt: 'Implement long task on AGY',
    execution: fx.agyWorkerProfile,
  }) as { taskId: string };
  await fx.loop.projectAction(coordinatorId, {
    action: 'open_group',
    requestId: 'pr-active-group',
    taskId: activeReceipt.taskId,
  });

  const createEntered = gate();
  const createRelease = gate();
  const turnEntered = gate();
  const turnRelease = gate();
  const origStartTurn = fx.agy!.startTurn.bind(fx.agy!);
  fx.agy!.startTurn = async input => {
    if (input.deliveryId.includes(activeReceipt.taskId) || input.input.some(i => i.kind === 'text' && i.text.includes('Implement long task'))) {
      turnEntered.resolve();
      await turnRelease.promise;
    }
    return origStartTurn(input);
  };

  const pendingWorker = await fx.loop.projectAction(coordinatorId, {
    action: 'dispatch',
    requestId: 'pr-creating',
    role: 'worker',
    prompt: 'Start during critical drain',
    execution: fx.agyWorkerProfile,
  }) as { taskId: string };

  const origCreateThread = fx.agy!.createThread.bind(fx.agy!);
  let blockedPendingCreate = false;
  fx.agy!.createThread = async input => {
    if (input.taskId === pendingWorker.taskId && !blockedPendingCreate) {
      blockedPendingCreate = true;
      createEntered.resolve();
      await createRelease.promise;
    }
    return origCreateThread(input);
  };

  const ticking = fx.loop.tick();
  await Promise.all([createEntered.promise, turnEntered.promise]);

  const shuttingDown = fx.loop.gracefulShutdown({ intent: 'restart', mode: 'immediate', criticalDrainTimeoutMs: 2_000 });
  createRelease.resolve();
  turnRelease.resolve();
  const receipt = await shuttingDown;
  await ticking;

  assert.equal(receipt.accepted, true);
  assert.equal(receipt.intent, 'restart');
  assert.equal(receipt.mode, 'immediate');
  assert.equal(receipt.phase, 'stopped');
  assert.ok(receipt.restartId);
  assert.ok(receipt.capturedActors?.includes(activeReceipt.taskId));
  assert.ok(!receipt.capturedActors?.includes(idleWorker.id));
  assert.ok(!receipt.capturedActors?.includes(pausedWorker.id));

  const snapshotJson = JSON.parse(await readFile(join(fx.root, PLANNED_RESTART_FILE), 'utf8'));
  assert.equal(snapshotJson.version, 1);
  assert.ok(snapshotJson.actors[activeReceipt.taskId]);

  let activeTaskBeforeThreadId: string;
  let pendingTaskBeforeThreadId: string;
  const checkStore = new ControlPlaneRuntime(fx.config, fx.ports);
  try {
    assert.equal(
      checkStore.store.mailbox.hasInputs(activeReceipt.taskId, { statuses: ['delivering', 'uncertain'] }),
      false,
    );
    assert.equal(
      checkStore.store.db.prepare("SELECT 1 FROM durable_operations WHERE status IN ('attempting', 'uncertain') LIMIT 1").get(),
      undefined,
    );

    const activeTaskBefore = checkStore.store.actors.task(activeReceipt.taskId);
    const pendingTaskBefore = checkStore.store.actors.task(pendingWorker.taskId);
    assert.ok(activeTaskBefore.threadId);
    assert.ok(pendingTaskBefore.threadId);
    activeTaskBeforeThreadId = activeTaskBefore.threadId;
    pendingTaskBeforeThreadId = pendingTaskBefore.threadId;
  } finally {
    await checkStore.close();
  }

  const replayed = structuredClone(fx.agy!.snapshot(activeTaskBeforeThreadId));
  replayed.status = 'completed';
  replayed.statusSource = 'replayed_heuristic';
  replayed.outputs = [{
    id: 'partial-progress',
    threadId: activeTaskBeforeThreadId,
    turnId: replayed.turnId!,
    phase: 'final',
    text: 'I checked the files and stopped mid-plan.',
  }];
  const replacementAgy = new HeuristicReplayAgyFake();
  for (const [tid, snap] of fx.agy!.threads.entries()) {
    replacementAgy.threads.set(tid, structuredClone(snap));
  }
  replacementAgy.threads.set(activeTaskBeforeThreadId, replayed);
  const replacementCodex = new CodexFake();
  for (const [tid, snap] of fx.codex.threads.entries()) {
    replacementCodex.threads.set(tid, structuredClone(snap));
  }

  const restarted = new ControlPlaneRuntime(fx.config, {
    github: fx.github,
    feishu: fx.feishu,
    codex: replacementCodex,
    agy: replacementAgy,
  });
  fx.setLoop(restarted);

  await restarted.recover();

  const resumedActive = restarted.store.actors.task(activeReceipt.taskId);
  assert.equal(resumedActive.status, 'running');
  const activeStarts = replacementAgy.starts.filter(s => s.threadId === activeTaskBeforeThreadId);
  assert.equal(activeStarts.length, 1);
  const resumeCall = activeStarts[0]!;
  assert.equal(resumeCall.deliveryId, `planned-restart:${receipt.restartId}:${activeReceipt.taskId}`);
  const resumeText = resumeCall.input.filter(p => p.kind === 'text').map(p => p.text).join('\n');
  assert.match(resumeText, /planned restart/i);
  assert.match(resumeText, /read-only/i);

  assert.equal(replacementAgy.starts.filter(s => s.threadId === pendingTaskBeforeThreadId).length, 1);

  assert.equal(restarted.store.actors.task(idleWorker.id).status, 'idle');
  assert.equal(restarted.store.actors.task(pausedWorker.id).status, 'paused');
  assert.equal(replacementAgy.starts.some(s => s.threadId === idleWorker.threadId), false);
  assert.equal(replacementAgy.starts.some(s => s.threadId === pausedWorker.threadId), false);

  await assert.rejects(access(join(fx.root, PLANNED_RESTART_FILE)));

  await restarted.recover();
  assert.equal(replacementAgy.starts.filter(s => s.threadId === activeTaskBeforeThreadId).length, 1);
});

test('planned drain_turns restart waits for active turn to finish without synthetic resume and skips native-request waiters', async t => {
  const fx = await createRuntimeFixture(t);
  await settleCoordinator(fx.loop, fx.codex);

  const finishingWorker = await dispatchTestWorker(fx.loop, 'Almost done', { requestId: 'drain-finish', openGroup: true });
  const waitingWorker = await dispatchTestWorker(fx.loop, 'Blocked on approval', { requestId: 'drain-wait', openGroup: true });

  const waitingSnap = fx.codex.snapshot(waitingWorker.threadId!);
  waitingSnap.requests = [{
    id: 'req-wait-1',
    threadId: waitingWorker.threadId!,
    turnId: waitingSnap.turnId!,
    kind: 'approval',
    prompt: 'Allow git push?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'fake-epoch',
  }];
  await fx.loop.tick();

  const lifecycleBefore = fx.loop.lifecycleSnapshot();
  assert.equal(lifecycleBefore.activeRunningCount, 1);
  assert.equal(lifecycleBefore.waitingNativeRequestCount, 1);

  const finishingTurnId = fx.codex.snapshot(finishingWorker.threadId!).turnId!;
  setTimeout(() => {
    fx.codex.complete(finishingWorker.threadId!, 'Finished naturally during drain.');
    fx.codex.onEvent?.({
      threadId: finishingWorker.threadId!,
      turnId: finishingTurnId,
      itemId: null,
      kind: 'turn_end',
      label: '完成',
      text: '',
      createdAt: Date.now(),
    });
  }, 40);

  const startedAt = Date.now();
  const receipt = await fx.loop.gracefulShutdown({
    intent: 'restart',
    mode: 'drain_turns',
    waitTurnTimeoutMs: 3_000,
    criticalDrainTimeoutMs: 1_000,
  });
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 1_500, `Expected drain_turns to exit promptly without stalling on native approval (took ${elapsed}ms)`);
  assert.equal(receipt.activeRunningCount, 0);
  assert.equal(receipt.waitingNativeRequestCount, 1);
  assert.deepEqual(receipt.capturedActors, [waitingWorker.id]);

  const storeAfter = new ControlPlaneRuntime(fx.config, fx.ports);
  fx.setLoop(storeAfter);
  assert.equal(storeAfter.store.actors.task(finishingWorker.id).status, 'idle');
  assert.ok(fx.feishu.sent.some(m => m.chatId === finishingWorker.chatId && m.text === 'Finished naturally during drain.'));
});

test('planned drain_turns falls back when timeout expires and captures active turn for post-restart resume', async t => {
  const fx = await createRuntimeFixture(t);
  await settleCoordinator(fx.loop, fx.codex);

  const longWorker = await dispatchTestWorker(fx.loop, 'Very slow turn', { requestId: 'drain-timeout', openGroup: true });

  const receipt = await fx.loop.gracefulShutdown({
    intent: 'restart',
    mode: 'drain_turns',
    waitTurnTimeoutMs: 60,
    criticalDrainTimeoutMs: 200,
  });
  assert.deepEqual(receipt.capturedActors, [longWorker.id]);

  const replacement = new CodexFake();
  const snap = structuredClone(fx.codex.snapshot(longWorker.threadId!));
  snap.status = 'interrupted';
  replacement.threads.set(longWorker.threadId!, snap);

  const restarted = new ControlPlaneRuntime(fx.config, {
    github: fx.github,
    feishu: fx.feishu,
    codex: replacement,
  });
  fx.setLoop(restarted);
  await restarted.recover();

  assert.equal(restarted.store.actors.task(longWorker.id).status, 'running');
  assert.equal(replacement.starts.length, 1);
  assert.equal(replacement.starts[0]?.deliveryId, `planned-restart:${receipt.restartId}:${longWorker.id}`);
});

test('planned restart expires open native approval & question cards and delivers bridge prompt without assuming approval', async t => {
  const fx = await createRuntimeFixture(t, { agyWorker: true });
  let cardSeq = 0;
  fx.feishu.sendApproval = async input => {
    fx.feishu.approvals.push(structuredClone(input));
    const n = ++cardSeq;
    return {
      kind: 'native_approval',
      requestId: input.request.id,
      cardId: `card-${n}`,
      messageId: `msg-${n}`,
      sequence: 0,
      uuid: `uuid-${n}`,
    };
  };
  await settleCoordinator(fx.loop, fx.codex);

  const approvalWorker = await dispatchTestWorker(fx.loop, 'Deploy change', {
    requestId: 'bridge-approval',
    openGroup: true,
    execution: fx.agyWorkerProfile,
  });
  const questionWorker = await dispatchTestWorker(fx.loop, 'Pick environment', {
    requestId: 'bridge-question',
    openGroup: true,
    execution: fx.agyWorkerProfile,
  });

  const appTurnId = fx.agy!.snapshot(approvalWorker.threadId!).turnId!;
  const qTurnId = fx.agy!.snapshot(questionWorker.threadId!).turnId!;
  const approvalReq: PendingRequest = {
    id: 'req-app-1',
    threadId: approvalWorker.threadId!,
    turnId: appTurnId,
    kind: 'approval',
    prompt: 'Allow deleting staging database?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'epoch-old',
  };
  const questionReq: PendingRequest = {
    id: 'req-q-1',
    threadId: questionWorker.threadId!,
    turnId: qTurnId,
    kind: 'question',
    prompt: 'Which target cluster should be used?',
    method: 'item/tool/requestUserInput',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'epoch-old',
  };
  fx.agy!.snapshot(approvalWorker.threadId!).requests = [approvalReq];
  fx.agy!.snapshot(questionWorker.threadId!).requests = [questionReq];
  await fx.loop.tick();

  const openCard = fx.loop.store.outbox.interruptCardForRequest(approvalReq.id, { actorId: approvalWorker.id });
  assert.ok(openCard?.cardId);
  assert.equal(openCard.status, 'pending');

  const receipt = await fx.loop.gracefulShutdown({ intent: 'restart', mode: 'immediate' });
  assert.ok(receipt.capturedActors?.includes(approvalWorker.id));
  assert.ok(receipt.capturedActors?.includes(questionWorker.id));

  const replacementAgy = new HeuristicReplayAgyFake();
  for (const [tid, snap] of fx.agy!.threads.entries()) {
    const cloned = structuredClone(snap);
    cloned.requests = [];
    cloned.status = 'completed';
    cloned.statusSource = 'replayed_heuristic';
    replacementAgy.threads.set(tid, cloned);
  }

  const restarted = new ControlPlaneRuntime(fx.config, {
    github: fx.github,
    feishu: fx.feishu,
    codex: new CodexFake(),
    agy: replacementAgy,
  });
  fx.setLoop(restarted);
  await restarted.recover();

  assert.equal(restarted.store.outbox.interruptCard(openCard.id)?.status, 'expired');
  const closedCard = fx.feishu.cardUpdates.find(u => u.cardId === openCard.cardId);
  assert.ok(closedCard);
  assert.equal(closedCard.closed, true);

  assert.equal(restarted.store.actors.task(approvalWorker.id).status, 'running');
  assert.equal(restarted.store.actors.task(questionWorker.id).status, 'running');
  const appStart = replacementAgy.starts.find(s => s.threadId === approvalWorker.threadId);
  const qStart = replacementAgy.starts.find(s => s.threadId === questionWorker.threadId);
  assert.ok(appStart);
  assert.ok(qStart);
  assert.equal(appStart.deliveryId, `planned-restart-approval:${receipt.restartId}:${approvalWorker.id}`);
  assert.equal(qStart.deliveryId, `planned-restart-approval:${receipt.restartId}:${questionWorker.id}`);
  const appText = appStart.input.filter(p => p.kind === 'text').map(p => p.text).join('\n');
  assert.match(appText, /Allow deleting staging database\?/);
  assert.match(appText, /NEVER assume/i);
  const qText = qStart.input.filter(p => p.kind === 'text').map(p => p.text).join('\n');
  assert.match(qText, /Which target cluster should be used\?/);
});

test('safety redline: processing approval across restart becomes uncertain and is never bridged or auto-approved', async t => {
  const fx = await createRuntimeFixture(t);
  await settleCoordinator(fx.loop, fx.codex);
  const worker = await dispatchTestWorker(fx.loop, 'Critical approval', { requestId: 'safety-app', openGroup: true });
  const turnId = fx.codex.snapshot(worker.threadId!).turnId!;
  const req: PendingRequest = {
    id: 'req-proc',
    threadId: worker.threadId!,
    turnId,
    kind: 'approval',
    prompt: 'Allow production write?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'fake-epoch',
  };
  fx.codex.snapshot(worker.threadId!).requests = [req];
  await fx.loop.tick();

  const approvalAction = {
    id: 'act-proc',
    taskId: worker.id,
    threadId: worker.threadId!,
    turnId,
    requestId: req.id,
    decision: 'approve' as const,
    chatId: worker.chatId!,
    senderId: 'ou_owner',
    epoch: req.connectionEpoch,
  };
  fx.loop.store.outbox.queueApproval(approvalAction);
  fx.loop.store.outbox.markApproval(fx.loop.store.outbox.approvalKey(approvalAction), 'processing');

  const receipt = await fx.loop.gracefulShutdown({ intent: 'restart', mode: 'immediate' });
  assert.ok(!receipt.capturedActors?.includes(worker.id), 'processing approval must NOT be captured into planned-restart.json');

  const replacement = new CodexFake();
  const snap = structuredClone(fx.codex.snapshot(worker.threadId!));
  snap.requests = [];
  snap.status = 'interrupted';
  replacement.threads.set(worker.threadId!, snap);

  const restarted = new ControlPlaneRuntime(fx.config, {
    github: fx.github,
    feishu: fx.feishu,
    codex: replacement,
  });
  fx.setLoop(restarted);
  await restarted.recover();

  assert.equal(replacement.approvals.length, 0);
  assert.equal(restarted.store.outbox.approvals(worker.id)[0]?.status, 'uncertain');
  assert.equal(replacement.starts.some(s => s.deliveryId.startsWith('planned-restart')), false);
});

test('genuine unplanned crash preserves uncertain mailbox lock and coerces AGY replayed_heuristic completed to bounded recovery', async t => {
  const fx = await createRuntimeFixture(t, { agyWorker: true, maxAttempts: 2, retryDelayMs: 1 });
  await settleCoordinator(fx.loop, fx.codex);

  const crashWorker = await dispatchTestWorker(fx.loop, 'Unplanned crash AGY', {
    requestId: 'unplanned-agy',
    openGroup: true,
    execution: fx.agyWorkerProfile,
  });
  const uncertainWorker = await dispatchTestWorker(fx.loop, 'Unplanned crash delivering', {
    requestId: 'unplanned-delivering',
    openGroup: true,
  });
  fx.codex.complete(uncertainWorker.threadId!, 'Done.');
  await fx.loop.tick();
  fx.loop.store.mailbox.receive(uncertainWorker.id, {
    id: 'unconfirmed-msg',
    chatId: uncertainWorker.chatId!,
    senderId: 'ou_owner',
    text: 'Do risky mutation',
    attachments: [],
    createdAt: Date.now(),
    chatType: 'group',
  });
  fx.loop.store.mailbox.markInput('unconfirmed-msg', 'delivering');

  await fx.loop.close();
  await assert.rejects(access(join(fx.root, PLANNED_RESTART_FILE)));

  const replacementAgy = new HeuristicReplayAgyFake();
  const agySnap = structuredClone(fx.agy!.snapshot(crashWorker.threadId!));
  agySnap.status = 'completed';
  agySnap.statusSource = 'replayed_heuristic';
  replacementAgy.threads.set(crashWorker.threadId!, agySnap);

  const replacementCodex = new CodexFake();
  const codexSnap = structuredClone(fx.codex.snapshot(uncertainWorker.threadId!));
  codexSnap.seenInputIds = [];
  replacementCodex.threads.set(uncertainWorker.threadId!, codexSnap);

  const restarted = new ControlPlaneRuntime(fx.config, {
    github: fx.github,
    feishu: fx.feishu,
    codex: replacementCodex,
    agy: replacementAgy,
  });
  fx.setLoop(restarted);

  await restarted.recover();

  assert.equal(restarted.store.mailbox.input(uncertainWorker.id, 'unconfirmed-msg')?.status, 'uncertain');
  assert.equal(replacementCodex.starts.length, 0);

  const firstPassTask = restarted.store.actors.task(crashWorker.id);
  assert.equal(firstPassTask.status, 'running');
  assert.equal(firstPassTask.executionStatus, 'unknown');
  assert.ok(firstPassTask.recovery.nextAttemptAt !== null);

  await delay(5);
  await restarted.tick();

  assert.equal(replacementAgy.starts.length, 1);
  assert.match(replacementAgy.starts[0]!.deliveryId, /^recovery:/);
});

test('startup recovery retries transient inspect and verifyGroup failures with exponential backoff before recovering planned restart, while failing immediately on uncertain thread op', async t => {
  const fx = await createRuntimeFixture(t, { maxAttempts: 3, retryDelayMs: 10 });
  const coordinatorId = await settleCoordinator(fx.loop, fx.codex);

  const worker = await dispatchTestWorker(fx.loop, 'Transient recovery', { requestId: 'transient-rec', openGroup: true });
  const uncertainThreadWorker = await fx.loop.projectAction(coordinatorId, {
    action: 'dispatch',
    execution: testExecution.worker,
    requestId: 'uncertain-thread-op',
    role: 'worker',
    prompt: 'Should fail immediately on uncertain thread',
  }) as { taskId: string };
  fx.loop.store.actors.beginOperation(`${uncertainThreadWorker.taskId}:thread`, uncertainThreadWorker.taskId, 'thread');
  fx.loop.store.actors.uncertainOperation(`${uncertainThreadWorker.taskId}:thread`, 'Lost createThread ack');

  const receipt = await fx.loop.gracefulShutdown({ intent: 'restart', mode: 'immediate' });
  assert.ok(receipt.capturedActors?.includes(worker.id));

  const replacement = new CodexFake();
  const snap = structuredClone(fx.codex.snapshot(worker.threadId!));
  snap.status = 'interrupted';
  replacement.threads.set(worker.threadId!, snap);

  let verifyFailures = 1;
  const origVerify = fx.feishu.verifyGroup.bind(fx.feishu);
  fx.feishu.verifyGroup = async chatId => {
    if (chatId === worker.chatId && verifyFailures > 0) {
      verifyFailures--;
      throw new Error('Feishu verifyGroup transient timeout');
    }
    return origVerify(chatId);
  };

  let inspectFailures = 1;
  const origInspect = replacement.inspect.bind(replacement);
  replacement.inspect = async (...args) => {
    if (args[0] === worker.threadId && inspectFailures > 0) {
      inspectFailures--;
      throw new Error('Executor inspect transient failure');
    }
    return origInspect(...args);
  };

  const restarted = new ControlPlaneRuntime(fx.config, {
    github: fx.github,
    feishu: fx.feishu,
    codex: replacement,
  });
  fx.setLoop(restarted);

  const beforeRecover = Date.now();
  await restarted.recover();
  const afterRecover = restarted.store.actors.task(worker.id);
  assert.notEqual(afterRecover.status, 'failed');
  assert.ok(afterRecover.recovery.nextAttemptAt !== null);
  assert.ok(afterRecover.recovery.nextAttemptAt >= beforeRecover + 10);
  await access(join(fx.root, PLANNED_RESTART_FILE));

  assert.equal(restarted.store.actors.task(uncertainThreadWorker.taskId).status, 'failed');

  await delay(25);
  const beforeFirstRetry = Date.now();
  await restarted.tick();
  const afterFirstRetry = restarted.store.actors.task(worker.id);
  assert.notEqual(afterFirstRetry.status, 'failed');
  assert.equal(afterFirstRetry.recovery.attempts, 1);
  assert.ok(afterFirstRetry.recovery.nextAttemptAt !== null);
  const scheduledSecondBackoff = afterFirstRetry.recovery.nextAttemptAt - beforeFirstRetry;
  assert.ok(scheduledSecondBackoff >= 18, `Expected exponential backoff (~20ms), got scheduled ${scheduledSecondBackoff}ms`);

  await delay(30);
  await restarted.tick();
  assert.equal(restarted.store.actors.task(worker.id).status, 'running');
  assert.equal(replacement.starts.length, 1);
  assert.equal(replacement.starts[0]?.deliveryId, `planned-restart:${receipt.restartId}:${worker.id}`);
  await assert.rejects(access(join(fx.root, PLANNED_RESTART_FILE)));
});

test('PlannedRestartStore deletes corrupt or expired snapshots and runtime-control.json respects PID ownership', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-pr-store-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const diagnostics: string[] = [];
  const store = new PlannedRestartStore(root, note => diagnostics.push(note));

  await writeFile(join(root, PLANNED_RESTART_FILE), '{not-valid-json', 'utf8');
  assert.equal(await store.load(), null);
  assert.ok(diagnostics.some(d => /corrupt/i.test(d)));
  await assert.rejects(access(join(root, PLANNED_RESTART_FILE)));

  await writeFile(join(root, PLANNED_RESTART_FILE), JSON.stringify({
    version: 1,
    restartId: 'r-expired',
    mode: 'immediate',
    requestedAt: 1_000,
    capturedAt: 1_000,
    expiresAt: 2_000,
    pid: process.pid,
    actors: {},
  }), 'utf8');
  assert.equal(await store.load(5_000), null);
  assert.ok(diagnostics.some(d => /expired/i.test(d)));
  await assert.rejects(access(join(root, PLANNED_RESTART_FILE)));

  await writeRuntimeControlFile(root, {
    version: 1,
    pid: process.pid + 99999,
    port: 8787,
    url: 'http://127.0.0.1:8787',
    token: 'tok-other',
    startedAt: new Date().toISOString(),
  });
  assert.equal(await removeRuntimeControlFileIfOwned(root, process.pid), false);
  await access(join(root, RUNTIME_CONTROL_FILE));

  await writeRuntimeControlFile(root, {
    version: 1,
    pid: process.pid,
    port: 8787,
    url: 'http://127.0.0.1:8787',
    token: 'tok-own',
    startedAt: new Date().toISOString(),
  });
  assert.equal(await removeRuntimeControlFileIfOwned(root, process.pid), true);
  await assert.rejects(access(join(root, RUNTIME_CONTROL_FILE)));
});

test('HTTP /api/v1/runtime/lifecycle and /api/v1/runtime/shutdown enforce LoopbackCsrfGuard and trigger graceful shutdown', async t => {
  const fx = await createRuntimeFixture(t);
  await settleCoordinator(fx.loop, fx.codex);
  const worker = await dispatchTestWorker(fx.loop, 'HTTP shutdown target', { requestId: 'http-sd', openGroup: true });

  const token = 'test-control-token-'.padEnd(64, 'a');
  const guard = new LoopbackCsrfGuard(token);
  let shutdownWork: Promise<unknown> | null = null;
  const dashboard = await startDashboard({
    execution: fx.loop.execution,
    commands: fx.loop.commandPort(),
    authGuard: guard,
    dataDir: fx.root,
    host: '0.0.0.0',
    port: 0,
    runtimeControl: {
      getLifecycle: () => fx.loop.lifecycleSnapshot(),
      requestShutdown: async options => {
        const receipt = fx.loop.reserveShutdown(options);
        if (!receipt.alreadyStopping) {
          shutdownWork = new Promise(done => {
            setImmediate(() => {
              void fx.loop.gracefulShutdown(options).finally(() => done(undefined));
            });
          });
        }
        return receipt;
      },
    },
  });

  try {
    const port = new URL(dashboard.url).port;

    const noToken = await fetch(`${dashboard.url}/api/v1/runtime/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    await noToken.text();
    assert.equal(noToken.status, 403);

    const wrongToken = await fetch(`${dashboard.url}/api/v1/runtime/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentloop-token': 'bad' },
      body: '{}',
    });
    await wrongToken.text();
    assert.equal(wrongToken.status, 403);

    const crossSite = await fetch(`${dashboard.url}/api/v1/runtime/shutdown`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentloop-token': token, 'sec-fetch-site': 'cross-site' },
      body: '{}',
    });
    await crossSite.text();
    assert.equal(crossSite.status, 403);

    const remoteHost = await sendRawHttp(`${dashboard.url}/api/v1/runtime/shutdown`, {
      method: 'POST',
      headers: { host: `0.0.0.0:${port}`, 'content-type': 'application/json', 'x-agentloop-token': token },
      body: '{}',
    });
    assert.equal(remoteHost.status, 403);

    const lifeRes = await fetch(`${dashboard.url}/api/v1/runtime/lifecycle`);
    assert.equal(lifeRes.status, 200);
    const life = await lifeRes.json() as { pid: number; activeRunningCount: number; shutdown: unknown };
    assert.equal(life.pid, process.pid);
    assert.equal(life.activeRunningCount, 1);
    assert.equal(life.shutdown, null);

    const sdRes = await fetch(`${dashboard.url}/api/v1/runtime/shutdown`, {
      method: 'POST',
      headers: { 'x-agentloop-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ intent: 'restart', mode: 'immediate', reason: 'test-update' }),
    });
    assert.equal(sdRes.status, 202);
    const receipt = await sdRes.json() as { accepted: boolean; alreadyStopping: boolean; intent: string; mode: string; phase: string; restartId: string | null };
    assert.equal(receipt.accepted, true);
    assert.equal(receipt.alreadyStopping, false);
    assert.equal(receipt.intent, 'restart');
    assert.equal(receipt.mode, 'immediate');
    assert.equal(receipt.phase, 'draining_critical');
    assert.ok(receipt.restartId);

    await shutdownWork;
    assert.equal(fx.loop.lifecycleSnapshot().phase, 'stopped');
    assert.equal(fx.loop.lifecycleSnapshot().activeRunningCount, 0);
    const savedSnapshot = JSON.parse(await readFile(join(fx.root, PLANNED_RESTART_FILE), 'utf8'));
    assert.equal(savedSnapshot.restartId, receipt.restartId);
    assert.ok(savedSnapshot.actors[worker.id]);
  } finally {
    await dashboard.close();
  }
});

test('CLI run writes runtime-control.json and cleanly handles HTTP graceful restart shutdown', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-cli-control-'));
  const srv = createServer();
  await new Promise<void>(done => srv.listen(0, '127.0.0.1', done));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== 'string');
  const port = addr.port;
  await new Promise<void>((done, reject) => srv.close(err => err ? reject(err) : done()));

  await writeFile(join(root, 'config.json'), JSON.stringify({
    execution: {
      coordinator: { backend: 'codex', model: 'test-coordinator', reasoningEffort: 'high' },
      worker: { backend: 'codex', model: 'test-worker', reasoningEffort: 'xhigh' },
      backends: { codex: { executable: 'unavailable-codex', approvalPolicy: 'on-request', sandbox: 'workspace-write', requestTimeoutMs: 30_000 } },
    },
    dataDir: './data',
    github: { tokenEnv: 'UNSET_GH' },
    dashboard: { port },
    executionPollMs: 50,
    feishu: { appIdEnv: 'FIX_APP', appSecretEnv: 'FIX_SECRET', userOpenId: 'ou_fixture' },
  }));

  const sdk = `
    export const Domain = { Feishu: 'fixture' };
    export const LoggerLevel = { error: 0 };
    export const defaultHttpInstance = { request() { throw new Error('Unexpected'); } };
    export class Client {}
    export class EventDispatcher { register() { return this; } }
    export class WSClient {
      constructor(options) { this.options = options; }
      async start() { this.options.onReady(); }
      close() {}
    }
  `;
  const hook = join(root, 'hook.mjs');
  await writeFile(hook, `import { registerHooks } from 'node:module';
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === '@larksuiteoapi/node-sdk') return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(sdk)}`)}, shortCircuit: true };
      return nextResolve(specifier, context);
    } });`);

  const child = spawn(
    process.execPath,
    [
      '--no-warnings=ExperimentalWarning',
      '--import', pathToFileURL(resolve('node_modules/tsx/dist/loader.mjs')).href,
      '--import', pathToFileURL(hook).href,
      resolve('src/cli.ts'),
      'run',
      '--config', 'config.json',
    ],
    {
      cwd: root,
      env: { ...process.env, FIX_APP: 'app', FIX_SECRET: 'sec' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => done({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    await rm(root, { recursive: true, force: true });
  });

  const deadline = Date.now() + 10_000;
  while (!stdout.trimEnd().endsWith('}') && Date.now() < deadline) {
    assert.equal(child.exitCode, null, stderr);
    await delay(20);
  }
  assert.ok(stdout.trimEnd().endsWith('}'), `Expected started output, got: ${stdout} / ${stderr}`);

  const controlRaw = await readFile(join(root, 'data', RUNTIME_CONTROL_FILE), 'utf8');
  const control = JSON.parse(controlRaw) as { version: number; pid: number; port: number; url: string; token: string };
  assert.equal(control.version, 1);
  assert.equal(control.pid, child.pid);
  assert.equal(control.port, port);

  const sdRes = await fetch(`${control.url}/api/v1/runtime/shutdown`, {
    method: 'POST',
    headers: { 'x-agentloop-token': control.token },
  });
  assert.equal(sdRes.status, 202);
  const exitResult = await exited;
  assert.deepEqual(exitResult, { code: 0, signal: null });
  assert.equal(stderr, '');
  await assert.rejects(access(join(root, 'data', RUNTIME_CONTROL_FILE)));
});
