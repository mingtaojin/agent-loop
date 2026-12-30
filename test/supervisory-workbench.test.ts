import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  cleanSummarySentence,
  deriveActorSupervisory,
  deriveBusinessSupervisory,
  deriveDecisionSummary,
  SUPERVISORY_STATUS_META,
  type ActorSupervisoryInput,
} from '../src/dashboard/view-model.js';
import type {
  PhysicalNodeSlotInfo,
  WatchdogStallState,
  WorkerSignalSnapshot,
  WorkerSlotPoolSnapshot,
  WorkerSlotQueuedInfo,
  WorkerSlotStatusSource,
} from '../src/domain.js';
import { createPlanUpdateEvent } from '../src/execution-events.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { SurfaceCodex, testProject } from './coordinated-surfaces.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function supInput(patch: Partial<ActorSupervisoryInput> = {}): ActorSupervisoryInput {
  return {
    status: 'idle',
    executionStatus: 'idle',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    updatedAt: 10_000,
    ...patch,
  };
}

function workerSignal(patch: Partial<WorkerSignalSnapshot> = {}): WorkerSignalSnapshot {
  return {
    taskId: 'w-1',
    assignmentStatus: 'active',
    runtimeStatus: 'idle',
    executionStatus: 'idle',
    pendingRequest: null,
    uncertainBarrierCount: 0,
    oldestUncertainBarrierAt: null,
    watchdog: null,
    slotQueued: null,
    nextReminder: null,
    reason: null,
    recoveryAttempts: 0,
    recoveryLastError: null,
    updatedAt: 10_000,
    completedAt: null,
    ...patch,
  };
}

class MutableSlotSource implements WorkerSlotStatusSource {
  private rev = 0;
  private pool: WorkerSlotPoolSnapshot = { nodes: [], sharedQueue: [] };

  revision(): number { return this.rev; }

  setSnapshot(pool: WorkerSlotPoolSnapshot): void {
    this.pool = pool;
    this.rev++;
  }

  queuedFor(taskId: string): WorkerSlotQueuedInfo | null {
    for (const node of this.pool.nodes) {
      const hit = node.queued.find(q => q.taskId === taskId);
      if (hit) return hit;
    }
    return this.pool.sharedQueue.find(q => q.taskId === taskId) ?? null;
  }

  snapshot(): WorkerSlotPoolSnapshot {
    return this.pool;
  }
}

test('SUPERVISORY_STATUS_META and deriveActorSupervisory / deriveBusinessSupervisory classify all 5 orthogonal states accurately', () => {
  assert.deepEqual(
    Object.values(SUPERVISORY_STATUS_META).map(m => [m.key, m.rank]),
    [
      ['needs_decision', 5],
      ['blocked', 4],
      ['in_progress', 3],
      ['queued_waiting', 2],
      ['archived', 1],
    ],
  );

  // 1. Native request with preserved observed_at aging
  const observed = new Map([['ep-1:req-1', 2_000]]);
  const approvalView = deriveActorSupervisory(supInput({
    status: 'paused',
    requests: [{ id: 'req-1', kind: 'approval', prompt: 'Allow deploy', connectionEpoch: 'ep-1' }],
    requestObservedAt: observed,
    updatedAt: 9_000,
  }));
  assert.equal(approvalView.status, 'needs_decision');
  assert.equal(approvalView.subStatus, 'approval');
  assert.equal(approvalView.requiresTriage, true);
  assert.equal(approvalView.agingSinceAt, 2_000);

  // 2. Uncertain barrier vs failed vs paused vs watchdog hard_warn vs warn vs interrupted
  const barrierView = deriveActorSupervisory(supInput({ uncertainBarrierCount: 2, oldestUncertainBarrierAt: 3_000 }));
  assert.equal(barrierView.status, 'blocked');
  assert.equal(barrierView.subStatus, 'uncertain_barrier');
  assert.equal(barrierView.requiresTriage, true);
  assert.equal(barrierView.agingSinceAt, 3_000);

  const failedView = deriveActorSupervisory(supInput({
    status: 'failed',
    executionStatus: 'failed',
    recovery: { attempts: 3, lastError: 'Backend timeout' },
  }));
  assert.equal(failedView.status, 'blocked');
  assert.equal(failedView.subStatus, 'failed');
  assert.equal(failedView.requiresTriage, true);

  const pausedView = deriveActorSupervisory(supInput({ status: 'paused', reason: 'Manual pause' }));
  assert.equal(pausedView.status, 'blocked');
  assert.equal(pausedView.subStatus, 'paused');
  assert.equal(pausedView.requiresTriage, true);

  const baseStall: WatchdogStallState = {
    taskId: 'w-1', threadId: 't-1', turnId: 'turn-1',
    kind: 'stuck_tool', level: 'warn', sinceAt: 4_000, lastActivityAt: 4_000, detectedAt: 5_000,
    idleMs: 12 * 60_000, stuckTool: { itemId: 'c1', label: 'Bash', text: 'npm test', startedAt: 4_000 },
    interruptedAt: null, message: 'Stuck tool',
  };
  const warnView = deriveActorSupervisory(supInput({ status: 'running', executionStatus: 'running', watchdog: baseStall }));
  assert.equal(warnView.status, 'blocked');
  assert.equal(warnView.subStatus, 'watchdog_warn_stall');
  assert.equal(warnView.requiresTriage, false);
  assert.equal(warnView.tone, 'warn');

  const hardView = deriveActorSupervisory(supInput({
    status: 'running', executionStatus: 'running', watchdog: { ...baseStall, level: 'hard_warn', idleMs: 30 * 60_000 },
  }));
  assert.equal(hardView.status, 'blocked');
  assert.equal(hardView.subStatus, 'watchdog_hard_stall');
  assert.equal(hardView.requiresTriage, true);
  assert.equal(hardView.tone, 'err');

  const interruptedView = deriveActorSupervisory(supInput({
    status: 'idle', executionStatus: 'interrupted',
    watchdog: { ...baseStall, level: 'interrupted', interruptedAt: 8_000, message: 'Timed out' },
  }));
  assert.equal(interruptedView.status, 'blocked');
  assert.equal(interruptedView.subStatus, 'watchdog_interrupted');
  assert.equal(interruptedView.requiresTriage, true);

  // 3. Healthy running vs queued_waiting subtypes vs archived (including terminated failed worker)
  const runningView = deriveActorSupervisory(supInput({ status: 'running', executionStatus: 'running' }));
  assert.equal(runningView.status, 'in_progress');
  assert.equal(runningView.tone, 'calm');

  const slotQueuedView = deriveActorSupervisory(supInput({
    status: 'pending',
    slotQueued: {
      taskId: 'w-q',
      node: 'mac-mini',
      candidateNodes: ['mac-mini'],
      priority: 'user_followup',
      queuedAt: 6_000,
      nodeStatuses: [{ node: 'mac-mini', activeCount: 2, limit: 2 }],
    },
  }));
  assert.equal(slotQueuedView.status, 'queued_waiting');
  assert.equal(slotQueuedView.subStatus, 'slot_queued');
  assert.match(slotQueuedView.detail ?? '', /mac-mini/);

  const wakeupView = deriveActorSupervisory(supInput({
    nextReminder: { dueAt: Date.UTC(2026, 0, 1, 9, 30), text: 'Check staging deploy' },
  }));
  assert.equal(wakeupView.status, 'queued_waiting');
  assert.equal(wakeupView.subStatus, 'scheduled_wakeup');

  const terminatedFailedView = deriveActorSupervisory(supInput({
    status: 'failed', executionStatus: 'failed', formalCompletion: 'terminated', completedAt: 9_500,
  }));
  assert.equal(terminatedFailedView.status, 'archived');
  assert.equal(terminatedFailedView.subStatus, 'terminated');

  const awaitingCoord = deriveBusinessSupervisory({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: 'Feature',
    statusUpdatedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 9_900,
    activeDependencies: [],
    workers: [
      workerSignal({ taskId: 'w-term', assignmentStatus: 'terminated', runtimeStatus: 'failed', executionStatus: 'failed', updatedAt: 9_500, completedAt: 9_500 }),
      workerSignal({ taskId: 'w-done', assignmentStatus: 'delivered', runtimeStatus: 'idle', executionStatus: 'completed', updatedAt: 9_900, completedAt: 9_900 }),
    ],
    openDecisions: [],
  });
  assert.equal(awaitingCoord.status, 'queued_waiting');
  assert.equal(awaitingCoord.subStatus, 'awaiting_coordinator');
  assert.equal(awaitingCoord.subLabel, '待协调者推进');
  assert.equal(awaitingCoord.tone, 'calm');
  assert.equal(awaitingCoord.requiresTriage, false);
  assert.equal(awaitingCoord.agingSinceAt, 9_900);

  const pendingDispatch = deriveBusinessSupervisory({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: 'Feature',
    statusUpdatedAt: 1_500,
    createdAt: 1_500,
    updatedAt: 1_500,
    activeDependencies: [],
    workers: [],
    openDecisions: [],
  });
  assert.equal(pendingDispatch.status, 'queued_waiting');
  assert.equal(pendingDispatch.subStatus, 'pending_dispatch');
});

test('deriveDecisionSummary uses only structured fields without free-text fallback or markdown regex stripping', () => {
  assert.equal(
    cleanSummarySentence('  第一行   带多余空白\n第二行也归一化为单行  '),
    '第一行 带多余空白 第二行也归一化为单行',
  );

  const runningSup = deriveActorSupervisory(supInput({ status: 'running', executionStatus: 'running' }));
  const structuredSummary = deriveDecisionSummary({
    supervisory: runningSup,
    businessSummary: '接口验证通过，等待回归结果',
    statusUpdatedAt: 3_000,
  });
  assert.equal(structuredSummary.sourceKind, 'task_summary');
  assert.equal(structuredSummary.text, '接口验证通过，等待回归结果');

  const emptySummary = deriveDecisionSummary({
    supervisory: runningSup,
  });
  assert.equal(emptySummary.sourceKind, 'fallback');
  assert.equal(emptySummary.text, '正在自主推进，尚未填写任务摘要');

  const accSup = deriveBusinessSupervisory({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: 'Ship',
    statusUpdatedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 5_000,
    activeDependencies: [],
    workers: [workerSignal({ taskId: 'w-ship', assignmentStatus: 'delivered', runtimeStatus: 'idle', executionStatus: 'completed', updatedAt: 5_000, completedAt: 5_000 })],
    openDecisions: [],
  });
  const accSummary = deriveDecisionSummary({
    supervisory: accSup,
    latestCompletionSummary: '全量单测已通过并提交 PR #110',
    latestCompletionRefCount: 2,
    latestCompletionAt: 5_000,
  });
  assert.equal(accSummary.sourceKind, 'completion');
  assert.equal(accSummary.sourceLabel, '已完工待收口');
  assert.match(accSummary.text, /含 2 项交付引用/);
});

test('replacePendingRequests preserves observed_at, reader projects supervisory MECE items & clean milestones, and slot revision invalidates ETag', async t => {
  const root = await mkdtemp(join(tmpdir(), 'supervisory-reader-'));
  const store = new ControlPlaneStore(root);
  const slots = new MutableSlotSource();
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'p1', name: 'Core', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1', projectId: 'p1', sourceId: 'coord:p1', prompt: 'Coordinate Core',
    contextDirectory: root, skillPath: null, createdAt: 1_000,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', chatId: 'oc_p1', updatedAt: 1_500 });

  // Business task 1: awaiting acceptance (worker formally delivered)
  const { businessTask: bizAcc } = store.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: '交付功能 A',
    source: { kind: 'manual', createdAt: 2_000 },
    now: 2_000,
  });
  const wAcc = store.actors.createWorker({
    id: 'w-acc', projectId: 'p1', sourceId: 'w:acc', prompt: '实现功能 A',
    dispatchedAt: 2_100, dispatchRequestId: 'req-acc', dispatchedByActorId: coord.id,
    businessTaskId: bizAcc.id, contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: 2_100,
  });
  store.projects.assignBusinessTask('p1', bizAcc.id, wAcc.id, coord.id);
  store.actors.saveTask({ ...wAcc, status: 'idle', executionStatus: 'completed', updatedAt: 2_800 });
  store.actors.recordCompletion({
    taskId: wAcc.id,
    callerId: coord.id,
    projectId: 'p1',
    requestId: 'req-comp-1',
    outcome: 'delivered',
    summary: '功能 A 已通过 42 个单测',
    deliveryReferences: [{ kind: 'pr', label: 'PR #111', ref: 'PR #111' }],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 2_900,
    operationId: 'op-acc',
  });

  // Standalone worker with pending approval -> verify observed_at preserved across repeated saves
  const wSolo = store.actors.createWorker({
    id: 'w-solo', projectId: 'p1', sourceId: 'w:solo', prompt: '压测远端节点',
    dispatchedAt: 3_000, dispatchRequestId: 'req-solo', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: 3_000,
  });
  const req = {
    id: 'req-99', threadId: 'thr-solo', turnId: 'turn-1', kind: 'approval' as const,
    prompt: 'Run benchmark script', method: 'exec/approve', payload: null, isBlocking: true, connectionEpoch: 'ep-7',
  };
  store.actors.saveTask({ ...wSolo, status: 'paused', threadId: 'thr-solo', turnId: 'turn-1', requests: [req], updatedAt: 3_100 });
  const firstObserved = store.actors.pendingRequestObservedAtForActor(wSolo.id).get('ep-7:req-99');
  assert.ok(typeof firstObserved === 'number' && firstObserved > 0);
  await new Promise(r => setTimeout(r, 15));
  store.actors.saveTask({ ...store.actors.task(wSolo.id), updatedAt: 3_500, requests: [req] });
  const secondObserved = store.actors.pendingRequestObservedAtForActor(wSolo.id).get('ep-7:req-99');
  assert.equal(secondObserved, firstObserved, 'repeated saveTask must preserve initial observed_at');

  // Project-level decision (businessTaskId = null) -> surfaces as coordinator_item in MECE list
  store.projects.createDecision({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    businessTaskId: null,
    requestId: 'dec-proj-1',
    title: '选择发布窗口',
    summary: '背景：需要在今晚或明早发布。',
    options: [{ id: 'tonight', label: '今晚发布', recommended: true }, { id: 'tomorrow', label: '明早发布' }],
  });

  // Add raw thinking/tool events & agent chatter to wAcc -> L2 milestones must exclude them
  store.actors.recordExecutionEvent(wAcc.id, { backend: 'codex', node: 'local' }, {
    threadId: 'thr-acc', turnId: 'turn-1', itemId: 'tool-1', kind: 'tool_end', label: 'Bash', text: '$ echo noisy tool', createdAt: 2_500,
  });
  store.mailbox.receive(wAcc.id, {
    id: 'agent-chat-1', chatId: '', senderId: coord.id, text: 'Internal agent ping', attachments: [], createdAt: 2_600, chatType: 'p2p',
  }, 'source', { kind: 'agent_message', projectId: 'p1', fromTaskId: coord.id, toTaskId: wAcc.id, requestId: 'am-1', references: [], sources: [] });
  store.projects.upsertProjectNote('p1', {
    key: 'progress',
    kind: 'note',
    text: '阶段验证完成',
    authorTaskId: coord.id,
    requestId: 'rec-1',
    scope: { kind: 'task', taskId: wAcc.id },
  });

  const reader = new ProjectDashboardReader(store, undefined, undefined, slots);
  const ov = reader.workbenchOverview();
  assert.equal(ov.supervisory.items.length, 3, '1 business task + 1 standalone worker + 1 project-level decision');
  assert.equal(ov.supervisory.counts.needs_decision, 2);
  assert.equal(ov.supervisory.counts.queued_waiting, 1);
  assert.equal('pending_acceptance' in ov.supervisory.counts, false);
  const accItem = ov.supervisory.items.find(i => i.businessTaskId === bizAcc.id);
  assert.equal(accItem?.supervisory.status, 'queued_waiting');
  assert.equal(accItem?.supervisory.subStatus, 'awaiting_coordinator');
  assert.equal(accItem?.supervisory.subLabel, '待协调者推进');
  assert.equal(accItem?.supervisory.requiresTriage, false);
  assert.equal(accItem?.inlineAction, null);
  assert.equal(accItem?.decisionSummary.sourceKind, 'completion');
  assert.equal(accItem?.decisionSummary.sourceLabel, '已完工待收口');
  assert.match(accItem?.decisionSummary.text ?? '', /42 个单测/);
  assert.match(accItem?.decisionSummary.text ?? '', /含 1 项交付引用/);

  // L2 milestones on businessTaskDetail strictly keep structured lifecycle/decision/delivery and exclude retired task notes, tool calls & agent chatter
  const bizDetail = await reader.businessTaskDetail(bizAcc.id);
  assert.ok(bizDetail);
  const msTexts = bizDetail.milestones.map(m => m.text).join('\n');
  assert.match(msTexts, /功能 A 已通过 42 个单测/);
  assert.doesNotMatch(msTexts, /阶段验证完成/);
  assert.doesNotMatch(msTexts, /echo noisy tool/);
  assert.doesNotMatch(msTexts, /Internal agent ping/);

  // HTTP server slotRevision invalidates ETag immediately
  const server = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1', workerSlots: slots });
  t.after(() => server.close());
  const r1 = await fetch(`${server.url}/api/snapshot?view=workbench`);
  const etag1 = r1.headers.get('etag');
  assert.ok(etag1);
  assert.equal((await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } })).status, 304);

  slots.setSnapshot({
    nodes: [{
      node: 'local',
      limit: 2,
      runningTaskIds: ['w-x'],
      runningByProject: { p1: 1 },
      reservedTaskIds: [],
      suspendedTaskIds: [],
      queued: [{
        taskId: wSolo.id,
        node: 'local',
        candidateNodes: ['local'],
        priority: 'normal',
        queuedAt: 4_000,
        nodeStatuses: [{ node: 'local', activeCount: 2, limit: 2 }],
      }],
    }],
    sharedQueue: [],
  });
  const r2 = await fetch(`${server.url}/api/snapshot?view=workbench`, { headers: { 'if-none-match': etag1 } });
  assert.equal(r2.status, 200);
  const body2 = await r2.json() as { supervisory: { workerSlots: WorkerSlotPoolSnapshot } };
  assert.equal(body2.supervisory.workerSlots.nodes.length, 1);
  assert.equal((body2.supervisory.workerSlots.nodes[0] as PhysicalNodeSlotInfo | undefined)?.node, 'local');
});

test('HTTP interrupt control, 409 conflict payload enrichment (decision & businessTask), and recentReceipts tracking work end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'supervisory-http-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    projects: [testProject(root)],
    feishu: { userOpenId: 'owner' },
  });
  const codex = new SurfaceCodex();
  const loop = new ControlPlaneRuntime(config, { codex, feishu: new FeishuFake(), github: new GitHubFake() });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.workbench,
    watchdog: loop.watchdog,
    workerSlots: loop.workerSlots,
    dataDir: config.dataDir,
    port: 0,
    host: '127.0.0.1',
  });
  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const project = loop.store.projects.routing(config.projects[0]!.id);
  assert.ok(project);
  const coord = loop.store.actors.task(project.coordinatorTaskId);

  // Create a running worker via real dispatch and interrupt it via /api/tasks/:id/control { action: 'interrupt' }
  const worker = await dispatchWorker(loop, 'Long running task', { requestId: 'req-w-int' });
  const intRes = await fetch(`${dashboard.url}/api/tasks/${worker.id}/control`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'interrupt', reason: '卡顿手工中断', idempotencyKey: 'int-1' }),
  });
  assert.equal(intRes.status, 200);
  const afterInt = loop.store.actors.task(worker.id);
  assert.equal(afterInt.executionStatus, 'interrupted');

  // Create a decision, close it via coordinator (simulating Feishu race), then hit dashboard respond -> 409 includes latest decision
  const dec = loop.store.projects.createDecision({
    projectId: project.id,
    coordinatorTaskId: coord.id,
    businessTaskId: null,
    requestId: 'dec-race-1',
    title: '并发测试决策',
    summary: '选 A 还是 B',
    options: [{ id: 'a', label: '方案 A' }, { id: 'b', label: '方案 B' }],
  });
  loop.store.projects.resolveDecision({
    projectId: project.id,
    decisionId: dec.id,
    resolution: {
      kind: 'resolved',
      channel: 'feishu',
      selectedOptionId: 'a',
      note: '飞书群已确认 A',
      actor: 'owner',
      at: Date.now(),
    },
  });
  const raceRes = await fetch(`${dashboard.url}/api/projects/${project.id}/decisions/${dec.id}/respond`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ outcome: 'resolved', selectedOptionId: 'b', idempotencyKey: 'dash-race-1', mirrorToFeishu: false }),
  });
  assert.equal(raceRes.status, 409);
  const raceBody = await raceRes.json() as { error: string; decision?: { status: string; resolution?: { channel: string; selectedOptionId?: string } } };
  assert.equal(raceBody.decision?.status, 'resolved');
  assert.equal(raceBody.decision?.resolution?.channel, 'feishu');
  assert.equal(raceBody.decision?.resolution?.selectedOptionId, 'a');

  // Send a workbench coordinator message and verify recentReceipts surfaces it
  const msgRes = await fetch(`${dashboard.url}/api/projects/${project.id}/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: '下达新调查任务', idempotencyKey: 'msg-rcpt-1', mirrorToFeishu: false }),
  });
  assert.equal(msgRes.status, 200);
  const snap = await (await fetch(`${dashboard.url}/api/snapshot?view=workbench`)).json() as {
    supervisory: { recentReceipts: Array<{ id: string; kind: string; title: string }> };
  };
  assert.ok(snap.supervisory.recentReceipts.some(r => r.id === 'dashboard:msg-rcpt-1'));
});

