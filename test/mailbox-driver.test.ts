import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { IncomingMessage } from '../src/domain.js';
import type { ExecutionCapabilities } from '../src/execution.js';
import { dispatchWorker, tickWithCoordinator } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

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
