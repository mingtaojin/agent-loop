import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  OPERATIONAL_STATUS_META,
  deriveActorOperational,
  deriveActorSupervisory,
  deriveBusinessRollup,
  deriveBusinessSupervisoryState,
  deriveDecisionSummary,
  type ActorOperationalInput,
  type BusinessRollupTaskInput,
} from '../src/dashboard/view-model.js';
import { allowedReasoningEfforts, formatWorkerSlotQueuedReason } from '../src/execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import { businessTaskIdSchema, deriveBusinessTaskState, type PendingRequest, type Task, type WorkerSignalSnapshot, type WorkerSlotQueuedInfo, type WorkerSlotStatusSource } from '../src/domain.js';

function actorInput(patch: Partial<ActorOperationalInput> = {}): ActorOperationalInput {
  return {
    role: 'worker',
    status: 'idle',
    executionStatus: 'idle',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: null,
    coordinatorChatId: null,
    sourceUrl: null,
    interruptCards: [],
    nextReminder: null,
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
    updatedAt: 100,
    completedAt: null,
    ...patch,
  };
}

test('OPERATIONAL_STATUS_META orders 5 operational states strictly by urgency rank', () => {
  assert.equal(OPERATIONAL_STATUS_META.attention.rank, 5);
  assert.equal(OPERATIONAL_STATUS_META.failed.rank, 4);
  assert.equal(OPERATIONAL_STATUS_META.running.rank, 3);
  assert.equal(OPERATIONAL_STATUS_META.idle.rank, 2);
  assert.equal(OPERATIONAL_STATUS_META.completed.rank, 1);
  assert.deepEqual(
    Object.values(OPERATIONAL_STATUS_META).map(meta => [meta.key, meta.label, meta.shortLabel, meta.lane]),
    [
      ['attention', '需人工介入', '人工介入', 'urgent'],
      ['failed', '执行失败', '执行失败', 'urgent'],
      ['running', '执行中', '执行中', 'active'],
      ['idle', '空闲待命', '空闲待命', 'idle'],
      ['completed', '已交付/终止', '已归档', 'archived'],
    ],
  );
});

test('deriveActorOperational prioritizes pending requests and paused reasons as P0 attention with concrete external destinations', () => {
  const cases = [
    ['approval', '等待审批'],
    ['permissions', '权限确认'],
    ['question', '等待回答'],
    ['unsupported', '待处理请求'],
  ] as const;

  for (const [kind, subLabel] of cases) {
    const view = deriveActorOperational(actorInput({
      status: 'failed',
      executionStatus: 'failed',
      requests: [{ kind, prompt: `Prompt for ${kind}` }],
      interruptCards: [{
        id: 'native:worker:1',
        requestId: 'req-1',
        chatId: 'oc_task_group_1',
        cardId: 'IC-8821',
        status: 'pending',
        expiresAt: 999999,
      }],
      sourceUrl: 'https://github.com/org/repo/issues/42',
    }));
    assert.equal(view.status, 'attention');
    assert.equal(view.subLabel, subLabel);
    assert.equal(view.rank, 5);
    assert.ok(view.guidance);
    assert.equal(view.guidance.kind, kind);
    assert.equal(view.guidance.prompt, `Prompt for ${kind}`);
    assert.equal(view.guidance.destinations.length, 2);
    assert.deepEqual(view.guidance.destinations[0], {
      kind: 'task-group',
      label: '任务群 · 人工中断卡片',
      target: 'oc_task_group_1 · 卡片 IC-8821',
      chatId: 'oc_task_group_1',
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_task_group_1',
      cardId: 'IC-8821',
      expiresAt: 999999,
    });
    assert.deepEqual(view.guidance.destinations[1], {
      kind: 'source-link',
      label: '原始外部来源',
      target: 'https://github.com/org/repo/issues/42',
      chatId: null,
      url: 'https://github.com/org/repo/issues/42',
      cardId: null,
      expiresAt: null,
    });
  }

  const nonFeishu = deriveActorOperational(actorInput({
    requests: [{ kind: 'approval', prompt: 'Approve local' }],
    interruptCards: [{ id: 'card-local', requestId: 'r1', chatId: 'chat:local', cardId: null, status: 'queued', expiresAt: 100 }],
    sourceUrl: 'javascript:alert(1)',
  }));
  assert.equal(nonFeishu.guidance?.destinations.length, 1);
  assert.equal(nonFeishu.guidance?.destinations[0]?.url, null);
  assert.equal(nonFeishu.guidance?.destinations[0]?.cardId, 'card-local');

  const workbenchWorkerWithCoord = deriveActorOperational(actorInput({
    role: 'worker',
    requests: [{ kind: 'approval', prompt: 'Approve worker command' }],
    chatId: 'oc_legacy_worker_group',
    coordinatorChatId: 'oc_project_coord_1',
    interruptCards: [{ id: 'card-wb', requestId: 'r-wb', chatId: 'dashboard', cardId: null, status: 'pending', expiresAt: 200 }],
    sourceUrl: 'https://github.com/org/repo/issues/99',
  }));
  assert.equal(workbenchWorkerWithCoord.status, 'attention');
  assert.deepEqual(workbenchWorkerWithCoord.guidance?.destinations, [
    {
      kind: 'project-group',
      label: '项目协调群',
      target: 'oc_project_coord_1',
      chatId: 'oc_project_coord_1',
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_project_coord_1',
      cardId: null,
      expiresAt: null,
    },
    {
      kind: 'source-link',
      label: '原始外部来源',
      target: 'https://github.com/org/repo/issues/99',
      chatId: null,
      url: 'https://github.com/org/repo/issues/99',
      cardId: null,
      expiresAt: null,
    },
  ]);

  const workbenchWorkerNoCoord = deriveActorOperational(actorInput({
    role: 'worker',
    requests: [{ kind: 'permissions', prompt: 'Approve local worker' }],
    coordinatorChatId: null,
    interruptCards: [{ id: 'card-wb-2', requestId: 'r-wb-2', chatId: 'dashboard', cardId: null, status: 'pending', expiresAt: 200 }],
  }));
  assert.deepEqual(workbenchWorkerNoCoord.guidance?.destinations, []);

  const coordFeishuCard = deriveActorOperational(actorInput({
    role: 'coordinator',
    requests: [{ kind: 'approval', prompt: 'Approve coordinator command' }],
    chatId: 'oc_project_coord_1',
    interruptCards: [{
      id: 'native:coord:1',
      requestId: 'req-coord-1',
      chatId: 'oc_project_coord_1',
      cardId: 'IC-COORD-1',
      status: 'pending',
      expiresAt: 888888,
    }],
  }));
  assert.deepEqual(coordFeishuCard.guidance?.destinations, [
    {
      kind: 'project-group',
      label: '项目协调群 · 人工中断卡片',
      target: 'oc_project_coord_1 · 卡片 IC-COORD-1',
      chatId: 'oc_project_coord_1',
      url: 'https://applink.feishu.cn/client/chat/open?openChatId=oc_project_coord_1',
      cardId: 'IC-COORD-1',
      expiresAt: 888888,
    },
  ]);

  const paused = deriveActorOperational(actorInput({
    status: 'paused',
    executionStatus: 'interrupted',
    reason: 'Operator paused for review',
    chatId: null,
    coordinatorChatId: 'oc_project_coord_1',
  }));
  assert.equal(paused.status, 'attention');
  assert.equal(paused.subLabel, '等待人工处理');
  assert.equal(paused.guidance?.prompt, 'Operator paused for review');
  assert.equal(paused.guidance?.destinations[0]?.kind, 'project-group');
  assert.equal(paused.guidance?.destinations[0]?.chatId, 'oc_project_coord_1');
  assert.equal(paused.guidance?.destinations[0]?.url, 'https://applink.feishu.cn/client/chat/open?openChatId=oc_project_coord_1');

  const pausedBlank = deriveActorOperational(actorInput({ status: 'paused', reason: '   ' }));
  assert.equal(pausedBlank.status, 'idle');
});

test('deriveActorOperational maps failed, running, completed, and idle states accurately', () => {
  const failedRetry = deriveActorOperational(actorInput({
    role: 'coordinator',
    status: 'failed',
    executionStatus: 'failed',
    recovery: { attempts: 3, lastError: 'RPC handshake timed out' },
    chatId: 'oc_coord_chat',
  }));
  assert.equal(failedRetry.status, 'failed');
  assert.equal(failedRetry.subLabel, '已重试 3 次');
  assert.equal(failedRetry.guidance?.kind, 'failed');
  assert.equal(failedRetry.guidance?.prompt, 'RPC handshake timed out');
  assert.equal(failedRetry.guidance?.destinations[0]?.kind, 'project-group');

  const failedNoError = deriveActorOperational(actorInput({
    status: 'idle',
    executionStatus: 'failed',
    recovery: { attempts: 0, lastError: null },
  }));
  assert.equal(failedNoError.status, 'failed');
  assert.equal(failedNoError.subLabel, '执行异常');
  assert.equal(failedNoError.guidance?.prompt, '执行异常，已停止自动恢复');

  const running = deriveActorOperational(actorInput({
    status: 'idle',
    executionStatus: 'running',
    formalCompletion: 'delivered',
  }));
  assert.equal(running.status, 'running');
  assert.equal(running.subLabel, '推进中');
  assert.equal(running.guidance, null);

  const delivered = deriveActorOperational(actorInput({ formalCompletion: 'delivered' }));
  assert.equal(delivered.status, 'completed');
  assert.equal(delivered.subLabel, '已交付');

  const terminated = deriveActorOperational(actorInput({ formalCompletion: 'terminated' }));
  assert.equal(terminated.status, 'completed');
  assert.equal(terminated.subLabel, '已终止');

  const dueAt = new Date(2026, 5, 1, 9, 5).getTime();
  const reminded = deriveActorOperational(actorInput({
    status: 'idle',
    nextReminder: { dueAt, text: 'Check CI' },
  }));
  assert.equal(reminded.status, 'idle');
  assert.equal(reminded.subLabel, '定时唤醒 09:05');

  const pending = deriveActorOperational(actorInput({ status: 'pending', executionStatus: 'unbound' }));
  assert.equal(pending.status, 'idle');
  assert.equal(pending.subLabel, '待启动');

  const waiting = deriveActorOperational(actorInput({ status: 'idle', executionStatus: 'completed' }));
  assert.equal(waiting.status, 'idle');
  assert.equal(waiting.subLabel, '运行等待');
});

test('deriveBusinessRollup enforces active urgency precedence, zero-worker idle, awaiting-coordinator invariant, and all 4 closure outcomes', () => {
  const openTask: BusinessRollupTaskInput = {
    declaredStatus: 'open',
    closureOutcome: null,
    statusNote: '',
    summary: 'In progress',
  };

  const noWorkers = deriveBusinessRollup(openTask, []);
  assert.equal(noWorkers.status, 'idle');
  assert.equal(noWorkers.subLabel, '待派发');
  assert.equal(noWorkers.note, '尚未委派 Worker');

  const attn = deriveActorOperational(actorInput({ requests: [{ kind: 'approval', prompt: 'Approve' }] }));
  const fail = deriveActorOperational(actorInput({ status: 'failed' }));
  const run = deriveActorOperational(actorInput({ status: 'running' }));
  const done = deriveActorOperational(actorInput({ formalCompletion: 'delivered' }));

  const mixed = deriveBusinessRollup(openTask, [done, run, fail, attn]);
  assert.equal(mixed.status, 'attention');
  assert.equal(mixed.subLabel, '等待审批');
  assert.deepEqual(mixed.counts, { attention: 1, failed: 1, running: 1, idle: 0, completed: 1 });

  const allCompletedWhileActive = deriveBusinessRollup(openTask, [done, done]);
  assert.equal(allCompletedWhileActive.status, 'idle');
  assert.equal(allCompletedWhileActive.subLabel, '待协调者推进');
  assert.equal(allCompletedWhileActive.note, '子 Worker 已收口，待协调者确认推进或关闭');
  assert.deepEqual(allCompletedWhileActive.counts, { attention: 0, failed: 0, running: 0, idle: 0, completed: 2 });

  const outcomes = [
    ['delivered', '已交付', 'Accepted'],
    ['handed_off', '已转交', 'Handed off to infra team'],
    ['not_needed', '无需处理', 'Duplicate issue'],
    ['abandoned', '已放弃', 'Requirements cancelled'],
  ] as const;
  for (const [closureOutcome, expectedLabel, summary] of outcomes) {
    const rollup = deriveBusinessRollup(
      { declaredStatus: 'closed', closureOutcome, statusNote: '', summary },
      [run, done],
    );
    assert.equal(rollup.status, 'completed');
    assert.equal(rollup.subLabel, expectedLabel);
    assert.equal(rollup.note, summary);
    assert.deepEqual(rollup.counts, { attention: 0, failed: 0, running: 1, idle: 0, completed: 1 });

    const { derived, supervisory } = deriveBusinessSupervisoryState({
      declaredStatus: 'closed',
      statusNote: '',
      closureOutcome,
      summary,
      statusUpdatedAt: 200,
      createdAt: 100,
      updatedAt: 200,
      activeDependencies: [],
      workers: [],
      openDecisions: [],
    });
    assert.equal(derived.declaredStatus, 'closed');
    assert.equal(derived.derivedSubStatus, null);
    assert.equal(supervisory.status, 'archived');
    assert.equal(supervisory.subStatus, closureOutcome);
    assert.equal(supervisory.subLabel, expectedLabel);
    const decSummary = deriveDecisionSummary({
      supervisory,
      declaredStatus: 'closed',
      closureOutcome,
      businessSummary: summary,
      statusUpdatedAt: 200,
    });
    assert.equal(decSummary.text, `${expectedLabel}：${summary}`);
  }
});

test('deriveActorOperational, deriveActorSupervisory, and business state mute superseded failed Workers and keep them from blocking business tasks', () => {
  const openTask: BusinessRollupTaskInput = {
    declaredStatus: 'open',
    closureOutcome: null,
    statusNote: '',
    summary: 'In progress',
  };

  const terminatedFailed = deriveActorOperational(actorInput({
    status: 'failed',
    executionStatus: 'unknown',
    formalCompletion: 'terminated',
    reason: 'thread 操作结果不确定，需核对原资源后恢复，未重复创建',
    recovery: { attempts: 2, lastError: 'RPC failed' },
  }));
  assert.equal(terminatedFailed.status, 'completed');
  assert.equal(terminatedFailed.subLabel, '已终止');
  assert.equal(terminatedFailed.rank, 1);
  assert.equal(terminatedFailed.guidance, null);

  const supersededFailedOp = deriveActorOperational(actorInput({
    status: 'failed',
    executionStatus: 'failed',
    formalCompletion: 'superseded',
    reason: 'Crash before replacement',
    requests: [{ kind: 'approval', prompt: 'Stale approval' }],
    uncertainBarrierCount: 2,
    recovery: { attempts: 3, lastError: 'Fatal crash' },
  }));
  assert.equal(supersededFailedOp.status, 'completed');
  assert.equal(supersededFailedOp.subLabel, '已被替代');
  assert.equal(supersededFailedOp.rank, 1);
  assert.equal(supersededFailedOp.guidance, null);

  const supersededFailedSup = deriveActorSupervisory({
    status: 'failed',
    executionStatus: 'failed',
    formalCompletion: 'superseded',
    reason: 'Crash before replacement',
    requests: [{ id: 'req-stale', kind: 'approval', prompt: 'Stale approval', connectionEpoch: 'ep-1' }],
    uncertainBarrierCount: 2,
    recovery: { attempts: 3, lastError: 'Fatal crash' },
    updatedAt: 200,
    completedAt: 250,
  });
  assert.equal(supersededFailedSup.status, 'archived');
  assert.equal(supersededFailedSup.subStatus, 'superseded');
  assert.equal(supersededFailedSup.subLabel, '已被替代');
  assert.equal(supersededFailedSup.requiresTriage, false);

  const terminatedPaused = deriveActorOperational(actorInput({
    status: 'paused',
    executionStatus: 'interrupted',
    formalCompletion: 'terminated',
    reason: 'Operator paused before replacing Worker',
  }));
  assert.equal(terminatedPaused.status, 'completed');
  assert.equal(terminatedPaused.subLabel, '已终止');
  assert.equal(terminatedPaused.guidance, null);

  const terminatedWithBarrier = deriveActorOperational(actorInput({
    status: 'failed',
    formalCompletion: 'terminated',
    uncertainBarrierCount: 1,
  }));
  assert.equal(terminatedWithBarrier.status, 'attention');
  assert.equal(terminatedWithBarrier.subLabel, '投递屏障阻塞');

  const runningSuccessor = deriveActorOperational(actorInput({ status: 'running', executionStatus: 'running' }));
  const deliveredSuccessor = deriveActorOperational(actorInput({ status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered' }));
  const openFailed = deriveActorOperational(actorInput({ status: 'failed', executionStatus: 'unknown', formalCompletion: 'active' }));

  const handoffRunning = deriveBusinessRollup(openTask, [terminatedFailed, supersededFailedOp, runningSuccessor]);
  assert.equal(handoffRunning.status, 'running');
  assert.equal(handoffRunning.subLabel, '推进中');
  assert.deepEqual(handoffRunning.counts, { attention: 0, failed: 0, running: 1, idle: 0, completed: 2 });

  const handoffDelivered = deriveBusinessRollup(openTask, [terminatedFailed, deliveredSuccessor]);
  assert.equal(handoffDelivered.status, 'idle');
  assert.equal(handoffDelivered.subLabel, '待协调者推进');
  assert.deepEqual(handoffDelivered.counts, { attention: 0, failed: 0, running: 0, idle: 0, completed: 2 });

  const unclosedFailureStillBlocks = deriveBusinessRollup(openTask, [openFailed, deliveredSuccessor]);
  assert.equal(unclosedFailureStillBlocks.status, 'failed');
  assert.deepEqual(unclosedFailureStillBlocks.counts, { attention: 0, failed: 1, running: 0, idle: 0, completed: 1 });

  // Superseded failed worker does NOT trigger blocked/failed in deriveBusinessSupervisoryState
  const supersededSignal = workerSignal({
    taskId: 'w-old-failed',
    assignmentStatus: 'superseded',
    runtimeStatus: 'failed',
    executionStatus: 'failed',
    uncertainBarrierCount: 1,
    recoveryAttempts: 3,
    recoveryLastError: 'Previous attempt crashed',
    updatedAt: 200,
    completedAt: 220,
  });
  const activeSuccessorSignal = workerSignal({
    taskId: 'w-new-running',
    assignmentStatus: 'active',
    runtimeStatus: 'running',
    executionStatus: 'running',
    updatedAt: 300,
  });
  const bizWithSupersededAndRunning = deriveBusinessSupervisoryState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: 'Successor is running',
    statusUpdatedAt: 100,
    createdAt: 100,
    updatedAt: 300,
    activeDependencies: [],
    workers: [supersededSignal, activeSuccessorSignal],
    openDecisions: [],
  });
  assert.equal(bizWithSupersededAndRunning.derived.hasExecutionAnomaly, false);
  assert.equal(bizWithSupersededAndRunning.derived.activeWorkerCount, 1);
  assert.equal(bizWithSupersededAndRunning.supervisory.status, 'in_progress');
  assert.equal(bizWithSupersededAndRunning.supervisory.subStatus, 'running');

  const bizWithOnlySupersededFailed = deriveBusinessSupervisoryState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 100,
    createdAt: 100,
    updatedAt: 250,
    activeDependencies: [],
    workers: [supersededSignal],
    openDecisions: [],
  });
  assert.equal(bizWithOnlySupersededFailed.derived.hasExecutionAnomaly, false);
  assert.equal(bizWithOnlySupersededFailed.derived.derivedSubStatus, 'awaiting_coordinator');
  assert.equal(bizWithOnlySupersededFailed.supervisory.status, 'queued_waiting');
  assert.equal(bizWithOnlySupersededFailed.supervisory.subStatus, 'awaiting_coordinator');
});

test('deriveBusinessSupervisoryState and deriveDecisionSummary surface waiting/blocked statusNote and dependencies', () => {
  const depId = businessTaskIdSchema.parse('business:prereq-1');
  const waitingState = deriveBusinessSupervisoryState({
    declaredStatus: 'waiting',
    statusNote: '等待前置鉴权重构合入后再继续压测',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 400,
    createdAt: 100,
    updatedAt: 400,
    activeDependencies: [{ taskId: depId, title: '鉴权模块重构' }],
    workers: [],
    openDecisions: [],
  });
  assert.equal(waitingState.derived.declaredStatus, 'waiting');
  assert.equal(waitingState.derived.derivedSubStatus, null);
  assert.equal(waitingState.supervisory.status, 'queued_waiting');
  assert.equal(waitingState.supervisory.subStatus, 'waiting');
  assert.equal(waitingState.supervisory.subLabel, '等待中');
  assert.equal(waitingState.supervisory.detail, '等待前置鉴权重构合入后再继续压测');

  const waitingSummary = deriveDecisionSummary({
    supervisory: waitingState.supervisory,
    declaredStatus: 'waiting',
    statusNote: '等待前置鉴权重构合入后再继续压测',
    activeDependencyTitles: ['鉴权模块重构'],
    statusUpdatedAt: 400,
  });
  assert.equal(waitingSummary.sourceKind, 'waiting_condition');
  assert.equal(waitingSummary.text, '等待前置鉴权重构合入后再继续压测');

  const blockedState = deriveBusinessSupervisoryState({
    declaredStatus: 'blocked',
    statusNote: '缺少预发环境数据库只读账号',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 500,
    createdAt: 100,
    updatedAt: 500,
    activeDependencies: [],
    workers: [],
    openDecisions: [],
  });
  assert.equal(blockedState.derived.declaredStatus, 'blocked');
  assert.equal(blockedState.derived.derivedSubStatus, null);
  assert.equal(blockedState.supervisory.status, 'blocked');
  assert.equal(blockedState.supervisory.subStatus, 'declared_blocked');
  assert.equal(blockedState.supervisory.subLabel, '已阻塞');
  assert.equal(blockedState.supervisory.requiresTriage, true);
  assert.equal(blockedState.supervisory.detail, '缺少预发环境数据库只读账号');

  const blockedSummary = deriveDecisionSummary({
    supervisory: blockedState.supervisory,
    declaredStatus: 'blocked',
    statusNote: '缺少预发环境数据库只读账号',
    statusUpdatedAt: 500,
  });
  assert.equal(blockedSummary.sourceKind, 'declared_blocked');
  assert.equal(blockedSummary.text, '缺少预发环境数据库只读账号');

  const idleWorkerState = deriveBusinessSupervisoryState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 200,
    createdAt: 100,
    updatedAt: 200,
    activeDependencies: [],
    openDecisions: [],
    workers: [
      {
        taskId: 'w-old-done',
        assignmentStatus: 'delivered',
        runtimeStatus: 'idle',
        executionStatus: 'completed',
        pendingRequest: null,
        uncertainBarrierCount: 0,
        oldestUncertainBarrierAt: null,
        watchdog: null,
        slotQueued: null,
        nextReminder: null,
        reason: null,
        recoveryAttempts: 0,
        recoveryLastError: null,
        updatedAt: 300,
        completedAt: 300,
      },
      {
        taskId: 'w-idle-active',
        assignmentStatus: 'active',
        runtimeStatus: 'idle',
        executionStatus: 'completed',
        pendingRequest: null,
        uncertainBarrierCount: 0,
        oldestUncertainBarrierAt: null,
        watchdog: null,
        slotQueued: null,
        nextReminder: null,
        reason: null,
        recoveryAttempts: 0,
        recoveryLastError: null,
        updatedAt: 250,
        completedAt: null,
      },
    ],
  });
  assert.equal(idleWorkerState.derived.derivedSubStatus, 'awaiting_coordinator');
  assert.equal(idleWorkerState.supervisory.agingSinceAt, 250, 'agingSinceAt must reflect the idle active worker rather than an older completed worker');
  assert.match(idleWorkerState.supervisory.detail ?? '', /在用执行者已停下/);

  const idleSummary = deriveDecisionSummary({
    supervisory: idleWorkerState.supervisory,
    declaredStatus: 'open',
    idleActiveWorkerCount: 1,
    latestCompletionSummary: '旧执行者已交付',
    latestCompletionAt: 300,
  });
  assert.equal(idleSummary.sourceKind, 'waiting_condition');
  assert.equal(idleSummary.sourceLabel, '闲置待推进');
  assert.match(idleSummary.text, /在用执行者已停下/);

  const completedOnlySummary = deriveDecisionSummary({
    supervisory: {
      ...idleWorkerState.supervisory,
      detail: '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务',
    },
    declaredStatus: 'open',
    idleActiveWorkerCount: 0,
    latestCompletionSummary: '首轮调研已收口',
    latestCompletionAt: 300,
  });
  assert.equal(completedOnlySummary.sourceKind, 'completion');
  assert.equal(completedOnlySummary.sourceLabel, '已完工待收口');
  assert.equal(completedOnlySummary.text, '首轮调研已收口');
});

test('ProjectDashboardReader projects execution profile, interruptCards, nextReminder, operational view, and business rollup without reading execution history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-view-model-reader-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'coord:src', prompt: 'Coordinate App', contextDirectory: root, skillPath: null, createdAt: 10,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', chatId: 'oc_app_coord', updatedAt: 50 });

  const workerA = store.actors.createWorker({
    id: 'w-approval', projectId: 'app', sourceId: 'w-a:src', prompt: 'Run migration',
    dispatchedAt: 20, dispatchRequestId: 'req-a', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: 20,
  });
  const req: PendingRequest = {
    id: 'req-ddl', threadId: 'thr-a', turnId: 'turn-a', kind: 'approval', prompt: 'Approve DDL migration',
    method: 'exec', payload: {}, isBlocking: true, connectionEpoch: 'ep-1',
  };
  const savedA: Task = {
    ...workerA, status: 'paused', executionStatus: 'interrupted', chatId: 'oc_task_a',
    threadId: 'thr-a', threadBackend: 'codex', turnId: 'turn-a', requests: [req], updatedAt: 400,
  };
  store.actors.saveTask(savedA);
  const { cardId } = store.outbox.enqueueApprovalCard({
    actorId: savedA.id, request: req, chatId: 'oc_task_a', groupGeneration: 1, ownerId: 'owner',
  });
  store.outbox.updateInterruptCard(cardId, { cardId: 'IC-9001', status: 'pending' });

  const workerB = store.actors.createWorker({
    id: 'w-reminded', projectId: 'app', sourceId: 'w-b:src', prompt: 'Follow up CI',
    dispatchedAt: 30, dispatchRequestId: 'req-b', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, capability: testExecution.worker, placement: { kind: 'bound', node: 'local' }, createdAt: 30,
  });
  store.actors.saveTask({ ...workerB, status: 'idle', executionStatus: 'idle', chatId: null, updatedAt: 200 });
  const dueAt = new Date(2026, 7, 15, 14, 30).getTime();
  store.mailbox.scheduleReminder({
    id: 'rem-1', projectId: 'app', taskId: workerB.id, requestId: 'rem-req-1',
    dueAt, text: 'Verify nightly build', createdAt: 35, status: 'scheduled',
  });

  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coord.id,
    title: 'Database migration rollout',
    source: { kind: 'manual', createdAt: 15 },
    now: 15,
  });
  const { businessTask: waitingBiz } = store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coord.id,
    title: 'Post-migration benchmark',
    status: 'waiting',
    statusNote: '等待数据库迁移任务完成后开始基准测试',
    waitForTaskIds: [biz.id],
    source: { kind: 'manual', createdAt: 16 },
    now: 16,
  });
  store.projects.assignBusinessTask('app', biz.id, workerA.id, coord.id);
  const assignedBiz = store.projects.assignBusinessTask('app', biz.id, workerB.id, coord.id);
  const newerWorkerTs = assignedBiz.updatedAt + 5_000;
  store.actors.saveTask({ ...savedA, updatedAt: newerWorkerTs });

  const reader = new ProjectDashboardReader(store, feed.execution);
  const overview = reader.overview();
  assert.deepEqual(feed.reads, []);

  const cardA = overview.tasks.find(item => item.id === workerA.id);
  assert.ok(cardA);
  const expectedWorkerExecution = {
    ...testExecution.worker,
    node: 'local',
    allowedEfforts: [...allowedReasoningEfforts(testExecution.worker.backend, testExecution.worker.model)],
    placementStatus: 'bound',
    queuePriority: 'normal',
  };
  assert.deepEqual(cardA.execution, expectedWorkerExecution);
  assert.equal(cardA.interruptCards.length, 1);
  assert.equal(cardA.interruptCards[0]?.cardId, 'IC-9001');
  assert.equal(cardA.operational.status, 'attention');
  assert.equal(cardA.operational.guidance?.destinations[0]?.cardId, 'IC-9001');
  assert.equal(cardA.operational.guidance?.destinations[0]?.url, 'https://applink.feishu.cn/client/chat/open?openChatId=oc_task_a');

  const cardB = overview.tasks.find(item => item.id === workerB.id);
  assert.ok(cardB);
  assert.deepEqual(cardB.nextReminder, { dueAt, text: 'Verify nightly build' });
  assert.equal(cardB.operational.status, 'idle');
  assert.equal(cardB.operational.subLabel, '定时唤醒 14:30');

  const bizCard = overview.businessTasks.find(item => item.id === biz.id);
  assert.ok(bizCard);
  assert.equal(bizCard.updatedAt, newerWorkerTs);
  assert.equal(bizCard.declaredStatus, 'open');
  assert.equal(bizCard.closureOutcome, null);
  assert.equal(bizCard.rollup.status, 'attention');
  assert.equal(bizCard.rollup.subLabel, '等待审批');
  assert.deepEqual(bizCard.rollup.counts, { attention: 1, failed: 0, running: 0, idle: 1, completed: 0 });
  assert.equal('status' in bizCard, false);
  assert.equal('percentage' in bizCard, false);
  assert.deepEqual(bizCard.workers[0]?.execution, expectedWorkerExecution);
  assert.deepEqual(bizCard.workers[0]?.operational, cardA.operational);

  const waitingCard = overview.businessTasks.find(item => item.id === waitingBiz.id);
  assert.ok(waitingCard);
  assert.equal(waitingCard.declaredStatus, 'waiting');
  assert.equal(waitingCard.derivedSubStatus, null);
  assert.equal(waitingCard.statusNote, '等待数据库迁移任务完成后开始基准测试');
  assert.deepEqual(waitingCard.dependencies, [
    { taskId: biz.id, title: 'Database migration rollout', declaredStatus: 'open', satisfiedAt: null },
  ]);
  assert.equal(waitingCard.supervisory.status, 'queued_waiting');
  assert.equal(waitingCard.supervisory.subStatus, 'waiting');
});


test('re-queued workers with status=running and executionStatus=interrupted derive slot_queued rather than running across all derivation layers', () => {
  const queuedInfo: WorkerSlotQueuedInfo = {
    taskId: 'w-requeued',
    node: 'test-perf',
    candidateNodes: ['test-perf'],
    priority: 'normal',
    queuedAt: 5_000,
    nodeStatuses: [{ node: 'test-perf', activeCount: 6, limit: 6 }],
  };
  const formattedReason = formatWorkerSlotQueuedReason(queuedInfo);

  // 1. Authoritative slotQueued signal overrides status=running + executionStatus=interrupted
  const opWithSlot = deriveActorOperational(actorInput({
    status: 'running',
    executionStatus: 'interrupted',
    slotQueued: queuedInfo,
  }));
  assert.equal(opWithSlot.status, 'idle');
  assert.match(opWithSlot.subLabel, /排队等槽位/);

  const supWithSlot = deriveActorSupervisory({
    status: 'running',
    executionStatus: 'interrupted',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: queuedInfo,
    updatedAt: 5_200,
  });
  assert.equal(supWithSlot.status, 'queued_waiting');
  assert.equal(supWithSlot.subStatus, 'slot_queued');
  assert.equal(supWithSlot.subLabel, '排队等槽位');
  assert.equal(supWithSlot.agingSinceAt, 5_000);
  assert.match(supWithSlot.detail ?? '', /test-perf \(6\/6\)/);

  const bizWithSlot = deriveBusinessTaskState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 5_200,
    activeDependencies: [],
    openDecisions: [],
    workers: [
      workerSignal({
        taskId: 'w-requeued',
        runtimeStatus: 'running',
        executionStatus: 'interrupted',
        slotQueued: queuedInfo,
        updatedAt: 5_200,
      }),
    ],
  });
  assert.equal(bizWithSlot.derivedSubStatus, 'in_progress');
  assert.equal(bizWithSlot.subStatus, 'slot_queued');
  assert.equal(bizWithSlot.subLabel, '排队等槽位');
  assert.equal(bizWithSlot.runningWorkerCount, 0);
  assert.equal(bizWithSlot.activeWorkerCount, 1);

  // 2. Reason-only fallback when slotQueued is null and executionStatus !== running
  const opReasonOnly = deriveActorOperational(actorInput({
    status: 'running',
    executionStatus: 'interrupted',
    slotQueued: null,
    reason: formattedReason,
  }));
  assert.equal(opReasonOnly.status, 'idle');
  assert.equal(opReasonOnly.subLabel, '排队等待槽位');

  const supReasonOnly = deriveActorSupervisory({
    status: 'running',
    executionStatus: 'interrupted',
    formalCompletion: 'active',
    reason: formattedReason,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: null,
    updatedAt: 5_300,
  });
  assert.equal(supReasonOnly.status, 'queued_waiting');
  assert.equal(supReasonOnly.subStatus, 'slot_queued');
  assert.equal(supReasonOnly.subLabel, '排队等槽位');
  assert.equal(supReasonOnly.detail, formattedReason);

  const bizReasonOnly = deriveBusinessTaskState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 5_300,
    activeDependencies: [],
    openDecisions: [],
    workers: [
      workerSignal({
        taskId: 'w-requeued-reason',
        runtimeStatus: 'running',
        executionStatus: 'interrupted',
        slotQueued: null,
        reason: formattedReason,
        updatedAt: 5_300,
      }),
    ],
  });
  assert.equal(bizReasonOnly.derivedSubStatus, 'in_progress');
  assert.equal(bizReasonOnly.subStatus, 'slot_queued');
  assert.equal(bizReasonOnly.subLabel, '排队等槽位');
  assert.equal(bizReasonOnly.runningWorkerCount, 0);

  // 3. Stale queued reason while actively executing (executionStatus=running, slotQueued=null) must stay running
  const opStaleReason = deriveActorOperational(actorInput({
    status: 'running',
    executionStatus: 'running',
    slotQueued: null,
    reason: formattedReason,
  }));
  assert.equal(opStaleReason.status, 'running');
  assert.equal(opStaleReason.subLabel, '推进中');

  const supStaleReason = deriveActorSupervisory({
    status: 'running',
    executionStatus: 'running',
    formalCompletion: 'active',
    reason: formattedReason,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: null,
    updatedAt: 5_400,
  });
  assert.equal(supStaleReason.status, 'in_progress');
  assert.equal(supStaleReason.subStatus, 'running');
  assert.equal(supStaleReason.subLabel, '推进中');

  const bizStaleReason = deriveBusinessTaskState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 5_400,
    activeDependencies: [],
    openDecisions: [],
    workers: [
      workerSignal({
        taskId: 'w-actually-running',
        runtimeStatus: 'running',
        executionStatus: 'running',
        slotQueued: null,
        reason: formattedReason,
        updatedAt: 5_400,
      }),
    ],
  });
  assert.equal(bizStaleReason.subStatus, 'running');
  assert.equal(bizStaleReason.runningWorkerCount, 1);

  // 4. Business task with 1 running worker + 1 re-queued worker counts only 1 running worker
  const bizMixed = deriveBusinessTaskState({
    declaredStatus: 'open',
    statusNote: '',
    closureOutcome: null,
    summary: '',
    statusUpdatedAt: 1_000,
    createdAt: 1_000,
    updatedAt: 5_500,
    activeDependencies: [],
    openDecisions: [],
    workers: [
      workerSignal({
        taskId: 'w-running-1',
        runtimeStatus: 'running',
        executionStatus: 'running',
        slotQueued: null,
        updatedAt: 5_500,
      }),
      workerSignal({
        taskId: 'w-requeued-2',
        runtimeStatus: 'running',
        executionStatus: 'interrupted',
        slotQueued: queuedInfo,
        updatedAt: 5_500,
      }),
    ],
  });
  assert.equal(bizMixed.subStatus, 'running');
  assert.equal(bizMixed.subLabel, '推进中');
  assert.equal(bizMixed.runningWorkerCount, 1);
  assert.equal(bizMixed.activeWorkerCount, 2);

  const mixedRollup = deriveBusinessRollup(
    { declaredStatus: 'open', closureOutcome: null, statusNote: '', summary: '' },
    [opStaleReason, opWithSlot],
  );
  assert.equal(mixedRollup.status, 'running');
  assert.deepEqual(mixedRollup.counts, { attention: 0, failed: 0, running: 1, idle: 1, completed: 0 });

  // Blocking anomalies still outrank slot_queued
  const supWatchdogInterrupted = deriveActorSupervisory({
    status: 'running',
    executionStatus: 'interrupted',
    formalCompletion: 'active',
    reason: formattedReason,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: queuedInfo,
    watchdog: {
      taskId: 'w-requeued',
      threadId: 'thr-1',
      turnId: 'turn-1',
      kind: 'inactivity',
      level: 'interrupted',
      sinceAt: 4_000,
      lastActivityAt: 4_000,
      detectedAt: 4_800,
      idleMs: 800,
      stuckTool: null,
      interruptedAt: 4_900,
      message: 'Watchdog interrupted stalled turn',
    },
    updatedAt: 5_600,
  });
  assert.equal(supWatchdogInterrupted.status, 'blocked');
  assert.equal(supWatchdogInterrupted.subStatus, 'watchdog_interrupted');
});

test('ProjectDashboardReader reports slot_queued and activeWorkerCount=0 for business tasks whose workers are re-queued after interruption', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-slot-requeue-reader-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  store.projects.ensureProjectRow({ id: 'perf', name: 'Perf', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord', projectId: 'perf', sourceId: 'coord:src', prompt: 'Coordinate Perf', contextDirectory: root, skillPath: null, createdAt: 10,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', updatedAt: 20 });

  const requeuedWorker = store.actors.createWorker({
    id: 'w-requeued-904',
    projectId: 'perf',
    sourceId: 'w-904:src',
    prompt: 'Run perf case #904',
    dispatchedAt: 30,
    dispatchRequestId: 'req-904',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'test-perf' },
    createdAt: 30,
  });

  const queuedEntry: WorkerSlotQueuedInfo = {
    taskId: requeuedWorker.id,
    node: 'test-perf',
    candidateNodes: ['test-perf'],
    priority: 'normal',
    queuedAt: 200,
    nodeStatuses: [{ node: 'test-perf', activeCount: 6, limit: 6 }],
  };
  store.actors.saveTask({
    ...requeuedWorker,
    status: 'running',
    executionStatus: 'interrupted',
    reason: formatWorkerSlotQueuedReason(queuedEntry),
    updatedAt: 250,
  });

  const { businessTask } = store.projects.createBusinessTask({
    projectId: 'perf',
    coordinatorTaskId: coord.id,
    title: 'Perf case #904',
    source: { kind: 'manual', createdAt: 25 },
    now: 25,
  });
  store.projects.assignBusinessTask('perf', businessTask.id, requeuedWorker.id, coord.id);

  const workerSlots: WorkerSlotStatusSource = {
    revision: () => 1,
    queuedFor: taskId => (taskId === requeuedWorker.id ? queuedEntry : null),
    snapshot: () => ({
      nodes: [
        {
          node: 'test-perf',
          limit: 6,
          runningTaskIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
          runningByProject: { perf: 6 },
          reservedTaskIds: [],
          suspendedTaskIds: [],
          queued: [queuedEntry],
        },
      ],
      sharedQueue: [],
    }),
  };

  const reader = new ProjectDashboardReader(store, feed.execution, undefined, workerSlots);
  const overview = reader.overview();

  const workerCard = overview.tasks.find(item => item.id === requeuedWorker.id);
  assert.ok(workerCard);
  assert.equal(workerCard.operational.status, 'idle');
  assert.match(workerCard.operational.subLabel, /排队等槽位/);
  assert.equal(workerCard.supervisory.status, 'queued_waiting');
  assert.equal(workerCard.supervisory.subStatus, 'slot_queued');
  assert.equal(workerCard.supervisory.subLabel, '排队等槽位');

  const bizCard = overview.businessTasks.find(item => item.id === businessTask.id);
  assert.ok(bizCard);
  assert.equal(bizCard.rollup.counts.running, 0);
  assert.equal(bizCard.rollup.counts.idle, 1);
  assert.equal(bizCard.supervisory.subStatus, 'slot_queued');
  assert.equal(bizCard.supervisory.subLabel, '排队等槽位');

  const supItem = overview.supervisory.items.find(item => item.businessTaskId === businessTask.id);
  assert.ok(supItem);
  assert.equal(supItem.supervisory.subStatus, 'slot_queued');
  assert.equal(supItem.supervisory.subLabel, '排队等槽位');
  assert.equal(supItem.activeWorkerCount, 0);
});
