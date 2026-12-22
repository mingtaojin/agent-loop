import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { IncomingMessage } from '../src/domain.js';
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
  const worker = await dispatchWorker(fx.loop, 'Initial prompt', { requestId: 'mb-w1', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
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
  await fx.loop.receive(fx.message('msg-uncertain', worker.chatId, 'Potentially lost follow-up'));
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-uncertain')?.status, 'uncertain');

  await fx.loop.receive(fx.message('msg-later', worker.chatId, 'Queued behind barrier'));
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-uncertain')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-later')?.status, 'pending');
  assert.equal(fx.codex.starts.length, startsBefore);

  await fx.loop.control(worker.id, 'release_uncertain');

  const released = fx.loop.store.mailbox.input(worker.id, 'msg-uncertain');
  assert.equal(released?.status, 'dropped');
  assert.match(released?.error ?? '', /Operator released uncertain delivery barrier/);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-later')?.status, 'delivered');
  assert.equal(fx.codex.starts.length, startsBefore + 1);
  assert.equal(fx.codex.starts.at(-1)?.deliveryId, 'msg-later');
});

test('Codex steer TurnChangedError race falls back to startTurn without dropping input', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Long running task', { requestId: 'mb-w2', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  assert.equal(fx.codex.snapshot(worker.threadId).status, 'running');

  const startsBefore = fx.codex.starts.length;
  fx.codex.raceOnSteer = true;
  await fx.loop.receive(fx.message('msg-race', worker.chatId, 'Mid-turn clarification'));
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-race')?.status, 'delivered');
  assert.equal(fx.codex.starts.length, startsBefore + 1);
  assert.equal(fx.codex.starts.at(-1)?.deliveryId, 'msg-race');
});

test('AGY backend without mid-turn steer queues pending input during active turn and starts turn on turn_end', async t => {
  const fx = await createFixture(t, { agyWorker: true });
  await fx.loop.projects.ensure();
  await fx.loop.tick();
  const coordinatorId = fx.loop.store.projects.project('mb')!.coordinatorTaskId;
  const receipt = await fx.loop.projectAction(coordinatorId, {
    action: 'dispatch',
    requestId: 'agy-dispatch-1',
    role: 'worker',
    prompt: 'Run on AGY.',
    execution: fx.agyWorkerProfile,
  }) as { taskId: string };
  await fx.loop.projectAction(coordinatorId, {
    action: 'open_group',
    requestId: 'agy-group-1',
    taskId: receipt.taskId,
  });
  await tickWithCoordinator(fx.loop);

  const worker = fx.loop.store.actors.task(receipt.taskId);
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  assert.ok(fx.agy);
  assert.equal(fx.agy.starts.length, 1);
  assert.equal(fx.agy.snapshot(worker.threadId).status, 'running');

  await fx.loop.receive(fx.message('agy-queued', worker.chatId, 'Wait for turn_end'));
  await fx.loop.tick();

  assert.equal(fx.agy.steers.length, 0);
  assert.equal(fx.agy.starts.length, 1);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'agy-queued')?.status, 'pending');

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
  assert.equal(fx.agy.starts[1]?.deliveryId, 'agy-queued');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'agy-queued')?.status, 'delivered');
});

test('non-steering AGY backend batches queued inputs within limits and reconciles lost-ack batches cleanly', async t => {
  const fx = await createFixture(t, { agyWorker: true });
  await fx.loop.projects.ensure();
  await fx.loop.tick();
  const coordinatorId = fx.loop.store.projects.project('mb')!.coordinatorTaskId;
  const receipt = await fx.loop.projectAction(coordinatorId, {
    action: 'dispatch',
    requestId: 'agy-batch-dispatch',
    role: 'worker',
    prompt: 'Run batch test on AGY.',
    execution: fx.agyWorkerProfile,
  }) as { taskId: string };
  await fx.loop.projectAction(coordinatorId, {
    action: 'open_group',
    requestId: 'agy-batch-group',
    taskId: receipt.taskId,
  });
  await tickWithCoordinator(fx.loop);

  const worker = fx.loop.store.actors.task(receipt.taskId);
  assert.ok(worker.threadId && worker.chatId && fx.agy);
  assert.equal(fx.agy.starts.length, 1);

  await fx.loop.receive(fx.message('b1', worker.chatId, 'First queued note'));
  await fx.loop.receive(fx.message('b2', worker.chatId, 'Second queued note'));
  await fx.loop.receive(fx.message('b3', worker.chatId, 'Third queued note'));
  await fx.loop.receive(fx.message('b4-huge', worker.chatId, 'x'.repeat(24_000)));
  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, 1);
  fx.agy.complete(worker.threadId, 'Turn 1 done.');
  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, 2);
  const batched = fx.agy.starts[1]!;
  assert.equal(batched.deliveryId, 'b1');
  assert.deepEqual(batched.additionalDeliveryIds, ['b2', 'b3']);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'b1')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'b2')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'b3')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'b4-huge')?.status, 'pending');

  fx.agy.complete(worker.threadId, 'Turn 2 done.');
  await fx.loop.tick();
  assert.equal(fx.agy.starts.length, 3);
  assert.equal(fx.agy.starts[2]?.deliveryId, 'b4-huge');
  assert.equal(fx.agy.starts[2]?.additionalDeliveryIds, undefined);

  await fx.loop.receive(fx.message('u1', worker.chatId, 'Lost ack 1'));
  await fx.loop.receive(fx.message('u2', worker.chatId, 'Lost ack 2'));
  fx.agy.loseInputAck = true;
  fx.agy.complete(worker.threadId, 'Turn 3 done.');
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'u1')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'u2')?.status, 'uncertain');

  await fx.loop.tick();
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'u1')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'u2')?.status, 'delivered');
});

test('attachment download writes relational mailbox_attachments row and supports explicit retry after failure', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Inspect uploaded evidence', { requestId: 'mb-w4', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
  fx.codex.complete(worker.threadId, 'Ready for file.');
  await fx.loop.tick();

  fx.feishu.resources.set('file-key-1', new TextEncoder().encode('stacktrace line 1\n'));
  fx.feishu.downloadFailures.add('file-key-1');

  await fx.loop.receive(fx.message('msg-file', worker.chatId, 'Check attached log', [
    { key: 'file-key-1', name: 'crash.log', kind: 'file' },
  ]));
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-file')?.status, 'failed');
  assert.equal(fx.loop.store.mailbox.attachmentDownload('msg-file', 'file-key-1'), null);

  fx.feishu.downloadFailures.delete('file-key-1');
  await fx.loop.retryAttachment(worker.id, 'msg-file');

  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-file')?.status, 'delivered');
  const saved = fx.loop.store.mailbox.attachmentDownload('msg-file', 'file-key-1');
  assert.ok(saved);
  assert.equal(saved.size, 'stacktrace line 1\n'.length);
  assert.match(saved.path, /\.log$/);
  const metaTables = fx.loop.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").all();
  assert.equal(metaTables.length, 0);
});

test('release_uncertain leaves failed actor untouched when no uncertain input exists and restores held inputs when releasing a barrier', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'Barrier edge cases', { requestId: 'mb-w5', openGroup: true });
  assert.ok(worker.threadId);
  assert.ok(worker.chatId);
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

  fx.loop.store.mailbox.receive(worker.id, fx.message('msg-barrier', worker.chatId, 'Stuck input'));
  fx.loop.store.mailbox.markInput('msg-barrier', 'uncertain', 'Lost transport ack');
  fx.loop.store.mailbox.receive(worker.id, fx.message('msg-held', worker.chatId, 'Held follow-up'));
  fx.loop.store.mailbox.markInput('msg-held', 'held');

  await fx.loop.control(worker.id, 'release_uncertain');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-barrier')?.status, 'dropped');
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'msg-held')?.status, 'delivered');
  assert.equal(fx.loop.store.actors.task(worker.id).status, 'running');
});

test('CLI release-uncertain drops uncertain barrier, restores held inputs, and requires --task-id while offline', async t => {
  const fx = await createFixture(t);
  const worker = await dispatchWorker(fx.loop, 'CLI release barrier', { requestId: 'mb-w6', openGroup: true });
  assert.ok(worker.chatId);
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-uncertain', worker.chatId, 'Blocked'));
  fx.loop.store.mailbox.markInput('cli-uncertain', 'uncertain', 'Timed out');
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-held', worker.chatId, 'Waiting'));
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

  const tsxCli = resolve('node_modules/tsx/dist/cli.mjs');
  const cliEntry = resolve('src/cli.ts');

  await assert.rejects(
    () => execFileAsync(process.execPath, [tsxCli, cliEntry, 'release-uncertain', '--config', configPath]),
    /release-uncertain 需要提供 --task-id/,
  );

  const { stdout } = await execFileAsync(process.execPath, [
    tsxCli,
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
  const worker = await dispatchWorker(fx.loop, 'CLI operator controls', { requestId: 'mb-w7', openGroup: true });
  assert.ok(worker.chatId);
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-pending', worker.chatId, 'Hold me while paused'));
  fx.loop.store.mailbox.receive(worker.id, fx.message('cli-failed-att', worker.chatId, 'Retry failed attachment'));
  fx.loop.store.mailbox.markInput('cli-failed-att', 'failed', 'Download interrupted');

  const configPath = join(fx.root, 'cli-ops-config.json');
  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    dataDir: fx.root,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'mb', name: 'Mailbox fixture', directory: fx.root, repositories: [] }],
  }));
  await fx.loop.close();

  const tsxCli = resolve('node_modules/tsx/dist/cli.mjs');
  const cliEntry = resolve('src/cli.ts');

  const paused = JSON.parse((await execFileAsync(process.execPath, [tsxCli, cliEntry, 'pause', '--config', configPath, '--task-id', worker.id, '--reason', 'Maintenance window'])).stdout) as {
    status: string; heldInputs: number; reason: string;
  };
  assert.equal(paused.status, 'paused');
  assert.equal(paused.heldInputs, 1);
  assert.equal(paused.reason, 'Maintenance window');

  const resumed = JSON.parse((await execFileAsync(process.execPath, [tsxCli, cliEntry, 'resume', '--config', configPath, '--task-id', worker.id])).stdout) as {
    previousStatus: string; status: string; resumedInputs: number;
  };
  assert.equal(resumed.previousStatus, 'paused');
  assert.equal(resumed.status, 'idle');
  assert.equal(resumed.resumedInputs, 1);

  const retried = JSON.parse((await execFileAsync(process.execPath, [tsxCli, cliEntry, 'retry-attachment', '--config', configPath, '--task-id', worker.id, '--input-id', 'cli-failed-att'])).stdout) as {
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
    workers.push(await dispatchWorker(fx.loop, `Fairness worker ${i}`, { requestId: `fair-w-${i}`, openGroup: true }));
  }
  for (let i = 0; i < 4; i++) {
    const w = workers[i]!;
    fx.loop.store.mailbox.receive(w.id, fx.message(`urgent-msg-${i}`, w.chatId!, `Urgent ${i}`));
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
