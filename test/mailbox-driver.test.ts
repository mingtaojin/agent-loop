import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { IncomingMessage, PendingRequest } from '../src/domain.js';
import type { ExecutionCapabilities } from '../src/execution.js';
import { dispatchWorker, tickWithCoordinator } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

const execFileAsync = promisify(execFile);

class NonSteeringAgyFake extends CodexFake {
  readonly capabilities: ExecutionCapabilities = {
    backend: 'agy',
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: true,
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

async function createFixture(t: TestContext, options: { agyWorker?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-mailbox-'));
  const agyWorkerProfile = { backend: 'agy' as const, model: 'MODEL_PLACEHOLDER_M37', reasoningEffort: 'high' as const };
  const config = configSchema.parse({
    execution: options.agyWorker
      ? { coordinator: testExecution.coordinator, worker: [testExecution.worker, agyWorkerProfile] }
      : testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'mb', name: 'Mailbox fixture', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agy = options.agyWorker ? new NonSteeringAgyFake() : undefined;
  const loop = new ControlPlaneRuntime(config, agy ? { github, feishu, codex, agy } : { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  const message = (id: string, chatId: string, text: string, attachments: IncomingMessage['attachments'] = []): IncomingMessage => ({
    id,
    chatId,
    chatType: 'group',
    senderId: 'owner',
    text,
    attachments,
    createdAt: Date.now(),
  });
  return { root, config, github, feishu, codex, agy, agyWorkerProfile, loop, message };
}

test('uncertain delivery blocks later inputs until inspect confirms or operator calls release_uncertain', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Initial prompt', { requestId: 'mb-w1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  fx.codex.complete(worker.threadId, 'First turn done.');
  await fx.loop.tick();

  const startsBefore = fx.codex.starts.length;
  const originalStartTurn = fx.codex.startTurn.bind(fx.codex);
  let dropNext = true;
  fx.codex.startTurn = async input => {
    if (dropNext) {
      dropNext = false;
      throw new Error('Transport timeout before broker confirmation');
    }
    return originalStartTurn(input);
  };
  await fx.loop.workbench.sendWorkerMessage({
    taskId: worker.id,
    text: 'Potentially lost follow-up',
    idempotencyKey: 'msg-uncertain',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:msg-uncertain')?.status, 'uncertain');

  await fx.loop.workbench.sendWorkerMessage({
    taskId: worker.id,
    text: 'Queued behind barrier',
    idempotencyKey: 'msg-later',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:msg-uncertain')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:msg-later')?.status, 'pending');
  assert.equal(fx.codex.starts.length, startsBefore);

  await fx.loop.control(worker.id, 'release_uncertain');

  const released = fx.loop.store.mailbox.input(worker.id, 'dashboard:msg-uncertain');
  assert.equal(released?.status, 'dropped');
  assert.match(released?.error ?? '', /Operator released uncertain delivery barrier/);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:msg-later')?.status, 'delivered');
  assert.equal(fx.codex.starts.length, startsBefore + 1);
  assert.equal(fx.codex.starts.at(-1)?.deliveryId, 'dashboard:msg-later');
});

test('Codex steer TurnChangedError race falls back to startTurn without dropping input', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Long running task', { requestId: 'mb-w2' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  assert.equal(fx.codex.snapshot(worker.threadId).status, 'running');

  const startsBefore = fx.codex.starts.length;
  fx.codex.raceOnSteer = true;
  await fx.loop.workbench.sendWorkerMessage({
    taskId: worker.id,
    text: 'Mid-turn clarification',
    idempotencyKey: 'msg-race',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:msg-race')?.status, 'delivered');
  assert.equal(fx.codex.starts.length, startsBefore + 1);
  assert.equal(fx.codex.starts.at(-1)?.deliveryId, 'dashboard:msg-race');
});

test('AGY backend without mid-turn steer queues pending input during active turn and starts turn on turn_end', async t => {
  const fx = await createFixture(t, { agyWorker: true });
  await fx.loop.projects.ensure();
  await fx.loop.tick();
  const coordinatorId = fx.loop.store.projects.project('mb')!.coordinatorTaskId;
  const receipt = await fx.loop.projectCall(coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'agy-dispatch-1',
      title: 'Run on AGY',
      prompt: 'Run on AGY.',
      execution: fx.agyWorkerProfile,
      newTask: { title: 'Run on AGY', source: { kind: 'manual' } },
    },
  }) as { taskId: string };
  await fx.loop.lanes.drain();
  await tickWithCoordinator(fx.loop);

  const worker = fx.loop.store.actors.task(receipt.taskId);
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  assert.ok(fx.agy);
  assert.equal(fx.agy.starts.length, 1);
  assert.equal(fx.agy.snapshot(worker.threadId).status, 'running');

  await fx.loop.workbench.sendWorkerMessage({
    taskId: worker.id,
    text: 'Wait for turn_end',
    idempotencyKey: 'agy-queued',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.agy.steers.length, 0);
  assert.equal(fx.agy.starts.length, 1);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:agy-queued')?.status, 'pending');

  const turnId = fx.agy.snapshot(worker.threadId).turnId!;
  fx.agy.complete(worker.threadId, 'AGY turn 1 done.');
  fx.agy.onEvent?.({
    threadId: worker.threadId,
    turnId,
    itemId: null,
    kind: 'turn_end',
    label: '完成',
    text: '',
    createdAt: Date.now(),
  });
  await fx.loop.lanes.drain();

  assert.equal(fx.agy.steers.length, 0);
  assert.equal(fx.agy.starts.length, 2);
  assert.equal(fx.agy.starts[1]?.deliveryId, 'dashboard:agy-queued');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:agy-queued')?.status, 'delivered');
});

test('coordinator project group attachment download writes relational mailbox_attachments row and supports explicit retry after failure', async t => {
  const fx = await createFixture(t);
  await fx.loop.projects.ensure();
  await fx.loop.tick();
  const coordinatorId = fx.loop.store.projects.project('mb')!.coordinatorTaskId;
  const coordinator = fx.loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId);
  assert.ok(coordinator.chatId);
  fx.codex.complete(coordinator.threadId, 'Ready for file.');
  await fx.loop.tick();

  fx.feishu.resources.set('file-key-1', new TextEncoder().encode('stacktrace line 1\n'));
  fx.feishu.downloadFailures.add('file-key-1');

  await fx.loop.receive(fx.message('msg-file', coordinator.chatId, 'Check attached log', [
    { key: 'file-key-1', name: 'crash.log', kind: 'file' },
  ]));
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(coordinator.id, 'msg-file')?.status, 'failed');
  assert.equal(fx.loop.store.mailbox.attachmentDownload('msg-file', 'file-key-1'), null);

  fx.feishu.downloadFailures.delete('file-key-1');
  await fx.loop.retryAttachment(coordinator.id, 'msg-file');

  assert.equal(fx.loop.store.mailbox.input(coordinator.id, 'msg-file')?.status, 'delivered');
  const saved = fx.loop.store.mailbox.attachmentDownload('msg-file', 'file-key-1');
  assert.ok(saved);
  assert.equal(saved.size, 'stacktrace line 1\n'.length);
  assert.match(saved.path, /\.log$/);
  const metaTables = fx.loop.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").all();
  assert.equal(metaTables.length, 0);
});

test('worker native question is answered via dashboard direct message without any Feishu group', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Ask a native question', { requestId: 'mb-q-1' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  const turnId = fx.codex.snapshot(worker.threadId).turnId!;

  const question: PendingRequest = {
    id: 'mb-question-1',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'question',
    prompt: 'Select target environment?',
    method: 'item/tool/requestUserInput',
    payload: { questions: [{ id: 'env', question: 'Select target environment?' }] },
    isBlocking: true,
  };
  fx.codex.snapshot(worker.threadId).requests = [question];
  await fx.loop.tick();

  await fx.loop.workbench.sendWorkerMessage({
    taskId: worker.id,
    text: 'staging',
    idempotencyKey: 'mb-q-reply-1',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await fx.loop.lanes.drain();
  await fx.loop.tick();

  assert.equal(fx.codex.replies.length, 1);
  assert.equal(fx.codex.replies[0]?.request.id, 'mb-question-1');
  assert.equal(fx.codex.replies[0]?.text, 'staging');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'dashboard:mb-q-reply-1')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(worker.id).chatId, null);
});

test('release_uncertain leaves failed actor untouched when no uncertain input exists and restores held inputs when releasing a barrier', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Barrier edge cases', { requestId: 'mb-w5' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);
  fx.codex.complete(worker.threadId, 'Done.');
  await fx.loop.tick();

  const failedActor = fx.loop.store.actors.task(worker.id);
  failedActor.status = 'failed';
  failedActor.reason = 'Directory mismatch';
  fx.loop.store.actors.saveTask(failedActor);

  await fx.loop.control(worker.id, 'release_uncertain');
  const stillFailed = fx.loop.store.actors.task(worker.id);
  assert.equal(stillFailed.status, 'failed');
  assert.equal(stillFailed.reason, 'Directory mismatch');

  fx.loop.store.mailbox.receive(worker.id, fx.message('msg-barrier', '', 'Stuck input'));
  fx.loop.store.mailbox.markInput('msg-barrier', 'uncertain', 'Lost transport ack');
  fx.loop.store.mailbox.receive(worker.id, fx.message('msg-held', '', 'Held follow-up'));
  fx.loop.store.mailbox.markInput('msg-held', 'held');

  await fx.loop.control(worker.id, 'release_uncertain');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-barrier')?.status, 'dropped');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-held')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(worker.id).status, 'running');
});

test('CLI release-uncertain drops uncertain barrier, restores held inputs, and requires --task-id while offline', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'CLI release barrier', { requestId: 'mb-w6' });
  assert.equal(worker.chatId, null);
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-uncertain', '', 'Blocked'));
  fx.loop.store.mailbox.markInput('cli-uncertain', 'uncertain', 'Timed out');
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-held', '', 'Waiting'));
  fx.loop.store.mailbox.markInput('cli-held', 'held');
  const broken = fx.loop.store.actors.task(worker.id);
  broken.status = 'failed';
  broken.executionStatus = 'unknown';
  fx.loop.store.actors.saveTask(broken);

  const configPath = join(fx.root, 'cli-config.json');
  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    dataDir: fx.root,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'mb', name: 'Mailbox fixture', directory: fx.root, repositories: [] }],
  }));

  await fx.loop.close();

  const tsxBin = resolve('node_modules/.bin/tsx');
  const cliEntry = resolve('src/cli.ts');

  await assert.rejects(
    () => execFileAsync(tsxBin, [cliEntry, 'release-uncertain', '--config', configPath]),
    /release-uncertain 需要提供 --task-id/,
  );

  const { stdout } = await execFileAsync(tsxBin, [
    cliEntry,
    'release-uncertain',
    '--config',
    configPath,
    '--task-id',
    worker.id,
    '--reason',
    'Verified externally skipped',
  ]);
  const receipt = JSON.parse(stdout) as {
    taskId: string;
    releasedCount: number;
    resumedHeldCount: number;
    status: string;
    executionStatus: string;
    reason: string;
  };
  assert.equal(receipt.taskId, worker.id);
  assert.equal(receipt.releasedCount, 1);
  assert.equal(receipt.resumedHeldCount, 1);
  assert.equal(receipt.status, 'idle');
  assert.equal(receipt.executionStatus, 'idle');
  assert.equal(receipt.reason, 'Verified externally skipped');
});

test('CLI pause, resume, and retry-attachment complete offline operator control workflow', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'CLI operator controls', { requestId: 'mb-w7' });
  assert.equal(worker.chatId, null);
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-pending', '', 'Hold me while paused'));
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-failed-att', '', 'Retry failed attachment'));
  fx.loop.store.mailbox.markInput('cli-failed-att', 'failed', 'Download interrupted');

  const configPath = join(fx.root, 'cli-ops-config.json');
  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    dataDir: fx.root,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'mb', name: 'Mailbox fixture', directory: fx.root, repositories: [] }],
  }));
  await fx.loop.close();

  const tsxBin = resolve('node_modules/.bin/tsx');
  const cliEntry = resolve('src/cli.ts');

  const paused = JSON.parse((await execFileAsync(tsxBin, [cliEntry, 'pause', '--config', configPath, '--task-id', worker.id, '--reason', 'Maintenance window'])).stdout) as {
    status: string; heldInputs: number; reason: string;
  };
  assert.equal(paused.status, 'paused');
  assert.equal(paused.heldInputs, 1);
  assert.equal(paused.reason, 'Maintenance window');

  const resumed = JSON.parse((await execFileAsync(tsxBin, [cliEntry, 'resume', '--config', configPath, '--task-id', worker.id])).stdout) as {
    previousStatus: string; status: string; resumedInputs: number;
  };
  assert.equal(resumed.previousStatus, 'paused');
  assert.equal(resumed.status, 'idle');
  assert.equal(resumed.resumedInputs, 1);

  const retried = JSON.parse((await execFileAsync(tsxBin, [cliEntry, 'retry-attachment', '--config', configPath, '--task-id', worker.id, '--input-id', 'cli-failed-att'])).stdout) as {
    taskId: string; inputId: string; status: string;
  };
  assert.equal(retried.taskId, worker.id);
  assert.equal(retried.inputId, 'cli-failed-att');
  assert.equal(retried.status, 'pending');
});

test('reconciler sweepBatch rotates urgent and worker running actors fairly without starvation', async t => {
  const fx = await createFixture(t);
  const workers = [];
  for (let i = 0; i < 6; i++) {
    workers.push(await dispatchWorker(fx.loop, `Fairness worker ${i}`, { requestId: `fair-w-${i}` }));
  }
  for (let i = 0; i < 4; i++) {
    const w = workers[i]!;
    fx.loop.store.mailbox.receive(w.id, fx.message(`urgent-msg-${i}`, '', `Urgent ${i}`));
    fx.loop.store.mailbox.markInput(`urgent-msg-${i}`, 'uncertain', 'Keep urgent');
  }
  const observedThreads = new Set<string>();
  const origActivity = fx.codex.activity.bind(fx.codex);
  const origInspect = fx.codex.inspect.bind(fx.codex);
  fx.codex.activity = async (...args) => { observedThreads.add(args[0]); return origActivity(...args); };
  fx.codex.inspect = async (...args) => { observedThreads.add(args[0]); return origInspect(...args); };

  for (let tick = 0; tick < 4; tick++) {
    await fx.loop.tick();
  }
  for (const w of workers) {
    assert.ok(w.threadId && observedThreads.has(w.threadId), `Worker ${w.id} must not starve in sweepBatch`);
  }
});
