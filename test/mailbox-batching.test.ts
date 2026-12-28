import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { extractDeliveryIdsFromText, reconcileReplayedUpdates } from '../src/adapters/agy.js';
import { configSchema, ExecutionConfigWatcher, loadConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { IncomingMessage, PendingRequest } from '../src/domain.js';
import type { ExecutionCapabilities } from '../src/execution.js';
import { dispatchWorker, tickWithCoordinator } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

class NonSteeringAgyFake extends CodexFake {
  readonly capabilities: ExecutionCapabilities;

  constructor(options: { supportsBatchDelivery?: boolean } = {}) {
    super();
    this.capabilities = {
      backend: 'agy',
      supportsMidTurnSteer: false,
      supportsNativeApprovals: true,
      supportsNativeQuestions: true,
      supportsStatelessTitle: true,
      ownsCanonicalHistory: true,
      ...(options.supportsBatchDelivery !== undefined
        ? { supportsBatchDelivery: options.supportsBatchDelivery }
        : {}),
    };
  }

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

async function createBatchFixture(
  t: TestContext,
  options: {
    batch?: { enabled?: boolean; maxItems?: number; maxChars?: number };
    agySupportsBatch?: boolean;
    coordinatorOnAgy?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-batch-'));
  const agyCoordProfile = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const agyWorkerProfile = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const config = configSchema.parse({
    execution: {
      coordinator: options.coordinatorOnAgy ? agyCoordProfile : testExecution.coordinator,
      worker: [testExecution.worker, agyWorkerProfile],
    },
    ...(options.batch ? { mailbox: { batch: options.batch } } : {}),
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'mb', name: 'Batch fixture', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const agy = new NonSteeringAgyFake(
    options.agySupportsBatch !== undefined ? { supportsBatchDelivery: options.agySupportsBatch } : {},
  );
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex, agy });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  const emitTurnEnd = (fake: CodexFake, threadId: string, summary: string) => {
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
  return { root, config, github, feishu, codex, agy, agyWorkerProfile, loop, emitTurnEnd };
}

function makeMessage(id: string, chatId: string, text: string, attachments: IncomingMessage['attachments'] = []): IncomingMessage {
  return {
    id,
    chatId,
    chatType: 'group',
    senderId: 'owner',
    text,
    attachments,
    createdAt: Date.now(),
  };
}

test('coalesces sequential plain-text mailbox inputs into one startTurn in original order and respects maxItems and maxChars', async t => {
  const fx = await createBatchFixture(t, {
    coordinatorOnAgy: true,
    batch: { enabled: true, maxItems: 3, maxChars: 24_576 },
  });
  await fx.loop.projects.ensure();
  await fx.loop.tick();

  const coordinatorId = fx.loop.store.projects.routing('mb')!.coordinatorTaskId;
  const coordinator = fx.loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId);
  assert.ok(coordinator.chatId);
  assert.equal(fx.agy.starts.length, 1);

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Initial start complete.');
  await fx.loop.tick();

  for (let i = 1; i <= 5; i++) {
    fx.loop.store.mailbox.receive(coordinatorId, makeMessage(`txt-${i}`, coordinator.chatId, `Follow-up item ${i}`), 'user');
  }

  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, 2);
  const batch1 = fx.agy.starts[1]!;
  assert.equal(batch1.deliveryId, 'txt-1');
  assert.deepEqual(batch1.additionalDeliveryIds, ['txt-2', 'txt-3']);
  const batch1Text = batch1.input.map(part => part.kind === 'text' ? part.text : '').join('\n');
  assert.ok(batch1Text.indexOf('Follow-up item 1') < batch1Text.indexOf('Follow-up item 2'));
  assert.ok(batch1Text.indexOf('Follow-up item 2') < batch1Text.indexOf('Follow-up item 3'));
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-1')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-2')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-3')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-4')?.status, 'pending');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-5')?.status, 'pending');

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Batch 1 done.');
  await fx.loop.lanes.drain();

  assert.equal(fx.agy.starts.length, 3);
  const batch2 = fx.agy.starts[2]!;
  assert.equal(batch2.deliveryId, 'txt-4');
  assert.deepEqual(batch2.additionalDeliveryIds, ['txt-5']);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-4')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'txt-5')?.status, 'delivered');
});

test('enforces maxChars budget while still delivering an oversized first text input as a single turn', async t => {
  const fx = await createBatchFixture(t, {
    coordinatorOnAgy: true,
    batch: { enabled: true, maxItems: 6, maxChars: 1_024 },
  });
  await fx.loop.projects.ensure();
  await fx.loop.tick();

  const coordinatorId = fx.loop.store.projects.routing('mb')!.coordinatorTaskId;
  const coordinator = fx.loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId && coordinator.chatId);
  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Ready.');
  await fx.loop.tick();

  const oversized = 'X'.repeat(1_500);
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('big-1', coordinator.chatId, oversized), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('small-2', coordinator.chatId, 'Short A'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('small-3', coordinator.chatId, 'Short B'), 'user');

  await fx.loop.tick();
  assert.equal(fx.agy.starts.length, 2);
  assert.equal(fx.agy.starts[1]?.deliveryId, 'big-1');
  assert.equal(fx.agy.starts[1]?.additionalDeliveryIds, undefined);

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Handled oversized.');
  await fx.loop.lanes.drain();

  assert.equal(fx.agy.starts.length, 3);
  assert.equal(fx.agy.starts[2]?.deliveryId, 'small-2');
  assert.deepEqual(fx.agy.starts[2]?.additionalDeliveryIds, ['small-3']);
});

test('splits batch boundaries strictly in original order around attachments, special system inputs, and worker security partitions', async t => {
  const fx = await createBatchFixture(t, { coordinatorOnAgy: true });
  await fx.loop.projects.ensure();
  await fx.loop.tick();

  const coordinatorId = fx.loop.store.projects.routing('mb')!.coordinatorTaskId;
  const coordinator = fx.loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId && coordinator.chatId);
  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Ready.');
  await fx.loop.tick();

  fx.feishu.resources.set('att-1', new TextEncoder().encode('hello attachment'));
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('seq-1', coordinator.chatId, 'Before attachment 1'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('seq-2', coordinator.chatId, 'Before attachment 2'), 'user');
  fx.loop.store.mailbox.receive(
    coordinatorId,
    makeMessage('seq-3-att', coordinator.chatId, 'With file', [{ key: 'att-1', name: 'note.txt', kind: 'file' }]),
    'user',
  );
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('seq-4', coordinator.chatId, 'After attachment 1'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('dashboard:decision:d1', coordinator.chatId, 'Decision resolved'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('seq-5', coordinator.chatId, 'After decision'), 'user');

  await fx.loop.tick();
  assert.equal(fx.agy.starts[1]?.deliveryId, 'seq-1');
  assert.deepEqual(fx.agy.starts[1]?.additionalDeliveryIds, ['seq-2']);

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Turn 2');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts[2]?.deliveryId, 'seq-3-att');
  assert.equal(fx.agy.starts[2]?.additionalDeliveryIds, undefined);

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Turn 3');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts[3]?.deliveryId, 'seq-4');
  assert.equal(fx.agy.starts[3]?.additionalDeliveryIds, undefined);

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Turn 4');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts[4]?.deliveryId, 'dashboard:decision:d1');
  assert.equal(fx.agy.starts[4]?.additionalDeliveryIds, undefined);

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Turn 5');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts[5]?.deliveryId, 'seq-5');
  assert.equal(fx.agy.starts[5]?.additionalDeliveryIds, undefined);

  const receipt = await fx.loop.projectCall(coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'batch-worker-1',
      title: 'Initial worker delegation',
      prompt: 'Initial worker delegation.',
      execution: fx.agyWorkerProfile,
      newTask: { title: 'Initial worker delegation', source: { kind: 'manual' } },
    },
  }) as { taskId: string };
  await fx.loop.lanes.drain();
  await tickWithCoordinator(fx.loop);

  const worker = fx.loop.store.actors.task(receipt.taskId);
  assert.ok(worker.threadId);
  const startsBeforeWorkerMix = fx.agy.starts.length;
  fx.emitTurnEnd(fx.agy, worker.threadId, 'Delegation done.');
  await fx.loop.tick();

  // Queue two direct workbench follow-ups followed by a coordinator agent_message:
  // direct follow-ups may coalesce together with one guardrail, but must NOT mix with coordinator instructions.
  const direct1 = makeMessage('dashboard:w-follow-1', '', 'Detail question 1');
  const direct2 = makeMessage('dashboard:w-follow-2', '', 'Detail question 2');
  fx.loop.store.mailbox.receive(worker.id, direct1, 'user', { kind: 'user', message: direct1 });
  fx.loop.store.mailbox.receive(worker.id, direct2, 'user', { kind: 'user', message: direct2 });
  fx.loop.store.mailbox.receive(
    worker.id,
    makeMessage('coord-msg-1', '', 'Formal coordinator instruction'),
    'source',
    {
      kind: 'agent_message',
      projectId: 'mb',
      fromTaskId: coordinatorId,
      toTaskId: worker.id,
      requestId: 'req-coord-1',
      references: [],
      sources: [],
    },
  );

  await fx.loop.tick();
  assert.equal(fx.agy.starts.length, startsBeforeWorkerMix + 1);
  const directBatch = fx.agy.starts.at(-1)!;
  assert.equal(directBatch.deliveryId, 'dashboard:w-follow-1');
  assert.deepEqual(directBatch.additionalDeliveryIds, ['dashboard:w-follow-2']);
  const directBatchText = directBatch.input.map(p => p.kind === 'text' ? p.text : '').join('\n');
  assert.match(directBatchText, /消息来源：工作台用户直连追问/);
  assert.ok(directBatch.input[0]?.kind === 'text' && directBatch.input[0].text.startsWith('\n'));
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'coord-msg-1')?.status, 'pending');

  fx.emitTurnEnd(fx.agy, worker.threadId, 'Answered both follow-ups.');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts.length, startsBeforeWorkerMix + 2);
  assert.equal(fx.agy.starts.at(-1)?.deliveryId, 'coord-msg-1');
  assert.equal(fx.agy.starts.at(-1)?.additionalDeliveryIds, undefined);

  fx.emitTurnEnd(fx.agy, worker.threadId, 'Handled coordinator msg.');
  await fx.loop.lanes.drain();

  const legacyUserMsg = makeMessage('legacy-feishu-1', 'oc_legacy', 'Legacy user chat message');
  fx.loop.store.mailbox.receive(worker.id, legacyUserMsg, 'user', { kind: 'user', message: legacyUserMsg });
  fx.loop.store.mailbox.receive(
    worker.id,
    makeMessage('coord-msg-2', '', 'Second coordinator instruction'),
    'source',
    {
      kind: 'agent_message',
      projectId: 'mb',
      fromTaskId: coordinatorId,
      toTaskId: worker.id,
      requestId: 'req-coord-2',
      references: [],
      sources: [],
    },
  );
  await fx.loop.tick();
  assert.equal(fx.agy.starts.length, startsBeforeWorkerMix + 3);
  assert.equal(fx.agy.starts.at(-1)?.deliveryId, 'legacy-feishu-1');
  assert.equal(fx.agy.starts.at(-1)?.additionalDeliveryIds, undefined);
  assert.equal(fx.loop.store.mailbox.input(worker.id, 'coord-msg-2')?.status, 'pending');
});

test('uncertain batch preserves strict barrier and idempotently reconciles every batch ID via seenInputIds without duplicating or dropping', async t => {
  const fx = await createBatchFixture(t, { coordinatorOnAgy: true });
  await fx.loop.projects.ensure();
  await fx.loop.tick();

  const coordinatorId = fx.loop.store.projects.routing('mb')!.coordinatorTaskId;
  const coordinator = fx.loop.store.actors.task(coordinatorId);
  assert.ok(coordinator.threadId && coordinator.chatId);
  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Initial done.');
  await fx.loop.tick();

  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('b-1', coordinator.chatId, 'Batch msg 1'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('b-2', coordinator.chatId, 'Batch msg 2'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('b-3', coordinator.chatId, 'Batch msg 3'), 'user');

  // Simulate lost ack AFTER remote accepted the full batch (seenInputIds contains b-1, b-2, b-3).
  fx.agy.loseInputAck = true;
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-1')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-2')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-3')?.status, 'uncertain');

  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('b-4', coordinator.chatId, 'After uncertain batch'), 'user');

  // Reconcile on next tick: all three batch IDs appear in seenInputIds -> marked delivered without resending,
  // and b-4 stays pending while the accepted turn is still running on non-steering AGY.
  const startsBeforeReconcile = fx.agy.starts.length;
  await fx.loop.tick();

  assert.equal(fx.agy.starts.length, startsBeforeReconcile);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-1')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-2')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-3')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'b-4')?.status, 'pending');

  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'Accepted batch turn done.');
  await fx.loop.lanes.drain();
  assert.equal(fx.agy.starts.length, startsBeforeReconcile + 1);
  assert.equal(fx.agy.starts.at(-1)?.deliveryId, 'b-4');

  // Partial replay verification: if seenInputIds only confirms p-1 and NOT p-2, p-2 blocks p-3 strictly.
  fx.emitTurnEnd(fx.agy, coordinator.threadId, 'b-4 done.');
  await fx.loop.tick();

  const startsBeforePartial = fx.agy.starts.length;
  const origStartTurn = fx.agy.startTurn.bind(fx.agy);
  let failPartialOnce = true;
  fx.agy.startTurn = async input => {
    if (failPartialOnce) {
      failPartialOnce = false;
      fx.agy.snapshot(input.threadId).seenInputIds.push(input.deliveryId);
      throw new Error('Partial transport crash');
    }
    return origStartTurn(input);
  };
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('p-1', coordinator.chatId, 'Partial 1'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('p-2', coordinator.chatId, 'Partial 2'), 'user');
  fx.loop.store.mailbox.receive(coordinatorId, makeMessage('p-3', coordinator.chatId, 'Partial 3'), 'user');
  await fx.loop.tick();

  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-1')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-2')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-3')?.status, 'uncertain');

  await fx.loop.tick();
  assert.equal(fx.agy.starts.length, startsBeforePartial);
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-1')?.status, 'delivered');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-2')?.status, 'uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-3')?.status, 'uncertain');

  await fx.loop.control(coordinatorId, 'release_uncertain');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-2')?.status, 'dropped');
  assert.equal(fx.loop.store.mailbox.input(coordinatorId, 'p-3')?.status, 'dropped');

  const encodedBatch = encodeURIComponent(JSON.stringify(['b-2', 'b-3']));
  const headerText = `[agent-loop-delivery:${encodeURIComponent('b-1')}]\n[agent-loop-batch:${encodedBatch}]`;
  const batchFirstBlock = fx.agy.starts[1]!.input[0]!;
  assert.equal(batchFirstBlock.kind, 'text');
  assert.ok(batchFirstBlock.text.startsWith('\n'));
  const concatenatedWithoutExtraNewline = `${headerText}${batchFirstBlock.text}`;
  assert.deepEqual(extractDeliveryIdsFromText(concatenatedWithoutExtraNewline), ['b-1', 'b-2', 'b-3']);
  const replayed = reconcileReplayedUpdates('sess-1', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: headerText } },
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: batchFirstBlock.text } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } },
  ]);
  assert.deepEqual(replayed.snapshot.seenInputIds, ['b-1', 'b-2', 'b-3']);
});

test('falls back gracefully to single-item delivery when backend disables batch support, batch config is disabled, or native question is pending', async t => {
  // 1. Backend explicitly sets supportsBatchDelivery: false
  const fxNoCap = await createBatchFixture(t, { coordinatorOnAgy: true, agySupportsBatch: false });
  await fxNoCap.loop.projects.ensure();
  await fxNoCap.loop.tick();
  const coordNoCapId = fxNoCap.loop.store.projects.routing('mb')!.coordinatorTaskId;
  const coordNoCap = fxNoCap.loop.store.actors.task(coordNoCapId);
  assert.ok(coordNoCap.threadId && coordNoCap.chatId);
  fxNoCap.emitTurnEnd(fxNoCap.agy, coordNoCap.threadId, 'Ready');
  await fxNoCap.loop.tick();

  fxNoCap.loop.store.mailbox.receive(coordNoCapId, makeMessage('nc-1', coordNoCap.chatId, 'One'), 'user');
  fxNoCap.loop.store.mailbox.receive(coordNoCapId, makeMessage('nc-2', coordNoCap.chatId, 'Two'), 'user');
  await fxNoCap.loop.tick();

  assert.equal(fxNoCap.agy.starts.length, 2);
  assert.equal(fxNoCap.agy.starts[1]?.deliveryId, 'nc-1');
  assert.equal(fxNoCap.agy.starts[1]?.additionalDeliveryIds, undefined);
  assert.equal(fxNoCap.loop.store.mailbox.input(coordNoCapId, 'nc-2')?.status, 'pending');

  // 2. Config explicitly disables batching and hot-reloads enabled -> disabled
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-batch-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    mailbox: { batch: { enabled: true, maxItems: 4, maxChars: 8_192 } },
  }));
  const loaded = await loadConfig(configPath);
  assert.equal(loaded.mailbox.batch.enabled, true);
  assert.equal(loaded.mailbox.batch.maxItems, 4);
  const watcher = new ExecutionConfigWatcher(configPath, loaded, err => { throw err; });
  watcher.start();
  t.after(() => watcher.close());

  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    mailbox: { batch: { enabled: false, maxItems: 2, maxChars: 4_096 } },
  }));
  for (let i = 0; i < 100 && loaded.mailbox.batch.enabled; i++) await delay(10);
  assert.equal(loaded.mailbox.batch.enabled, false);
  assert.equal(loaded.mailbox.batch.maxItems, 2);

  // 3. Pending native question answers individually via reply() instead of batching
  const fxQ = await createBatchFixture(t);
  const worker = await dispatchWorker(fxQ.loop, 'Ask question', { requestId: 'q-batch-1' });
  assert.ok(worker.threadId);
  const turnId = fxQ.codex.snapshot(worker.threadId).turnId!;
  const question: PendingRequest = {
    id: 'q-req-1',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'question',
    prompt: 'Choose env?',
    method: 'item/tool/requestUserInput',
    payload: { questions: [{ id: 'env', question: 'Choose env?' }] },
    isBlocking: true,
  };
  fxQ.codex.snapshot(worker.threadId).requests = [question];
  await fxQ.loop.tick();

  const qMsg1 = makeMessage('dashboard:q-1', '', 'prod');
  const qMsg2 = makeMessage('dashboard:q-2', '', 'extra follow-up');
  fxQ.loop.store.mailbox.receive(worker.id, qMsg1, 'user', { kind: 'user', message: qMsg1 });
  fxQ.loop.store.mailbox.receive(worker.id, qMsg2, 'user', { kind: 'user', message: qMsg2 });
  await fxQ.loop.tick();

  assert.equal(fxQ.codex.replies.length, 1);
  assert.equal(fxQ.codex.replies[0]?.text, 'prod');
});
