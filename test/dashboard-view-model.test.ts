import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  OPERATIONAL_STATUS_META,
  deriveActorOperational,
  deriveBusinessRollup,
  type ActorOperationalInput,
} from '../src/dashboard/view-model.js';
import { allowedReasoningEfforts } from '../src/execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import type { BusinessTask, PendingRequest, Task } from '../src/domain.js';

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
  assert.equal(allCompletedWhileActive.subLabel, '等待协调者收口');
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

test('deriveActorOperational and deriveBusinessRollup treat formally terminated failed Workers as completed instead of blocking handoff rollups', () => {
  const active: BusinessTask['lifecycle'] = { kind: 'active', summary: 'In progress', at: 100, authorTaskId: 'coord' };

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
  const openFailed = deriveActorOperational(actorInput({ status: 'failed', executionStatus: 'unknown', formalCompletion: 'open' }));

  const handoffRunning = deriveBusinessRollup(active, [terminatedFailed, runningSuccessor]);
  assert.equal(handoffRunning.status, 'running');
  assert.equal(handoffRunning.subLabel, '推进中');
  assert.deepEqual(handoffRunning.counts, { attention: 0, failed: 0, running: 1, idle: 0, completed: 1 });

  const handoffDelivered = deriveBusinessRollup(active, [terminatedFailed, deliveredSuccessor]);
  assert.equal(handoffDelivered.status, 'idle');
  assert.equal(handoffDelivered.subLabel, '等待协调者收口');
  assert.deepEqual(handoffDelivered.counts, { attention: 0, failed: 0, running: 0, idle: 0, completed: 2 });

  const unclosedFailureStillBlocks = deriveBusinessRollup(active, [openFailed, deliveredSuccessor]);
  assert.equal(unclosedFailureStillBlocks.status, 'failed');
  assert.deepEqual(unclosedFailureStillBlocks.counts, { attention: 0, failed: 1, running: 0, idle: 0, completed: 1 });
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
  const expectedWorkerExecution = {
    ...testExecution.worker,
    node: 'local',
    allowedEfforts: [...allowedReasoningEfforts(testExecution.worker.backend, testExecution.worker.model)],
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
  assert.equal(bizCard.rollup.status, 'attention');
  assert.equal(bizCard.rollup.subLabel, '等待审批');
  assert.deepEqual(bizCard.rollup.counts, { attention: 1, failed: 0, running: 0, idle: 1, completed: 0 });
  assert.equal('status' in bizCard, false);
  assert.equal('percentage' in bizCard, false);
  assert.deepEqual(bizCard.workers[0]?.execution, expectedWorkerExecution);
  assert.deepEqual(bizCard.workers[0]?.operational, cardA.operational);
});
