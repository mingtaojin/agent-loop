import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { GroupManager } from '../src/control/group-manager.js';
import { OutboxDispatcher } from '../src/control/outbox-dispatcher.js';
import { ProjectCommandService } from '../src/control/project-commands.js';
import { PromptAssembler } from '../src/control/prompt-assembler.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { PendingRequest } from '../src/domain.js';
import { FeishuApiError } from '../src/ports.js';
import { NO_GROUP_SUPPRESSION_ERROR } from '../src/storage/index.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-outbox-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{ id: 'ob', name: 'Outbox fixture', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.project('ob')!.coordinatorTaskId;
  return { root, config, github, feishu, codex, loop, coordinatorId };
}

test('coordinator: group generation fencing drops stale explicit_group and approval_card outputs after group retirement', async t => {
  const fx = await fixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorId);
  assert.ok(coord.chatId);
  assert.ok(coord.threadId);
  const oldChatId = coord.chatId;

  const request: PendingRequest = {
    id: 'req-gen-fence',
    threadId: coord.threadId,
    turnId: coord.turnId ?? 'turn-1',
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve command',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'echo ok' },
    isBlocking: true,
  };
  const updated = fx.loop.store.actors.task(coord.id);
  updated.requests = [request];
  fx.loop.store.actors.saveTask(updated);

  const explicitOutputId = fx.loop.store.outbox.enqueueGroupMessage(coord.id, 'Stale explicit group message', {
    project_id: 'ob',
    request_id: 'explicit-gen-0',
    chat_id: oldChatId,
    generation: 0,
  });
  const approvalGen0 = fx.loop.store.outbox.enqueueApprovalCard({
    actorId: coord.id,
    request,
    chatId: oldChatId,
    groupGeneration: 0,
    ownerId: 'owner',
  });

  const groups = new GroupManager(fx.loop.store, fx.feishu);
  groups.retire(fx.loop.store.actors.task(coord.id));
  const newChatId = await groups.open(coord.id);
  assert.notEqual(newChatId, oldChatId);

  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => {});
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, () => {});
  await dispatcher.flush(fx.loop.store.actors.task(coord.id));

  const outputs = fx.loop.store.outbox.outputs(coord.id);
  const explicitRow = outputs.find(item => item.id === explicitOutputId);
  const approvalRow = outputs.find(item => item.id === approvalGen0.outputId);
  assert.equal(explicitRow?.status, 'dropped');
  assert.equal(approvalRow?.status, 'dropped');
  assert.equal(fx.feishu.sent.some(msg => msg.text === 'Stale explicit group message'), false);
  assert.equal(fx.feishu.approvals.length, 0);
});

test('GroupManager.open rejects workers and OutboxDispatcher.flush cleanly retires legacy Worker residual outbox rows with zero Feishu calls', async t => {
  const fx = await fixture(t);
  const worker = await dispatchWorker(fx.loop, 'Legacy outbox retirement worker', { requestId: 'ob-w-retire' });
  assert.ok(worker.threadId);
  assert.equal(worker.chatId, null);

  const groups = new GroupManager(fx.loop.store, fx.feishu);
  await assert.rejects(
    () => groups.open(worker.id),
    /Feishu groups are only supported for project coordinators/,
  );

  fx.loop.store.actors.bindGroup(worker.id, 'oc_legacy_worker_chat', Date.now());
  const legacyReq: PendingRequest = {
    id: 'req-legacy-worker',
    threadId: worker.threadId,
    turnId: worker.turnId ?? 'turn-1',
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Legacy worker approval',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const approvalPending = fx.loop.store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request: legacyReq,
    chatId: 'oc_legacy_worker_chat',
    groupGeneration: 0,
    ownerId: 'owner',
  });
  const approvalUncertain = fx.loop.store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request: { ...legacyReq, id: 'req-legacy-worker-2' },
    chatId: 'oc_legacy_worker_chat',
    groupGeneration: 0,
    ownerId: 'owner',
  });
  fx.loop.store.outbox.markOutput(approvalUncertain.outputId, 'uncertain', 'legacy uncertain');

  const noticePending = fx.loop.store.outbox.enqueue(worker.id, 'Legacy pending notice', 'legacy-pending-1');
  const noticeSending = fx.loop.store.outbox.enqueue(worker.id, 'Legacy sending notice', 'legacy-sending-1');
  fx.loop.store.outbox.markOutput(noticeSending, 'sending');
  const noticeUncertain = fx.loop.store.outbox.enqueue(worker.id, 'Legacy uncertain notice', 'legacy-uncertain-1');
  fx.loop.store.outbox.markOutput(noticeUncertain, 'uncertain', 'previous network drop');

  const sentBefore = fx.feishu.sent.length;
  const approvalsBefore = fx.feishu.approvals.length;

  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, fx.loop.projects, () => {});
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, () => {});
  await dispatcher.flush(fx.loop.store.actors.task(worker.id));

  assert.equal(fx.feishu.sent.length, sentBefore, 'retiring legacy Worker outbox must make zero Feishu send calls');
  assert.equal(fx.feishu.approvals.length, approvalsBefore, 'retiring legacy Worker outbox must make zero Feishu sendApproval calls');

  const outputs = fx.loop.store.outbox.outputs(worker.id);
  const byId = (id: string) => outputs.find(item => item.id === id);
  assert.equal(byId(approvalPending.outputId)?.status, 'dropped');
  assert.equal(byId(approvalUncertain.outputId)?.status, 'dropped');
  assert.equal(byId(noticePending)?.status, 'dropped');
  assert.equal(byId(noticePending)?.error, NO_GROUP_SUPPRESSION_ERROR);
  assert.equal(byId(noticeSending)?.status, 'uncertain');
  assert.equal(byId(noticeUncertain)?.status, 'uncertain');
  assert.equal(fx.loop.store.outbox.hasActionableOutputs(worker.id), false);

  fx.codex.complete(worker.threadId, 'Done');
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(worker.id).status, 'idle');

  let inspectCalls = 0;
  const originalInspect = fx.codex.inspect.bind(fx.codex);
  fx.codex.inspect = async (...args) => {
    if (args[0] === worker.threadId) inspectCalls++;
    return originalInspect(...args);
  };
  await fx.loop.tick();
  await fx.loop.tick();
  assert.equal(inspectCalls, 0, 'idle legacy Worker with retired outbox must not spin reconciler');
  assert.equal(fx.feishu.sent.length, sentBefore);
  assert.equal(fx.feishu.approvals.length, approvalsBefore);
});

test('coordinator: approval card retry honors 30-second backoff on uncertain failure and keeps pending on FeishuApiError', async t => {
  const fx = await fixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorId);
  assert.ok(coord.chatId);
  assert.ok(coord.threadId);
  const request: PendingRequest = {
    id: 'req-backoff',
    threadId: coord.threadId,
    turnId: coord.turnId ?? 'turn-1',
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Approve write',
    method: 'item/fileChange/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const saved = fx.loop.store.actors.task(coord.id);
  saved.requests = [request];
  fx.loop.store.actors.saveTask(saved);

  const enqueued = fx.loop.store.outbox.enqueueApprovalCard({
    actorId: coord.id,
    request,
    chatId: coord.chatId,
    groupGeneration: 0,
    ownerId: 'owner',
  });

  let attempts = 0;
  let failureMode: 'api' | 'network' | 'ok' = 'api';
  fx.feishu.sendApproval = async input => {
    attempts++;
    if (failureMode === 'api') throw new FeishuApiError(99991400, 'rate limited');
    if (failureMode === 'network') throw new Error('socket hang up');
    fx.feishu.approvals.push(structuredClone(input));
  };

  const groups = new GroupManager(fx.loop.store, fx.feishu);
  const projects = new ProjectCommandService(fx.config, fx.loop.store, {
    verifyGroup: async id => groups.verify(id),
  });
  const prompts = new PromptAssembler(fx.config, fx.loop.store, fx.loop.executionRouter, projects, () => {});
  const dispatcher = new OutboxDispatcher(fx.loop.store, fx.feishu, groups, prompts, () => {});

  await dispatcher.flush(fx.loop.store.actors.task(coord.id));
  assert.equal(attempts, 1);
  assert.equal(fx.loop.store.outbox.outputs(coord.id).find(item => item.id === enqueued.outputId)?.status, 'pending');

  failureMode = 'network';
  await dispatcher.flush(fx.loop.store.actors.task(coord.id));
  assert.equal(attempts, 2);
  assert.equal(fx.loop.store.outbox.outputs(coord.id).find(item => item.id === enqueued.outputId)?.status, 'uncertain');
  assert.ok(fx.loop.store.outbox.interruptCard(enqueued.cardId)?.lastAttemptAt);

  failureMode = 'ok';
  await dispatcher.flush(fx.loop.store.actors.task(coord.id));
  assert.equal(attempts, 2, 'must respect 30s backoff before retrying uncertain approval card');

  fx.loop.store.outbox.recordApprovalAttempt(enqueued.cardId, Date.now() - 31_000);
  await dispatcher.flush(fx.loop.store.actors.task(coord.id));
  assert.equal(attempts, 3);
  assert.equal(fx.loop.store.outbox.outputs(coord.id).find(item => item.id === enqueued.outputId)?.status, 'sent');
  assert.equal(fx.loop.store.outbox.interruptCard(enqueued.cardId)?.status, 'pending');
});

test('coordinator: permanent uncertain non-approval notices do not spin idle reconciler', async t => {
  const fx = await fixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorId);
  assert.ok(coord.chatId && coord.threadId);

  fx.codex.complete(coord.threadId, 'Done');
  await fx.loop.tick();
  assert.equal(fx.loop.store.actors.task(coord.id).status, 'idle');

  const uncertainId = fx.loop.store.outbox.enqueue(coord.id, 'Transient lost notice', 'uncertain-notice-1');
  fx.loop.store.outbox.markOutput(uncertainId, 'uncertain', 'network reset');
  assert.equal(fx.loop.store.outbox.hasActionableOutputs(coord.id), false);

  let inspectCalls = 0;
  const originalInspect = fx.codex.inspect.bind(fx.codex);
  fx.codex.inspect = async (...args) => {
    if (args[0] === coord.threadId) inspectCalls++;
    return originalInspect(...args);
  };
  await fx.loop.tick();
  await fx.loop.tick();
  assert.equal(inspectCalls, 0, 'idle coordinator with only permanent uncertain non-approval outbox must not spin inspect');
});
