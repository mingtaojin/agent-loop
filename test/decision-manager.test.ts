import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { DecisionManager } from '../src/control/decision-manager.js';
import { KeyedLaneQueue, type ActorWakeup, type RuntimeLifecycle } from '../src/control/lanes.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { ControlPlaneEvent } from '../src/dashboard/live-execution.js';
import { projectConfigSchema, type BusinessSource, type DecisionDelivery, type DecisionInterrupt, type PendingRequest } from '../src/domain.js';
import { FeishuRateLimitError, type DecisionChannelAdapter, type DecisionChannelDeliveryResult, type DecisionChannelTarget } from '../src/ports.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

class FakeDecisionChannel implements DecisionChannelAdapter {
  readonly delivered: Array<{ decision: DecisionInterrupt; delivery: DecisionDelivery }> = [];
  readonly closed: Array<{ decision: DecisionInterrupt; delivery: DecisionDelivery }> = [];
  enabled = true;
  targetKey: string | null = 'chat:oc_test:gen:0';
  deliverError: Error | null = null;
  closeError: Error | null = null;
  resolveError: Error | null = null;
  deliverGate: (() => Promise<void>) | null = null;
  private seq = 0;

  constructor(readonly channel: string) {}

  isEnabled(): boolean {
    return this.enabled;
  }

  async resolveTarget(): Promise<DecisionChannelTarget | null> {
    if (this.resolveError) throw this.resolveError;
    return this.targetKey ? { targetKey: this.targetKey } : null;
  }

  async deliver(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<DecisionChannelDeliveryResult> {
    if (this.deliverGate) await this.deliverGate();
    if (this.deliverError) throw this.deliverError;
    const sequence = ++this.seq;
    this.delivered.push({ decision: structuredClone(decision), delivery: structuredClone(delivery) });
    return {
      externalCardId: `${this.channel}-card-${sequence}`,
      externalMessageId: `${this.channel}-msg-${sequence}`,
      sequence,
    };
  }

  async closeDelivery(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<void> {
    if (this.closeError) throw this.closeError;
    this.closed.push({ decision: structuredClone(decision), delivery: structuredClone(delivery) });
  }
}

async function createStandaloneFixture(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-dec-mgr-')));
  const store = new ControlPlaneStore(dir);
  let now = 10_000;
  const wakeups: string[] = [];
  const statusSchedules: Array<{ projectId?: string; urgent?: boolean }> = [];
  const controlEvents: ControlPlaneEvent[] = [];
  const problems: Array<{ scope: string; error: unknown }> = [];
  const lanes = new KeyedLaneQueue();

  const wakeup: ActorWakeup = {
    advance: async actorId => {
      wakeups.push(actorId);
    },
    flush: async () => undefined,
    retireGroup: async () => undefined,
  };
  const lifecycle: RuntimeLifecycle = {
    isRunning: () => true,
    isStarted: () => true,
    isStopping: () => false,
  };

  const manager = new DecisionManager({
    store,
    wakeup,
    lifecycle,
    statusSurface: {
      schedule: (projectId, options) => {
        statusSchedules.push({
          ...(projectId !== undefined ? { projectId } : {}),
          ...(options?.urgent !== undefined ? { urgent: options.urgent } : {}),
        });
      },
    },
    publishControlEvent: event => {
      controlEvents.push({ ...event, at: now });
    },
    reportProblem: (scope, error) => {
      problems.push({ scope, error });
    },
    now: () => now,
  });

  store.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'proj-1',
    name: 'Project One',
    directory: dir,
    repositories: [],
  }));
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'proj-1',
    sourceId: 'project:proj-1:coordinator',
    prompt: 'Coordinate proj-1',
    contextDirectory: join(dir, 'coord-1'),
    skillPath: null,
  });
  const source: BusinessSource = {
    kind: 'manual',
    messageId: 'msg-1',
    chatId: 'oc_test',
    senderId: 'owner',
    text: 'Refactor module A',
    attachments: [],
    createdAt: 1_000,
  };
  const businessTask = store.projects.createBusinessTask('proj-1', coord.id, source);

  t.after(async () => {
    await manager.close();
    await lanes.drain();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    store,
    manager,
    coord,
    businessTask,
    wakeups,
    statusSchedules,
    controlEvents,
    problems,
    get now() { return now; },
    setNow(value: number) { now = value; },
    advanceBy(ms: number) { now += ms; },
  };
}

test('DecisionManager enforces single-open-per-task, replaceExisting supersession, and channel fan-out close', async t => {
  const fx = await createStandaloneFixture(t);
  const feishuChannel = new FakeDecisionChannel('feishu_card');
  const mobileChannel = new FakeDecisionChannel('mobile_push');
  const disabledChannel = new FakeDecisionChannel('disabled_sms');
  disabledChannel.enabled = false;

  fx.manager.registerChannel(feishuChannel);
  fx.manager.registerChannel(mobileChannel);
  fx.manager.registerChannel(disabledChannel);

  const first = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Plan v1',
    summary: 'Initial architecture split.',
    recommendation: 'Approve split.',
    requestId: 'req-v1',
  });
  assert.equal(first.created, true);
  assert.equal(first.decision.status, 'open');

  // Pending rows exist immediately for enabled channels only.
  const deliveries = fx.store.decisions.listDeliveries(first.decision.id);
  assert.deepEqual(deliveries.map(d => d.channel).sort(), ['feishu_card', 'mobile_push']);

  await fx.manager.drain();
  assert.equal(feishuChannel.delivered.length, 1);
  assert.equal(mobileChannel.delivered.length, 1);
  assert.equal(disabledChannel.delivered.length, 0);
  assert.equal(fx.controlEvents.at(-1)?.kind, 'decision_updated');
  assert.equal(fx.statusSchedules.at(-1)?.urgent, true);

  // Duplicate open decision without replaceExisting must fail cleanly.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'question',
      title: 'Plan v2',
      summary: 'Need input',
      recommendation: 'Opt A',
      requestId: 'req-v2-blocked',
    }),
    /already has an open decision/,
  );

  // Replacing with replaceExisting: true supersedes v1, closes old deliveries, and delivers v2.
  const second = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Plan v2',
    summary: 'Updated split.',
    recommendation: 'Approve v2.',
    requestId: 'req-v2',
    replaceExisting: true,
  });
  await fx.manager.drain();

  assert.equal(second.created, true);
  assert.equal(second.supersededId, first.decision.id);
  const oldReloaded = fx.store.decisions.getById(first.decision.id)!;
  assert.equal(oldReloaded.status, 'superseded');
  assert.equal(oldReloaded.supersededById, second.decision.id);

  assert.equal(feishuChannel.closed.length, 1);
  assert.equal(feishuChannel.closed[0]?.decision.id, first.decision.id);
  assert.equal(mobileChannel.closed.length, 1);
  assert.equal(mobileChannel.closed[0]?.decision.id, first.decision.id);
  assert.equal(feishuChannel.delivered.length, 2);
  assert.equal(mobileChannel.delivered.length, 2);
  assert.ok(fx.store.decisions.listDeliveries(first.decision.id).every(d => d.state === 'closed'));
});

test('DecisionManager concurrent double-resolution allows only one winner, wakes coordinator once, and closes channels', async t => {
  const fx = await createStandaloneFixture(t);
  const feishuChannel = new FakeDecisionChannel('feishu_card');
  const mobileChannel = new FakeDecisionChannel('mobile_push');
  fx.manager.registerChannel(feishuChannel);
  fx.manager.registerChannel(mobileChannel);

  const { decision } = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'merge',
    title: 'Merge PR #12',
    summary: 'All checks passed.',
    recommendation: 'Approve merge.',
    options: [
      { id: 'opt-merge', title: 'Merge now' },
      { id: 'opt-hold', title: 'Hold for manual check' },
    ],
    requestId: 'req-merge',
  });
  await fx.manager.drain();

  const [resA, resB] = await Promise.all([
    fx.manager.resolveDecision({
      decisionId: decision.id,
      expectedVersion: 1,
      action: 'approve_with_edits',
      optionId: 'opt-merge',
      note: 'Squash commits on merge',
      channel: 'local_web',
      actorIdentity: 'loopback-owner',
      idempotencyKey: 'idem-web',
    }),
    fx.manager.resolveDecision({
      decisionId: decision.id,
      expectedVersion: 1,
      action: 'reject',
      note: 'Wait',
      channel: 'feishu_card',
      actorIdentity: 'ou_owner',
      idempotencyKey: 'idem-feishu',
    }),
  ]);
  await fx.manager.drain();

  const outcomes = [resA.outcome, resB.outcome].sort();
  assert.deepEqual(outcomes, ['already_resolved', 'resolved']);

  const winner = resA.outcome === 'resolved' ? resA : resB;
  assert.equal(winner.outcome, 'resolved');
  if (winner.outcome === 'resolved') {
    assert.equal(winner.decision.version, 2);
    assert.equal(winner.decision.resolutionAction, 'approve_with_edits');
  }

  // Only one structured decision_resolution mailbox item is written and coordinator is woken once.
  const mailboxItems = fx.store.mailbox.inputs(fx.coord.id, { origin: 'user' });
  assert.equal(mailboxItems.length, 1);
  const item = mailboxItems[0]!;
  assert.equal(item.id, `decision:${decision.id}:v2`);
  assert.equal(item.provenance.kind, 'decision_resolution');
  assert.match(item.message.text, new RegExp(fx.businessTask.id));
  assert.match(item.message.text, new RegExp(decision.id));
  assert.match(item.message.text, /approve_with_edits/);
  assert.match(item.message.text, /opt-merge \(Merge now\)/);
  assert.match(item.message.text, /Squash commits on merge/);
  assert.match(item.message.text, /local_web/);
  assert.equal(fx.wakeups.filter(id => id === fx.coord.id).length, 1);

  // Channels closed across both adapters.
  assert.equal(feishuChannel.closed.length, 1);
  assert.equal(mobileChannel.closed.length, 1);
  assert.ok(fx.store.decisions.listDeliveries(decision.id).every(d => d.state === 'closed'));
});

test('DecisionManager reconciles transient delivery failures with bounded backoff, secret redaction, and in-flight close races', async t => {
  const fx = await createStandaloneFixture(t);
  const channel = new FakeDecisionChannel('feishu_card');
  channel.targetKey = null; // Initially unavailable
  fx.manager.registerChannel(channel);

  const { decision } = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'question',
    title: 'Choose API version',
    summary: 'v1 or v2?',
    recommendation: 'v2',
    requestId: 'req-backoff',
  });
  await fx.manager.drain();
  assert.equal(fx.store.decisions.listDeliveries(decision.id).length, 0);

  // Target becomes available; first 4 delivery attempts fail -> backoff 5s, 15s, 45s, 120s.
  channel.targetKey = 'chat:oc_test:gen:0';
  channel.deliverError = new Error('HTTP 500 Authorization: Bearer ghp_secretTokenValue123456789');

  await fx.manager.reconcileDeliveries();
  let delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.state, 'failed');
  assert.equal(delivery.consecutiveFailures, 1);
  assert.equal(delivery.nextRetryAt, fx.now + 5_000);
  assert.ok(delivery.lastError && !delivery.lastError.includes('ghp_secretTokenValue123456789'));

  // Before nextRetryAt, reconcile skips.
  fx.advanceBy(4_999);
  await fx.manager.reconcileDeliveries();
  assert.equal(fx.store.decisions.listDeliveries(decision.id)[0]!.consecutiveFailures, 1);

  // 2nd failure -> +15s
  fx.advanceBy(1);
  await fx.manager.reconcileDeliveries();
  delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.consecutiveFailures, 2);
  assert.equal(delivery.nextRetryAt, fx.now + 15_000);

  // 3rd failure -> +45s
  fx.advanceBy(15_000);
  await fx.manager.reconcileDeliveries();
  delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.consecutiveFailures, 3);
  assert.equal(delivery.nextRetryAt, fx.now + 45_000);

  // 4th failure -> +120s (capped)
  fx.advanceBy(45_000);
  await fx.manager.reconcileDeliveries();
  delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.consecutiveFailures, 4);
  assert.equal(delivery.nextRetryAt, fx.now + 120_000);

  // 5th failure with FeishuRateLimitError honors retryAfterMs.
  fx.advanceBy(120_000);
  channel.deliverError = new FeishuRateLimitError(429, 'rate limited', 7_500);
  await fx.manager.reconcileDeliveries();
  delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.consecutiveFailures, 5);
  assert.equal(delivery.nextRetryAt, fx.now + 7_500);

  // Now simulate in-flight deliver() racing with resolveDecision().
  fx.advanceBy(7_500);
  channel.deliverError = null;
  let releaseDeliver!: () => void;
  const deliverEntered = new Promise<void>(resolve => {
    channel.deliverGate = () => new Promise<void>(done => {
      releaseDeliver = done;
      resolve();
    });
  });

  const reconcilePromise = fx.manager.reconcileDeliveries();
  await deliverEntered;

  // Resolve while deliver() is in-flight.
  const resolved = await fx.manager.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'answer',
    note: 'Use v2',
    channel: 'local_web',
    actorIdentity: 'owner',
    idempotencyKey: 'idem-race',
  });
  assert.equal(resolved.outcome, 'resolved');

  // Let deliver() complete; closeDelivery fails once then succeeds after 5s backoff.
  channel.closeError = new Error('close temporary failure');
  releaseDeliver();
  await reconcilePromise;
  await fx.manager.drain();

  delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.state, 'closing');
  assert.equal(delivery.externalCardId, 'feishu_card-card-1');
  assert.equal(delivery.nextRetryAt, fx.now + 5_000);

  fx.advanceBy(5_000);
  channel.closeError = null;
  await fx.manager.reconcileDeliveries();
  delivery = fx.store.decisions.listDeliveries(decision.id)[0]!;
  assert.equal(delivery.state, 'closed');
  assert.equal(channel.closed.length, 1);
});

test('DecisionManager updateBusinessTaskTrust persists override, wakes coordinator when active, and skips wakeup when historical', async t => {
  const fx = await createStandaloneFixture(t);

  const updatedActive = await fx.manager.updateBusinessTaskTrust({
    businessTaskId: fx.businessTask.id,
    trustLevel: 'auto',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
  });
  assert.equal(updatedActive.trustLevel, 'auto');
  assert.equal(updatedActive.trustSource, 'manual_override');
  assert.equal(updatedActive.trustUpdatedAt, fx.now);
  assert.equal(fx.wakeups.length, 1);
  assert.equal(fx.controlEvents.at(-1)?.kind, 'trust_updated');
  const trustMsgs = fx.store.mailbox.inputs(fx.coord.id, { origin: 'source' });
  assert.equal(trustMsgs.length, 1);
  assert.equal(trustMsgs[0]?.id, `trust:${fx.businessTask.id}:${fx.now}`);
  assert.match(trustMsgs[0]!.message.text, /trustLevel: auto/);

  // Historical task updates trust without queuing coordinator wakeup.
  fx.store.projects.setBusinessTaskLifecycle(
    'proj-1',
    fx.businessTask.id,
    updatedActive.version,
    { kind: 'historical', outcome: 'delivered', summary: 'Done' },
    fx.coord.id,
  );
  fx.advanceBy(1_000);
  const updatedHist = await fx.manager.updateBusinessTaskTrust({
    businessTaskId: fx.businessTask.id,
    trustLevel: 'manual',
    channel: 'mobile_app',
    actorIdentity: 'paired-phone',
  });
  assert.equal(updatedHist.trustLevel, 'manual');
  assert.equal(fx.wakeups.length, 1);
  assert.equal(fx.store.mailbox.inputs(fx.coord.id, { origin: 'source' }).length, 1);
});

test('CommandPort.resolveNativeApproval accepts non-Feishu channels, fences races with Feishu, and closes remote Feishu card', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-cmd-port-')));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{ id: 'p1', name: 'P1', directory: root, repositories: [] }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  let cardSeq = 0;
  feishu.sendApproval = async input => {
    feishu.approvals.push(structuredClone(input));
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
  const codex = new CodexFake();
  const runtime = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  const worker = await dispatchWorker(runtime, 'Execute guarded step', { requestId: 'cmd-w1', openGroup: true });
  assert.ok(worker.threadId && worker.chatId);
  const turnId = codex.snapshot(worker.threadId).turnId!;

  const req: PendingRequest = {
    id: 'native-req-1',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'fake-epoch',
    kind: 'approval',
    prompt: 'Allow running deploy script?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'deploy.sh' },
    isBlocking: true,
  };
  codex.snapshot(worker.threadId).requests = [req];
  await runtime.tick();

  const card = runtime.store.outbox.interruptCardForRequest(req.id, { actorId: worker.id });
  assert.ok(card?.cardId && card.messageId);

  const cmdPort = runtime.commandPort();

  // Stale epoch must fail.
  await assert.rejects(
    () => cmdPort.resolveNativeApproval({
      taskId: worker.id,
      requestId: req.id,
      epoch: 'wrong-epoch',
      threadId: worker.threadId!,
      turnId,
      decision: 'approve',
      channel: 'local_web',
      actorIdentity: 'loopback-owner',
    }),
    /Approval task association expired/,
  );

  // Valid local_web approval passes epoch fencing.
  await cmdPort.resolveNativeApproval({
    taskId: worker.id,
    requestId: req.id,
    epoch: req.connectionEpoch,
    threadId: worker.threadId,
    turnId,
    decision: 'approve',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
  });

  // Duplicate Feishu callback for the same request is fenced by single-writer queue.
  await assert.rejects(
    () => runtime.approve({
      id: 'feishu-dup',
      taskId: worker.id,
      threadId: worker.threadId!,
      turnId,
      requestId: req.id,
      epoch: req.connectionEpoch,
      decision: 'reject',
      chatId: worker.chatId!,
      senderId: 'ou_owner',
      messageId: card.messageId!,
    }),
    /already received/,
  );

  await runtime.tick();
  await runtime.lanes.drain();

  assert.equal(codex.approvals.length, 1);
  assert.equal(codex.approvals[0]?.decision, 'approve');
  assert.equal(runtime.store.outbox.interruptCard(card.id)?.status, 'confirmed');
  const closedCardUpdate = feishu.cardUpdates.find(u => u.cardId === card.cardId && u.closed === true);
  assert.ok(closedCardUpdate, 'local_web native approval must close the remote Feishu card');
});

test('DecisionManager passes brief & escalationReason cleanly, validates inputs, and detects brief fingerprint conflicts', async t => {
  const fx = await createStandaloneFixture(t);

  const created = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Structured plan review',
    brief: {
      headline: 'Separate pure decision content module.',
      facts: [{ label: 'Module', value: 'src/decision-content.ts', mono: true }],
      verification: [{ label: 'Typecheck', status: 'pass' }],
      recommendedOptionId: 'opt-1',
    },
    recommendation: 'Approve modular split.',
    escalationReason: 'Shared contract change',
    options: [{ id: 'opt-1', title: 'Approve' }],
    requestId: 'req-dm-brief-1',
  });
  assert.equal(created.created, true);
  assert.equal(created.decision.summary, 'Separate pure decision content module.');
  assert.equal(created.decision.escalationReason, 'Shared contract change');
  assert.doesNotMatch(created.decision.summary, /自动档升级原因/);
  assert.equal(created.decision.brief?.headline, 'Separate pure decision content module.');

  // Replay with identical payload succeeds.
  const replay = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Structured plan review',
    brief: {
      headline: 'Separate pure decision content module.',
      facts: [{ label: 'Module', value: 'src/decision-content.ts', mono: true }],
      verification: [{ label: 'Typecheck', status: 'pass' }],
      recommendedOptionId: 'opt-1',
    },
    recommendation: 'Approve modular split.',
    escalationReason: 'Shared contract change',
    options: [{ id: 'opt-1', title: 'Approve' }],
    requestId: 'req-dm-brief-1',
  });
  assert.equal(replay.created, false);
  assert.equal(replay.decision.id, created.decision.id);

  // Replay with mutated brief rejects with fingerprint conflict.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'review',
      reviewStage: 'plan',
      title: 'Structured plan review',
      brief: {
        headline: 'Changed brief headline.',
        recommendedOptionId: 'opt-1',
      },
      recommendation: 'Approve modular split.',
      escalationReason: 'Shared contract change',
      options: [{ id: 'opt-1', title: 'Approve' }],
      requestId: 'req-dm-brief-1',
    }),
    /different content/,
  );

  // Missing both brief and non-blank summary rejects cleanly.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'question',
      title: 'Missing body',
      summary: '   ',
      recommendation: 'Fail',
      requestId: 'req-dm-empty',
      replaceExisting: true,
    }),
    /requires either brief or a non-blank summary/i,
  );

  // Mismatched recommendedOptionId rejects cleanly.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'review',
      title: 'Bad recommended option',
      brief: {
        headline: 'Check option mismatch.',
        recommendedOptionId: 'opt-missing',
      },
      recommendation: 'Fail',
      options: [{ id: 'opt-1', title: 'Approve' }],
      requestId: 'req-dm-bad-opt',
      replaceExisting: true,
    }),
    /recommendedOptionId/i,
  );
});

test('DecisionManager.resolveDecision rejects invalid optionId on open multi-option decisions while preserving already_resolved outcomes', async t => {
  const fx = await createStandaloneFixture(t);

  const { decision } = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Choose deployment mode',
    summary: 'Pick blue-green or rolling.',
    recommendation: 'Blue-green.',
    options: [
      { id: 'opt-bg', title: 'Blue-Green' },
      { id: 'opt-roll', title: 'Rolling' },
    ],
    requestId: 'req-opt-boundary-1',
  });

  await assert.rejects(
    () => fx.manager.resolveDecision({
      decisionId: decision.id,
      expectedVersion: 1,
      action: 'approve',
      optionId: 'opt-nonexistent',
      channel: 'feishu_card',
      actorIdentity: 'ou_owner',
      idempotencyKey: 'idem-bad-opt',
    }),
    /Decision option "opt-nonexistent" does not match any supplied option/,
  );

  assert.equal(fx.store.decisions.getById(decision.id)?.status, 'open');
  assert.equal(fx.store.mailbox.inputs(fx.coord.id, { origin: 'user' }).length, 0);

  const valid = await fx.manager.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'approve',
    optionId: 'opt-roll',
    channel: 'feishu_card',
    actorIdentity: 'ou_owner',
    idempotencyKey: 'idem-good-opt',
  });
  assert.equal(valid.outcome, 'resolved');

  const afterResolved = await fx.manager.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'approve',
    optionId: 'opt-nonexistent',
    channel: 'feishu_card',
    actorIdentity: 'ou_owner',
    idempotencyKey: 'idem-after-resolved',
  });
  assert.equal(afterResolved.outcome, 'already_resolved');
});

test('DecisionManager enforces product_rule_conflict SBAR invariants and falls back summary from situation.observedPhenomenon', async t => {
  const fx = await createStandaloneFixture(t);

  // Missing situation / contrastiveRootCause / ibis for product_rule_conflict rejects cleanly.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'question',
      title: 'Rule conflict missing SBAR',
      brief: {
        category: 'product_rule_conflict',
        headline: 'Missing situation',
      },
      recommendation: 'Reject',
      options: [
        { id: 'opt-1', title: 'A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' },
        { id: 'opt-2', title: 'B', businessConsequence: 'Biz B', engineeringConsequence: 'Eng B' },
      ],
      requestId: 'req-prc-dm-1',
    }),
    /requires brief\.situation, brief\.contrastiveRootCause, and brief\.ibis/,
  );

  // Fewer than 2 IBIS positions rejects cleanly.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'question',
      title: 'Rule conflict 1 position',
      brief: {
        category: 'product_rule_conflict',
        situation: { observedPhenomenon: 'Rule divergence on save' },
        contrastiveRootCause: {
          scenario: 'Save flow',
          currentBehavior: 'Keeps old value',
          expectedBehavior: 'Applies new value',
          divergence: 'Persistence divergence',
        },
        ibis: {
          issue: 'Which rule applies?',
          positions: [{ label: 'Old', stance: 'Keep old', supportingEvidence: ['Legacy tests'] }],
          unverifiedBoundaries: [],
          evidenceSnapshotAt: 10_000,
        },
      },
      recommendation: 'Reject',
      options: [
        { id: 'opt-1', title: 'A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' },
        { id: 'opt-2', title: 'B', businessConsequence: 'Biz B', engineeringConsequence: 'Eng B' },
      ],
      requestId: 'req-prc-dm-2',
    }),
    /at least 2 competing positions/,
  );

  // Fewer than 2 options or missing option consequences rejects cleanly.
  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'question',
      title: 'Rule conflict 1 option',
      brief: {
        category: 'product_rule_conflict',
        situation: { observedPhenomenon: 'Rule divergence on save' },
        contrastiveRootCause: {
          scenario: 'Save flow',
          currentBehavior: 'Keeps old value',
          expectedBehavior: 'Applies new value',
          divergence: 'Persistence divergence',
        },
        ibis: {
          issue: 'Which rule applies?',
          positions: [
            { label: 'Old', stance: 'Keep old', supportingEvidence: ['Legacy tests'] },
            { label: 'New', stance: 'Use new', supportingEvidence: ['Issue spec'] },
          ],
          unverifiedBoundaries: [],
          evidenceSnapshotAt: 10_000,
        },
      },
      recommendation: 'Reject',
      options: [{ id: 'opt-1', title: 'A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' }],
      requestId: 'req-prc-dm-3',
    }),
    /at least 2 options/,
  );

  await assert.rejects(
    () => fx.manager.requestDecision({
      projectId: 'proj-1',
      businessTaskId: fx.businessTask.id,
      coordinatorId: fx.coord.id,
      kind: 'question',
      title: 'Rule conflict missing consequence',
      brief: {
        category: 'product_rule_conflict',
        situation: { observedPhenomenon: 'Rule divergence on save' },
        contrastiveRootCause: {
          scenario: 'Save flow',
          currentBehavior: 'Keeps old value',
          expectedBehavior: 'Applies new value',
          divergence: 'Persistence divergence',
        },
        ibis: {
          issue: 'Which rule applies?',
          positions: [
            { label: 'Old', stance: 'Keep old', supportingEvidence: ['Legacy tests'] },
            { label: 'New', stance: 'Use new', supportingEvidence: ['Issue spec'] },
          ],
          unverifiedBoundaries: [],
          evidenceSnapshotAt: 10_000,
        },
      },
      recommendation: 'Reject',
      options: [
        { id: 'opt-1', title: 'A', businessConsequence: 'Biz A', engineeringConsequence: 'Eng A' },
        { id: 'opt-2', title: 'B', businessConsequence: 'Biz B' },
      ],
      requestId: 'req-prc-dm-4',
    }),
    /businessConsequence and engineeringConsequence/,
  );

  // Valid product_rule_conflict succeeds and synthesizes summary from situation.observedPhenomenon when headline/summary omitted.
  const valid = await fx.manager.requestDecision({
    projectId: 'proj-1',
    businessTaskId: fx.businessTask.id,
    coordinatorId: fx.coord.id,
    kind: 'question',
    title: 'Save rule conflict',
    brief: {
      category: 'product_rule_conflict',
      situation: { observedPhenomenon: 'Observed plain business phenomenon for save rule.' },
      contrastiveRootCause: {
        scenario: 'Save flow',
        currentBehavior: 'Keeps old value',
        expectedBehavior: 'Applies new value',
        divergence: 'Persistence divergence',
      },
      ibis: {
        issue: 'Which rule applies?',
        positions: [
          { label: 'Old', stance: 'Keep old', supportingEvidence: ['Legacy tests'] },
          { label: 'New', stance: 'Use new', supportingEvidence: ['Issue spec'] },
        ],
        unverifiedBoundaries: ['Legacy export format'],
        evidenceSnapshotAt: '2026-12-18T03:44:00Z',
      },
      recommendedOptionId: 'opt-1',
    },
    recommendation: 'Confirm with product owner.',
    options: [
      { id: 'opt-1', title: 'Keep old rule', businessConsequence: 'Stable behavior', engineeringConsequence: 'Zero code diff' },
      { id: 'opt-2', title: 'Adopt new rule', businessConsequence: 'Matches spec', engineeringConsequence: 'Updates validator + 4 tests' },
    ],
    requestId: 'req-prc-dm-ok',
  });
  assert.equal(valid.created, true);
  assert.equal(valid.decision.summary, 'Observed plain business phenomenon for save rule.');
});
