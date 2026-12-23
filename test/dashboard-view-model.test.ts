import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  OPERATIONAL_STATUS_META,
  deriveActorOperational,
  deriveBusinessRollup,
  type ActorOperationalInput,
} from '../src/dashboard/view-model.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { ControlPlaneStore, V5_SCHEMA_DDL } from '../src/storage/index.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import { businessTaskIdSchema, type BusinessTask, type DecisionInterrupt, type PendingRequest, type Task } from '../src/domain.js';

function actorInput(patch: Partial<ActorOperationalInput> = {}): ActorOperationalInput {
  return {
    role: 'worker',
    status: 'idle',
    executionStatus: 'idle',
    formalCompletion: 'open',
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

test('deriveBusinessRollup enforces active urgency precedence, zero-worker idle, awaiting-archive invariant, and historical tally', () => {
  const active: BusinessTask['lifecycle'] = { kind: 'active', summary: 'In progress', at: 100, authorTaskId: 'coord' };
  const historicalDelivered: BusinessTask['lifecycle'] = { kind: 'historical', outcome: 'delivered', summary: 'Accepted', at: 200, authorTaskId: 'coord' };
  const historicalTerminated: BusinessTask['lifecycle'] = { kind: 'historical', outcome: 'terminated', summary: 'Cancelled', at: 200, authorTaskId: 'coord' };

  const noWorkers = deriveBusinessRollup(active, []);
  assert.equal(noWorkers.status, 'idle');
  assert.equal(noWorkers.subLabel, '待派发');
  assert.equal(noWorkers.note, '尚未委派 Worker');

  const attn = deriveActorOperational(actorInput({ requests: [{ kind: 'approval', prompt: 'Approve' }] }));
  const fail = deriveActorOperational(actorInput({ status: 'failed' }));
  const run = deriveActorOperational(actorInput({ status: 'running' }));
  const done = deriveActorOperational(actorInput({ formalCompletion: 'delivered' }));

  const mixed = deriveBusinessRollup(active, [done, run, fail, attn]);
  assert.equal(mixed.status, 'attention');
  assert.equal(mixed.subLabel, '等待审批');
  assert.deepEqual(mixed.counts, { attention: 1, failed: 1, running: 1, idle: 0, completed: 1 });

  const allCompletedWhileActive = deriveBusinessRollup(active, [done, done]);
  assert.equal(allCompletedWhileActive.status, 'idle');
  assert.equal(allCompletedWhileActive.subLabel, '待验收归档');
  assert.equal(allCompletedWhileActive.note, '子 Worker 已完工，待协调者确认归档');
  assert.deepEqual(allCompletedWhileActive.counts, { attention: 0, failed: 0, running: 0, idle: 0, completed: 2 });

  const archived = deriveBusinessRollup(historicalDelivered, [run, done]);
  assert.equal(archived.status, 'completed');
  assert.equal(archived.subLabel, '已交付');
  assert.equal(archived.note, 'Accepted');
  assert.deepEqual(archived.counts, { attention: 0, failed: 0, running: 1, idle: 0, completed: 1 });

  const terminated = deriveBusinessRollup(historicalTerminated, []);
  assert.equal(terminated.status, 'completed');
  assert.equal(terminated.subLabel, '已终止');
  assert.equal(terminated.note, 'Cancelled');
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
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 20,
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
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 30,
  });
  store.actors.saveTask({ ...workerB, status: 'idle', executionStatus: 'idle', chatId: null, updatedAt: 200 });
  const dueAt = new Date(2026, 7, 15, 14, 30).getTime();
  store.mailbox.scheduleReminder({
    id: 'rem-1', projectId: 'app', taskId: workerB.id, requestId: 'rem-req-1',
    dueAt, text: 'Verify nightly build', createdAt: 35, status: 'scheduled',
  });

  const biz = store.projects.createBusinessTask('app', coord.id, {
    kind: 'coordinator-goal', coordinatorTaskId: coord.id, version: 1, key: 'mig', text: 'Database migration rollout', createdAt: 15,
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
  assert.deepEqual(cardA.execution, {
    ...testExecution.worker,
    node: 'local',
    allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    supportsMidTurnSteer: true,
    defersSteerDuringNativeRequest: false,
  });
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
  assert.equal(bizCard.rollup.status, 'attention');
  assert.equal(bizCard.rollup.subLabel, '等待审批');
  assert.deepEqual(bizCard.rollup.counts, { attention: 1, failed: 0, running: 0, idle: 1, completed: 0 });
  assert.equal('status' in bizCard, false);
  assert.equal('percentage' in bizCard, false);
  assert.deepEqual(bizCard.workers[0]?.execution, {
    ...testExecution.worker,
    node: 'local',
    allowedEfforts: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'],
    supportsMidTurnSteer: true,
    defersSteerDuringNativeRequest: false,
  });
  assert.deepEqual(bizCard.workers[0]?.operational, cardA.operational);
  assert.equal(bizCard.trustLevel, 'supervised');
  assert.equal(bizCard.trustSource, 'project_default');
  assert.equal(bizCard.openDecision, null);
  assert.deepEqual(bizCard.recentDecisions, []);
  assert.equal(overview.pendingNativeApprovals.length, 1);
  assert.equal(overview.pendingNativeApprovals[0]?.requestId, 'req-ddl');
  assert.equal(overview.pendingNativeApprovals[0]?.businessTaskId, biz.id);
  assert.equal(overview.pendingNativeApprovals[0]?.cardId, 'IC-9001');
  assert.deepEqual(reader.inbox('app').pendingNativeApprovals, overview.pendingNativeApprovals);
  assert.deepEqual(reader.inbox('other-project').pendingNativeApprovals, []);
});

test('deriveBusinessRollup classifies open decisions with descriptive subLabels and actionGuidance while preserving native and failed states', () => {
  const active: BusinessTask['lifecycle'] = { kind: 'active', summary: 'In progress', at: 100, authorTaskId: 'coord' };
  const historicalDelivered: BusinessTask['lifecycle'] = { kind: 'historical', outcome: 'delivered', summary: 'Accepted', at: 200, authorTaskId: 'coord' };
  const makeDecision = (patch: Partial<DecisionInterrupt>): DecisionInterrupt => ({
    id: 'dec-1',
    projectId: 'app',
    businessTaskId: businessTaskIdSchema.parse('bt-1'),
    coordinatorId: 'coord',
    kind: 'review',
    reviewStage: 'plan',
    title: 'Confirm implementation plan',
    summary: 'Proceed with Option A over Option B',
    recommendation: 'Option A',
    escalationReason: null,
    brief: null,
    options: [],
    artifacts: [],
    requestId: 'req-1',
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 100,
    updatedAt: 100,
    ...patch,
  });

  const runningWorker = deriveActorOperational(actorInput({ status: 'running' }));
  const failedWorker = deriveActorOperational(actorInput({ status: 'failed' }));

  const planRollup = deriveBusinessRollup(active, [runningWorker], makeDecision({ kind: 'review', reviewStage: 'plan' }));
  assert.equal(planRollup.status, 'attention');
  assert.equal(planRollup.subLabel, '方案拍板');
  assert.equal(planRollup.rank, 5);
  assert.equal(planRollup.actionGuidance?.kind, 'decision');
  assert.equal(planRollup.actionGuidance?.destinations[0]?.kind, 'local-inbox');
  assert.match(planRollup.actionGuidance?.destinations[0]?.url ?? '', /dec-1/);

  const mergeRollup = deriveBusinessRollup(active, [failedWorker], makeDecision({ kind: 'review', reviewStage: 'merge' }));
  assert.equal(mergeRollup.status, 'attention');
  assert.equal(mergeRollup.subLabel, '合并把关');
  assert.equal(mergeRollup.counts.failed, 1);

  const questionRollup = deriveBusinessRollup(active, [], makeDecision({ kind: 'question', reviewStage: null }));
  assert.equal(questionRollup.status, 'attention');
  assert.equal(questionRollup.subLabel, '业务追问');

  const scopeRollup = deriveBusinessRollup(active, [], makeDecision({ kind: 'review', reviewStage: 'scope' }));
  assert.equal(scopeRollup.status, 'attention');
  assert.equal(scopeRollup.subLabel, '范围变更');

  const legacyMdRollup = deriveBusinessRollup(active, [], makeDecision({
    summary: '**【自动档升级原因】** 触发安全边界\n\n## 结论\n采用 `Option A` 方案。第二句不进入标题。',
  }));
  assert.equal(legacyMdRollup.note, '结论 采用 Option A 方案。');
  assert.equal(legacyMdRollup.actionGuidance?.prompt, '结论 采用 Option A 方案。');

  const structuredRollup = deriveBusinessRollup(active, [], makeDecision({
    summary: 'Raw multi-line **fallback** summary',
    brief: {
      headline: '切换至 `brief.headline` 纯文本结论。',
    },
  }));
  assert.equal(structuredRollup.note, '切换至 brief.headline 纯文本结论。');
  assert.equal(structuredRollup.actionGuidance?.prompt, '切换至 brief.headline 纯文本结论。');

  const historicalWithOpen = deriveBusinessRollup(historicalDelivered, [], makeDecision({ kind: 'review', reviewStage: 'plan' }));
  assert.equal(historicalWithOpen.status, 'completed');
  assert.equal(historicalWithOpen.subLabel, '已交付');
});

test('ProjectDashboardReader projects trust levels, decisions, and inbox and degrades gracefully on read-only v5 databases', async t => {
  const v6Root = await mkdtemp(join(tmpdir(), 'dashboard-decisions-v6-'));
  const v5Root = await mkdtemp(join(tmpdir(), 'dashboard-decisions-v5-'));
  const feed = new ExecutionFixture();
  t.after(async () => {
    await rm(v6Root, { recursive: true, force: true });
    await rm(v5Root, { recursive: true, force: true });
  });

  const store = new ControlPlaneStore(v6Root);
  try {
    store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: v6Root, repositories: [], instructions: '' });
    const coord = store.actors.createCoordinator({
      id: 'coord', projectId: 'app', sourceId: 'coord:src', prompt: 'Coordinate App', contextDirectory: v6Root, skillPath: null, createdAt: 10,
    });
    const biz = store.projects.createBusinessTask('app', coord.id, {
      kind: 'coordinator-goal', coordinatorTaskId: coord.id, version: 1, key: 'k1', text: 'Build inbox API', createdAt: 15,
    }, { trustLevel: 'auto', trustSource: 'project_default' });
    store.projects.updateBusinessTaskTrust(biz.id, 'manual', 'manual_override', 25);

    const resolvedOld = store.decisions.createDecision({
      id: 'dec-old',
      projectId: 'app',
      businessTaskId: biz.id,
      coordinatorId: coord.id,
      kind: 'question',
      title: 'Clarify edge case',
      summary: 'Should empty payload fail?',
      recommendation: 'Return 400',
      requestId: 'r-old',
      now: 30,
    }).decision;
    store.decisions.resolveDecision({
      decisionId: resolvedOld.id,
      expectedVersion: 1,
      action: 'answer',
      note: 'Yes return 400',
      channel: 'local_web',
      actorIdentity: 'local:owner',
      idempotencyKey: 'idem-old',
      now: 40,
    });

    const openDec = store.decisions.createDecision({
      id: 'dec-open',
      projectId: 'app',
      businessTaskId: biz.id,
      coordinatorId: coord.id,
      kind: 'review',
      reviewStage: 'merge',
      title: 'Ready to merge',
      summary: 'All checks passed, merge to main?',
      recommendation: 'Approve merge',
      escalationReason: 'Requires final merge review',
      brief: {
        headline: 'All checks passed, ready to merge to main.',
        facts: [{ label: 'Branch', value: 'feat/stream-b', mono: true, tone: 'info' }],
        changes: [{ label: 'UI', text: 'Structured decision drawer' }],
        verification: [{ label: 'Targeted tests', status: 'pass', detail: '12/12 passed' }],
        risks: [{ kind: 'side_effect', text: 'Merges into shared main branch', severity: 'high' }],
        recommendedOptionId: 'opt-merge',
      },
      options: [{ id: 'opt-merge', title: 'Merge PR' }],
      requestId: 'r-open',
      now: 50,
    }).decision;

    const reader = new ProjectDashboardReader(store, feed.execution);
    const overview = reader.overview();
    assert.equal(overview.openDecisions.length, 1);
    assert.equal(overview.openDecisions[0]?.id, openDec.id);
    assert.equal(overview.openDecisions[0]?.presentation.stageLabel, '合并把关');
    assert.equal(overview.openDecisions[0]?.presentation.statusTone, 'warn');
    assert.equal(overview.openDecisions[0]?.presentation.list.lead, 'All checks passed, ready to merge to main.');
    assert.equal(overview.openDecisions[0]?.presentation.list.hasEscalation, true);
    assert.equal(overview.openDecisions[0]?.presentation.list.hasSideEffects, true);
    assert.equal(overview.openDecisions[0]?.presentation.list.hasHighRisk, true);
    assert.equal(overview.openDecisions[0]?.presentation.detail.sbar.legacySummary, null);
    assert.equal(overview.openDecisions[0]?.presentation.detail.recommendationDisclosure.recommendedOptionId, 'opt-merge');

    const legacyClosed = overview.recentDecisions.find(d => d.id === 'dec-old');
    assert.ok(legacyClosed);
    assert.equal(legacyClosed.presentation.stageLabel, '业务追问');
    assert.equal(legacyClosed.presentation.statusTone, 'ok');
    assert.equal(legacyClosed.presentation.list.lead, 'Should empty payload fail?');

    const card = overview.businessTasks.find(item => item.id === biz.id);
    assert.ok(card);
    assert.equal(card.trustLevel, 'manual');
    assert.equal(card.trustSource, 'manual_override');
    assert.equal(card.openDecision?.id, openDec.id);
    assert.deepEqual(card.openDecision?.presentation, overview.openDecisions[0]?.presentation);
    assert.deepEqual(card.recentDecisions?.map(d => d.id), ['dec-open', 'dec-old']);
    assert.deepEqual(card.recentDecisions?.[0]?.presentation, overview.openDecisions[0]?.presentation);
    assert.equal(card.rollup.status, 'attention');
    assert.equal(card.rollup.subLabel, '合并把关');
    assert.equal(card.rollup.note, 'All checks passed, ready to merge to main.');

    const unfilteredInbox = reader.inbox();
    assert.equal(unfilteredInbox.openDecisions, overview.openDecisions);

    const inbox = reader.inbox('app');
    assert.deepEqual(inbox.openDecisions, overview.openDecisions);
    assert.equal(inbox.recentDecisions.length, 2);
    assert.equal(inbox.recentDecisions[0]?.presentation.list.lead, 'All checks passed, ready to merge to main.');
    assert.equal(inbox.businessTasks.length, 1);
  } finally {
    store.close();
  }

  // Legacy v5 read-only database must degrade gracefully with default trust & empty decisions
  const raw = new DatabaseSync(join(v5Root, 'tasks.sqlite'));
  raw.exec(V5_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 5;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p5', 'Proj 5', ?, 100, 100)").run(v5Root);
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('coord-5', 'p5', 'project:p5', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p5.', 100, 100)
  `).run(v5Root);
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    ) VALUES (
      'bt-v5-1', 'p5', 'coord-5', 'Legacy v5 task', 'coordinator-goal', '["coordinator-goal","coord-5","1"]',
      '{"kind":"coordinator-goal","coordinatorTaskId":"coord-5","version":1,"key":"g1","text":"Legacy v5 task","createdAt":100}',
      'active', NULL, 'Active', 100, 'coord-5', 1, 100, 100
    )
  `).run();
  raw.prepare(`
    INSERT INTO business_task_events (
      business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
    ) VALUES ('bt-v5-1', 1, 'created', NULL, NULL, NULL, NULL, 'coord-5', 100)
  `).run();
  raw.close();

  const roV5 = new ControlPlaneStore(v5Root, { readOnly: true });
  try {
    const v5Reader = new ProjectDashboardReader(roV5, feed.execution);
    const v5Overview = v5Reader.overview();
    assert.deepEqual(v5Overview.openDecisions, []);
    assert.equal(v5Overview.businessTasks.length, 1);
    assert.equal(v5Overview.businessTasks[0]?.trustLevel, 'supervised');
    assert.equal(v5Overview.businessTasks[0]?.trustSource, 'project_default');
    assert.equal(v5Overview.businessTasks[0]?.openDecision, null);
    assert.deepEqual(v5Overview.businessTasks[0]?.recentDecisions, []);
    const v5Inbox = v5Reader.inbox();
    assert.deepEqual(v5Inbox.openDecisions, []);
    assert.deepEqual(v5Inbox.recentDecisions, []);
    assert.deepEqual(v5Inbox.pendingNativeApprovals, []);
  } finally {
    roV5.close();
  }
});
