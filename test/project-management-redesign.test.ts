import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  businessTaskIdSchema,
  decisionIdSchema,
  deriveBusinessTaskState,
  type BusinessTaskClosureOutcome,
  type Source,
  type WorkerSignalSnapshot,
} from '../src/domain.js';
import type { ExecutionPort } from '../src/ports.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import type { ProjectToolCallInput } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { createV4Database } from './schema-v4.js';
import { testExecution } from './test-config.js';

class RedesignCodexFake extends CodexFake {
  projectHandler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0] | null = null;
  setProjectHandler(handler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0]): void {
    this.projectHandler = handler;
  }
}

function makeWorkerSignal(overrides: Partial<WorkerSignalSnapshot> = {}): WorkerSignalSnapshot {
  return {
    taskId: 'w-1',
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
    updatedAt: 1000,
    completedAt: null,
    ...overrides,
  };
}

function makeIssue(number: number, changes: Partial<Source> = {}): Source {
  return issue(number, {
    id: `org/app#${number}`,
    repository: 'org/app',
    url: `https://github.com/org/app/issues/${number}`,
    labels: ['coordinate'],
    assignees: [],
    nativeType: 'Feature',
    updatedAt: new Date(Date.UTC(2026, 10, 10, 0, number)).toISOString(),
    ...changes,
  });
}

async function createRuntimeFixture(t: TestContext, options: { issues?: Source[] } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pm-redesign-')));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'app',
      name: 'Application',
      directory: root,
      repositories: [{ name: 'org/app', criteria: { labelsAny: ['coordinate'], taskTypes: null } }],
    }],
  });
  const codex = new RedesignCodexFake();
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  if (options.issues) github.sources = options.issues;

  const loop = new ControlPlaneRuntime(config, { codex, feishu, github }, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  await loop.tick();
  const coordinatorId = loop.store.projects.project('app')!.coordinatorTaskId;

  const call = (toolCall: ProjectToolCallInput, callerId = coordinatorId) => loop.projectCall(callerId, toolCall);

  const settleWorkerIdle = async (workerId: string, finalText = 'Done') => {
    await loop.lanes.drain();
    await loop.tick();
    const threadId = loop.store.actors.task(workerId).threadId;
    assert.ok(threadId, `Worker ${workerId} must have a threadId`);
    codex.complete(threadId, finalText);
    for (let i = 0; i < 6 && loop.store.actors.task(workerId).status !== 'idle'; i++) {
      await loop.tick();
    }
    assert.equal(loop.store.actors.task(workerId).status, 'idle');
    return threadId;
  };

  return { root, config, codex, feishu, github, loop, coordinatorId, call, settleWorkerIdle };
}

test('declared + derived state matrix covers all open sub-states, waiting, blocked, all 4 closure outcomes, overlays, and superseded non-anomaly', () => {
  const base = {
    statusNote: '',
    closureOutcome: null as BusinessTaskClosureOutcome | null,
    summary: '',
    statusUpdatedAt: 1000,
    createdAt: 1000,
    updatedAt: 1000,
    activeDependencies: [] as const,
    openDecisions: [] as const,
  };

  // 1. open + pending_dispatch (no workers)
  const pending = deriveBusinessTaskState({ ...base, declaredStatus: 'open', workers: [] });
  assert.equal(pending.declaredStatus, 'open');
  assert.equal(pending.derivedSubStatus, 'pending_dispatch');
  assert.equal(pending.supervisoryBucket, 'queued_waiting');
  assert.equal(pending.subStatus, 'pending_dispatch');
  assert.equal(pending.needsDecision, false);
  assert.equal(pending.hasExecutionAnomaly, false);

  // 2. open + in_progress (running, pending, slotQueued, nextReminder)
  const running = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({ runtimeStatus: 'running', executionStatus: 'running' })],
  });
  assert.equal(running.derivedSubStatus, 'in_progress');
  assert.equal(running.supervisoryBucket, 'in_progress');
  assert.equal(running.subStatus, 'running');
  assert.equal(running.runningWorkerCount, 1);

  const starting = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({ runtimeStatus: 'pending', executionStatus: 'unbound' })],
  });
  assert.equal(starting.derivedSubStatus, 'in_progress');
  assert.equal(starting.subStatus, 'starting');

  const slotQueued = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({
      slotQueued: {
        taskId: 'w-1',
        node: 'local',
        candidateNodes: ['local'],
        priority: 'normal',
        queuedAt: 900,
        nodeStatuses: [{ node: 'local', activeCount: 2, limit: 2 }],
      },
    })],
  });
  assert.equal(slotQueued.derivedSubStatus, 'in_progress');
  assert.equal(slotQueued.subStatus, 'slot_queued');

  const reminded = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({ nextReminder: { dueAt: 5000, text: 'Recheck CI' } })],
  });
  assert.equal(reminded.derivedSubStatus, 'in_progress');
  assert.equal(reminded.subStatus, 'scheduled_wakeup');

  // 3. open + awaiting_coordinator (worker idle or delivered)
  const awaiting = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({ assignmentStatus: 'delivered', completedAt: 1500 })],
  });
  assert.equal(awaiting.derivedSubStatus, 'awaiting_coordinator');
  assert.equal(awaiting.supervisoryBucket, 'queued_waiting');
  assert.equal(awaiting.subStatus, 'awaiting_coordinator');
  assert.equal(awaiting.priorityOrder, 4);

  // 4. waiting
  const waiting = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'waiting',
    statusNote: '等待前置任务完成',
    activeDependencies: [{ taskId: businessTaskIdSchema.parse('bt-dep'), title: 'Prerequisite' }],
    workers: [],
  });
  assert.equal(waiting.derivedSubStatus, null);
  assert.equal(waiting.supervisoryBucket, 'queued_waiting');
  assert.equal(waiting.subStatus, 'waiting');
  assert.equal(waiting.subLabel, '等待中');
  assert.equal(waiting.detail, '等待前置任务完成');

  // 5. blocked (declared)
  const blocked = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'blocked',
    statusNote: '缺少测试环境凭证',
    workers: [],
  });
  assert.equal(blocked.derivedSubStatus, null);
  assert.equal(blocked.supervisoryBucket, 'blocked');
  assert.equal(blocked.subStatus, 'declared_blocked');
  assert.equal(blocked.subLabel, '已阻塞');
  assert.equal(blocked.detail, '缺少测试环境凭证');

  // 6. closed (all 4 outcomes)
  const expectedLabels: Record<BusinessTaskClosureOutcome, string> = {
    delivered: '已交付',
    handed_off: '已转交',
    not_needed: '无需处理',
    abandoned: '已放弃',
  };
  for (const [outcome, label] of Object.entries(expectedLabels) as Array<[BusinessTaskClosureOutcome, string]>) {
    const closed = deriveBusinessTaskState({
      ...base,
      declaredStatus: 'closed',
      closureOutcome: outcome,
      summary: `Closed with ${outcome}`,
      workers: [makeWorkerSignal({ assignmentStatus: 'terminated', runtimeStatus: 'failed', executionStatus: 'failed' })],
      openDecisions: [{ id: decisionIdSchema.parse('decision:0123456789abcdef01234567'), title: 'Stale', createdAt: 10 }],
    });
    assert.equal(closed.declaredStatus, 'closed');
    assert.equal(closed.derivedSubStatus, null);
    assert.equal(closed.supervisoryBucket, 'archived');
    assert.equal(closed.subStatus, outcome);
    assert.equal(closed.subLabel, label);
    assert.equal(closed.needsDecision, false);
    assert.equal(closed.hasExecutionAnomaly, false);
  }

  // 7. Overlay: needsDecision (open decision or active worker pendingRequest)
  const withDecision = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({ runtimeStatus: 'running', executionStatus: 'running' })],
    openDecisions: [{ id: decisionIdSchema.parse('decision:abcdef0123456789abcdef01'), title: 'Approve rollout', createdAt: 500 }],
  });
  assert.equal(withDecision.needsDecision, true);
  assert.equal(withDecision.supervisoryBucket, 'needs_decision');
  assert.equal(withDecision.subStatus, 'decision');
  assert.equal(withDecision.priorityOrder, 1);

  const withWorkerApproval = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({
      runtimeStatus: 'running',
      executionStatus: 'running',
      pendingRequest: { kind: 'approval', prompt: 'Allow rm?', observedAt: 600 },
    })],
  });
  assert.equal(withWorkerApproval.needsDecision, true);
  assert.equal(withWorkerApproval.supervisoryBucket, 'needs_decision');
  assert.equal(withWorkerApproval.subStatus, 'approval');

  // 8. Overlay: hasExecutionAnomaly from active failed worker vs superseded failed worker NOT raising anomaly
  const activeFailed = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [makeWorkerSignal({ assignmentStatus: 'active', runtimeStatus: 'failed', executionStatus: 'failed', reason: 'OOM' })],
  });
  assert.equal(activeFailed.hasExecutionAnomaly, true);
  assert.equal(activeFailed.supervisoryBucket, 'blocked');
  assert.equal(activeFailed.subStatus, 'failed');

  const supersededFailedWithHealthyReplacement = deriveBusinessTaskState({
    ...base,
    declaredStatus: 'open',
    workers: [
      makeWorkerSignal({ taskId: 'w-old', assignmentStatus: 'superseded', runtimeStatus: 'failed', executionStatus: 'failed', reason: 'Old crash' }),
      makeWorkerSignal({ taskId: 'w-new', assignmentStatus: 'active', runtimeStatus: 'running', executionStatus: 'running' }),
    ],
  });
  assert.equal(supersededFailedWithHealthyReplacement.hasExecutionAnomaly, false);
  assert.equal(supersededFailedWithHealthyReplacement.anomalySummary, null);
  assert.equal(supersededFailedWithHealthyReplacement.supervisoryBucket, 'in_progress');
  assert.equal(supersededFailedWithHealthyReplacement.derivedSubStatus, 'in_progress');
});

test('wait-dependency auto-resolution unblocks only when all prerequisites close, detects cycles, and clears on dispatch', async t => {
  const f = await createRuntimeFixture(t);
  const createTask = async (requestId: string, title: string, extra: Record<string, unknown> = {}) => {
    const res = z.object({ businessTask: z.object({ id: businessTaskIdSchema, declaredStatus: z.string() }) }).parse(
      await f.call({
        tool: 'manage_business_task',
        arguments: { action: 'create', requestId, title, status: 'open', source: { kind: 'manual' }, ...extra } as never,
      }),
    );
    return res.businessTask.id;
  };

  const taskY = await createTask('c-y', 'Prerequisite Y');
  const taskZ = await createTask('c-z', 'Prerequisite Z');
  const taskX = await createTask('c-x', 'Downstream X', {
    status: 'waiting',
    waitingCategory: 'dependency',
    waitingSummary: '等待 Y 与 Z 全部完成',
    statusNote: '补充背景：Y 和 Z 均为底座',
    waitForTaskIds: [taskY, taskZ],
  });

  // Closing only Y leaves X in waiting with no dependency_resolved event yet
  const closeY = z.object({ unblockedTaskIds: z.array(businessTaskIdSchema) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'close-y', businessTaskId: taskY, outcome: 'delivered', summary: 'Y delivered', autoFinishWorkers: false },
  }));
  assert.deepEqual(closeY.unblockedTaskIds, []);
  let xState = f.loop.store.projects.getBusinessTask('app', taskX);
  assert.equal(xState.declaredStatus, 'waiting');
  assert.equal(xState.dependencies.find(d => d.dependsOnTaskId === taskY)?.satisfiedAt !== null, true);
  assert.equal(xState.dependencies.find(d => d.dependsOnTaskId === taskZ)?.satisfiedAt, null);
  assert.equal(
    f.loop.store.mailbox.inputs(f.coordinatorId).some(i => i.provenance.kind === 'agent' && i.provenance.category === 'dependency_resolved'),
    false,
  );

  // Closing Z unblocks X: flips X to open (awaiting_coordinator), clears statusNote, appends dependency_resolved event, and enqueues durable coordinator notification
  const closeZ = z.object({ unblockedTaskIds: z.array(businessTaskIdSchema) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'close-z', businessTaskId: taskZ, outcome: 'delivered', summary: 'Z delivered', autoFinishWorkers: false },
  }));
  assert.deepEqual(closeZ.unblockedTaskIds, [taskX]);
  xState = f.loop.store.projects.getBusinessTask('app', taskX);
  assert.equal(xState.declaredStatus, 'open');
  assert.equal(xState.waitingCategory, null);
  assert.equal(xState.waitingSummary, '');
  assert.equal(xState.statusNote, '');
  assert.ok(xState.dependencies.every(d => d.satisfiedAt !== null));
  assert.ok(xState.history.some(ev => ev.kind === 'dependency_resolved'));

  const depNotices = f.loop.store.mailbox.inputs(f.coordinatorId).filter(
    i => i.provenance.kind === 'agent' && i.provenance.category === 'dependency_resolved',
  );
  assert.equal(depNotices.length, 1);
  assert.ok(depNotices[0]!.message.text.includes(taskX));
  assert.ok(depNotices[0]!.message.text.includes('Prerequisite Z'));

  // Cycle detection: A -> B -> C -> A rejected
  const taskA = await createTask('c-a', 'Cycle A');
  const taskB = await createTask('c-b', 'Cycle B', { status: 'waiting', waitingCategory: 'dependency', waitingSummary: 'Wait A', waitForTaskIds: [taskA] });
  const taskC = await createTask('c-c', 'Cycle C', { status: 'waiting', waitingCategory: 'dependency', waitingSummary: 'Wait B', waitForTaskIds: [taskB] });
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'cycle-self',
      businessTaskId: taskA,
      status: 'waiting',
      waitingCategory: 'dependency',
      waitingSummary: 'Self wait',
      waitForTaskIds: [taskA],
    },
  }), /wait on itself/);
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'cycle-3',
      businessTaskId: taskA,
      status: 'waiting',
      waitingCategory: 'dependency',
      waitingSummary: 'Wait C',
      waitForTaskIds: [taskC],
    },
  }), /Circular wait dependency/);

  // Dispatching a worker directly on waiting taskC flips it back to open and clears active wait deps
  await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'override-wait-c',
      title: 'Proceed on C early',
      prompt: 'Start working on C now.',
      execution: testExecution.worker,
      businessTaskId: taskC,
    },
  });
  const cAfterDispatch = f.loop.store.projects.getBusinessTask('app', taskC);
  assert.equal(cAfterDispatch.declaredStatus, 'open');
  assert.equal(cAfterDispatch.statusNote, '');
  assert.ok(cAfterDispatch.dependencies.every(d => d.satisfiedAt !== null));
});

test('many-to-many issue references allow shared & multi-issue tasks while triage_issues shows only unreferenced tracked open issues', async t => {
  const issue1 = makeIssue(101, { title: 'Shared issue #101' });
  const issue2 = makeIssue(102, { title: 'Second issue #102' });
  const issue3 = makeIssue(103, { title: 'Untriaged open issue #103' });
  const issueClosed = makeIssue(104, { title: 'Closed issue #104', state: 'closed' });
  const f = await createRuntimeFixture(t, { issues: [issue1, issue2, issue3, issueClosed] });
  // Track issueClosed explicitly as a tracked issue that later closed upstream
  f.loop.store.projects.issue('app', issueClosed);

  const firstTask = z.object({
    businessTask: z.object({ id: businessTaskIdSchema, issueIds: z.array(z.string()) }),
    existingTasksForIssues: z.unknown().optional(),
  }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'multi-issue-task',
      title: 'Handle #101 and #102 together',
      issueIds: [issue1.id, issue2.id],
      status: 'open',
      source: { kind: 'issue', issueId: issue1.id },
    },
  }));
  assert.deepEqual(firstTask.businessTask.issueIds.sort(), [issue1.id, issue2.id].sort());
  assert.equal(firstTask.existingTasksForIssues, undefined);

  // Second task referencing the same issue1 succeeds and receives existingTasksForIssues warning
  const secondTask = z.object({
    businessTask: z.object({ id: businessTaskIdSchema, issueIds: z.array(z.string()) }),
    existingTasksForIssues: z.array(z.object({
      issueId: z.string(),
      tasks: z.array(z.object({ id: businessTaskIdSchema, title: z.string() })),
    })),
  }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'shared-issue-task',
      title: 'Follow-up slice for #101',
      issueIds: [issue1.id],
      status: 'open',
      source: { kind: 'issue', issueId: issue1.id },
    },
  }));
  assert.notEqual(secondTask.businessTask.id, firstTask.businessTask.id);
  assert.equal(secondTask.existingTasksForIssues.length, 1);
  assert.equal(secondTask.existingTasksForIssues[0]?.issueId, issue1.id);
  assert.deepEqual(secondTask.existingTasksForIssues[0]?.tasks.map(item => item.id), [firstTask.businessTask.id]);

  // triage_issues lists ONLY issue3 (tracked, open, never referenced by any task)
  const triage = z.object({ total: z.number(), items: z.array(z.object({ id: z.string() })) }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'triage_issues', status: 'active', offset: 0, limit: 20 },
  }));
  assert.equal(triage.total, 1);
  assert.deepEqual(triage.items.map(i => i.id), [issue3.id]);
});

test('all 4 system invariants are enforced atomically end-to-end', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 20) });
  t.after(() => t.mock.timers.reset());

  const f = await createRuntimeFixture(t);

  // --- Invariant 1: dispatch requires businessTaskId XOR newTask ---
  await assert.rejects(f.loop.projects.call(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'inv1-missing',
      title: 'Orphan worker',
      prompt: 'No task provided',
      execution: testExecution.worker,
    },
  }), z.ZodError);

  const btRes = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'inv-bt', title: 'Core deliverable', goal: 'Ship cleanly', status: 'open', source: { kind: 'manual' } },
  }));
  const btId = btRes.businessTask.id;

  await assert.rejects(f.loop.projects.call(f.coordinatorId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'inv1-both',
      title: 'Both task fields',
      prompt: 'Both provided',
      execution: testExecution.worker,
      businessTaskId: btId,
      newTask: { title: 'Duplicate', source: { kind: 'manual' } },
    },
  }), z.ZodError);

  // --- Invariant 2: dispatch with supersedeWorkerId atomically supersedes prior failed worker and clears anomaly ---
  const w1 = z.object({ taskId: z.string() }).parse(await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'inv2-w1',
      title: 'Attempt 1',
      prompt: 'First attempt',
      execution: testExecution.worker,
      businessTaskId: btId,
    },
  }));
  await f.loop.lanes.drain();
  await f.loop.tick();

  // Fail w1
  const w1Task = f.loop.store.actors.task(w1.taskId);
  w1Task.status = 'failed';
  w1Task.executionStatus = 'failed';
  w1Task.reason = 'Fatal toolchain error';
  f.loop.store.actors.saveTask(w1Task);

  const detailBeforeSupersede = z.object({ derived: z.object({ hasExecutionAnomaly: z.boolean() }) }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'task_detail', businessTaskId: btId, status: 'active', offset: 0, limit: 20 },
  }));
  assert.equal(detailBeforeSupersede.derived.hasExecutionAnomaly, true);

  const w2 = z.object({ taskId: z.string(), supersededWorkerId: z.string() }).parse(await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'inv2-w2',
      title: 'Attempt 2',
      prompt: 'Recover from prior failure',
      execution: testExecution.worker,
      businessTaskId: btId,
      supersedeWorkerId: w1.taskId,
    },
  }));
  assert.equal(w2.supersededWorkerId, w1.taskId);
  const w1Ledger = f.loop.store.actors.readCompletion(w1.taskId);
  assert.equal(w1Ledger.lifecycle.kind, 'completed');
  if (w1Ledger.lifecycle.kind === 'completed') assert.equal(w1Ledger.lifecycle.outcome, 'superseded');
  assert.equal(w1Ledger.supersededByTaskId, w2.taskId);

  await f.loop.lanes.drain();
  await f.loop.tick();
  const detailAfterSupersede = z.object({ derived: z.object({ hasExecutionAnomaly: z.boolean(), derivedSubStatus: z.string().nullable() }) }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'task_detail', businessTaskId: btId, status: 'active', offset: 0, limit: 20 },
  }));
  assert.equal(detailAfterSupersede.derived.hasExecutionAnomaly, false);
  assert.equal(detailAfterSupersede.derived.derivedSubStatus, 'in_progress');

  // --- Invariant 3: close rejects running worker, approval-pending worker, unfinished active worker, and open decision ---
  // 3a. Running worker blocks close even with autoFinishWorkers: true
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'inv3-running', businessTaskId: btId, outcome: 'delivered', summary: 'Too early', autoFinishWorkers: true },
  }), /still running/);

  // 3b. Approval-pending worker blocks close even after stopping execution
  const w2Thread = await f.settleWorkerIdle(w2.taskId, 'Finished draft');
  const w2Stored = f.loop.store.actors.task(w2.taskId);
  w2Stored.requests = [{
    id: 'req-approve',
    threadId: w2Thread,
    turnId: 'turn-1',
    kind: 'approval',
    prompt: 'Approve shell?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'ep-1',
  }];
  f.loop.store.actors.saveTask(w2Stored);
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'inv3-approval', businessTaskId: btId, outcome: 'delivered', summary: 'Has pending approval', autoFinishWorkers: true },
  }), /pending requests\/approvals/);

  // Clear pending approval
  w2Stored.requests = [];
  f.loop.store.actors.saveTask(w2Stored);

  // 3c. Unfinished stopped active worker blocks close when autoFinishWorkers is false
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'inv3-active', businessTaskId: btId, outcome: 'delivered', summary: 'Active worker not finished', autoFinishWorkers: false },
  }), /active workers remain unfinished/);

  // 3d. Open decision blocks close unless dismissOpenDecisionsReason supplied
  const openDec = z.object({ decision: z.object({ id: decisionIdSchema }) }).parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'inv3-dec',
      businessTaskId: btId,
      title: 'Confirm release channel',
      summary: 'Need decision',
      options: [{ id: 'a', label: 'A' }],
      mirrorToFeishu: false,
    },
  }));
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'inv3-open-dec', businessTaskId: btId, outcome: 'delivered', summary: 'Has open decision', autoFinishWorkers: true },
  }), /open human decisions exist/);

  // Atomic cleanup succeeds when both flags are supplied
  const closedRes = z.object({
    businessTask: z.object({ declaredStatus: z.literal('closed'), closureOutcome: z.literal('delivered') }),
    autoFinishedWorkerIds: z.array(z.string()),
    dismissedDecisionIds: z.array(z.string()),
  }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'inv3-atomic-close',
      businessTaskId: btId,
      outcome: 'delivered',
      summary: 'Delivered cleanly with atomic cleanup',
      autoFinishWorkers: true,
      dismissOpenDecisionsReason: 'Superseded by final delivery',
    },
  }));
  assert.deepEqual(closedRes.autoFinishedWorkerIds, [w2.taskId]);
  assert.deepEqual(closedRes.dismissedDecisionIds, [openDec.decision.id]);
  assert.equal(f.loop.store.projects.getDecision('app', openDec.decision.id).status, 'dismissed');
  assert.equal(f.loop.store.actors.readCompletion(w2.taskId).lifecycle.kind, 'completed');

  // --- Invariant 4: NO implicit reopen on send_agent_message, workbench follow-up, or due reminder ---
  // Reopen cannot happen while business task is still closed
  await assert.rejects(f.call({
    tool: 'manage_worker',
    arguments: { action: 'reopen', requestId: 'inv4-reopen-closed-bt', workerTaskId: w2.taskId, reason: 'Try reopen under closed task' },
  }), /business task is closed/);

  // 4a. Coordinator send_agent_message wakes delivered worker without changing completion_state
  const startsBeforeMsg = f.codex.starts.filter(s => s.threadId === w2Thread).length;
  await f.call({
    tool: 'send_agent_message',
    arguments: { requestId: 'inv4-agent-msg', taskId: w2.taskId, text: 'Clarify one detail from your report.' },
  });
  await f.loop.lanes.drain();
  await f.loop.tick();
  assert.equal(f.codex.starts.filter(s => s.threadId === w2Thread).length, startsBeforeMsg + 1);
  assert.equal(f.loop.store.actors.isCompleted(w2.taskId), true);
  await f.settleWorkerIdle(w2.taskId, 'Clarified detail.');

  // 4b. Workbench follow-up wakes delivered worker without changing completion_state
  const startsBeforeWorkbench = f.codex.starts.filter(s => s.threadId === w2Thread).length;
  await f.loop.workbench.sendWorkerMessage({
    taskId: w2.taskId,
    idempotencyKey: 'inv4-workbench-q',
    text: 'Which file holds the migration?',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await f.loop.lanes.drain();
  await f.loop.tick();
  assert.equal(f.codex.starts.filter(s => s.threadId === w2Thread).length, startsBeforeWorkbench + 1);
  assert.equal(f.loop.store.actors.isCompleted(w2.taskId), true);
  await f.settleWorkerIdle(w2.taskId, 'src/storage/database.ts');

  // 4c. Due reminder delivered to delivered worker runs a turn without changing completion_state
  const dueAt = Date.now() + 5_000;
  await f.call({
    tool: 'manage_reminder',
    arguments: { action: 'schedule', requestId: 'inv4-rem', dueAt, text: 'Self reminder on delivered worker' },
  }, w2.taskId);
  const startsBeforeRem = f.codex.starts.filter(s => s.threadId === w2Thread).length;
  t.mock.timers.setTime(dueAt);
  await f.loop.tick();
  await f.loop.tick();
  assert.equal(f.codex.starts.filter(s => s.threadId === w2Thread).length, startsBeforeRem + 1);
  assert.equal(f.loop.store.actors.isCompleted(w2.taskId), true);

  // Explicit business task reopen + explicit manage_worker(reopen) returns worker to 'active'
  await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'reopen', requestId: 'inv4-reopen-bt', businessTaskId: btId, status: 'open', summary: 'Need follow-up patch' },
  });
  await f.call({
    tool: 'manage_worker',
    arguments: { action: 'reopen', requestId: 'inv4-reopen-worker', workerTaskId: w2.taskId, reason: 'Continue patch work' },
  });
  assert.equal(f.loop.store.actors.isCompleted(w2.taskId), false);
  assert.equal(f.loop.store.actors.readCompletion(w2.taskId).lifecycle.kind, 'active');
});

test('project_board sorting, filtering, newest-first pagination, worker my_task view, rules, and coordinator hot context', async t => {
  const issueLinked = makeIssue(201, { title: 'Linked feature #201' });
  const issueTriage = makeIssue(202, { title: 'Untriaged feature #202' });
  const f = await createRuntimeFixture(t, { issues: [issueLinked, issueTriage] });

  // Create tasks spanning priorities + archived outcomes
  const btPending = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'b-pending', title: 'Pending dispatch task', status: 'open', source: { kind: 'manual' } },
  })).businessTask.id;

  const btBlocked = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'b-blocked', title: 'Blocked task', status: 'blocked', statusNote: 'Blocked by API', source: { kind: 'manual' } },
  })).businessTask.id;

  const btWithWorker = z.object({ taskId: z.string(), businessTaskId: businessTaskIdSchema }).parse(await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'b-worker-disp',
      title: 'Implement #201',
      prompt: 'Build #201',
      execution: testExecution.worker,
      newTask: {
        title: 'Feature #201 delivery',
        goal: 'Support CSV export with tests',
        summary: 'Implementation started',
        issueIds: [issueLinked.id],
        source: { kind: 'issue', issueId: issueLinked.id },
      },
    },
  }));

  const btNeedsDec = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'b-dec', title: 'Decision task', status: 'open', source: { kind: 'manual' } },
  })).businessTask.id;
  await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'b-dec-req',
      businessTaskId: btNeedsDec,
      title: 'Pick pricing model',
      summary: 'Choose A or B',
      options: [{ id: 'a', label: 'A' }],
      mirrorToFeishu: false,
    },
  });

  // Closed archived tasks with distinct outcomes & timestamps
  const btArch1 = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'b-arch-1', title: 'Older handed off task', status: 'open', source: { kind: 'manual' } },
  })).businessTask.id;
  await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'b-arch-1-close', businessTaskId: btArch1, outcome: 'handed_off', summary: 'Handed to infra team', autoFinishWorkers: false },
  });
  await new Promise(resolve => setTimeout(resolve, 5));
  const btArch2 = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'b-arch-2', title: 'Newer delivered task', status: 'open', source: { kind: 'manual' } },
  })).businessTask.id;
  await f.call({
    tool: 'manage_business_task',
    arguments: { action: 'close', requestId: 'b-arch-2-close', businessTaskId: btArch2, outcome: 'delivered', summary: 'Shipped alpha release', autoFinishWorkers: false },
  });

  // Rules & notes without expectedVersion
  await f.call({
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'r-proj', key: 'testing-standard', kind: 'rule', scope: { kind: 'project' }, text: 'Always run full unit tests.' },
  });
  await f.call({
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'r-coord', key: 'coord-cadence', kind: 'rule', scope: { kind: 'coordinator' }, text: 'Batch non-urgent replies.' },
  });
  await f.call({
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'r-note', key: 'qa-env-ip', kind: 'note', scope: { kind: 'project' }, text: 'QA host is 10.1.2.3.' },
  });
  await f.call({
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'r-old', key: 'deprecated-rule', kind: 'rule', scope: { kind: 'project' }, text: 'Deprecated policy.' },
  });
  await f.call({
    tool: 'manage_project_rule',
    arguments: { action: 'archive', requestId: 'r-old-arch', key: 'deprecated-rule', scope: { kind: 'project' }, reason: 'Replaced' },
  });

  // 1. project_board(active) priority order: needs_decision -> blocked -> in_progress -> pending_dispatch
  await f.loop.lanes.drain();
  await f.loop.tick();
  const activeBoard = z.object({
    total: z.number(),
    items: z.array(z.object({ id: businessTaskIdSchema, supervisoryBucket: z.string() })),
    triageIssueCount: z.number(),
  }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'active', status: 'active', offset: 0, limit: 20 },
  }));
  assert.equal(activeBoard.total, 4);
  assert.equal(activeBoard.triageIssueCount, 1);
  assert.deepEqual(activeBoard.items.map(i => i.id), [btNeedsDec, btBlocked, btWithWorker.businessTaskId, btPending]);

  // 2. project_board(archived) newest-first pagination + closureOutcome & query filter
  const archAll = z.object({
    total: z.number(),
    items: z.array(z.object({ id: businessTaskIdSchema, closureOutcome: z.string() })),
    nextOffset: z.number().nullable(),
  }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'archived', status: 'active', offset: 0, limit: 1 },
  }));
  assert.equal(archAll.total, 2);
  assert.equal(archAll.items[0]?.id, btArch2);
  assert.equal(archAll.nextOffset, 1);

  const archFiltered = z.object({ items: z.array(z.object({ id: businessTaskIdSchema })) }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'archived', closureOutcome: 'handed_off', query: 'infra', status: 'active', offset: 0, limit: 20 },
  }));
  assert.deepEqual(archFiltered.items.map(i => i.id), [btArch1]);

  // 3. project_board(rules) filtering by kind / status / scope
  const activeRulesOnly = z.object({ items: z.array(z.object({ key: z.string() })) }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'rules', kind: 'rule', status: 'active', offset: 0, limit: 20 },
  }));
  assert.deepEqual(activeRulesOnly.items.map(r => r.key).sort(), ['coord-cadence', 'testing-standard']);

  const archivedRulesOnly = z.object({ items: z.array(z.object({ key: z.string() })) }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'rules', status: 'archived', offset: 0, limit: 20 },
  }));
  assert.deepEqual(archivedRulesOnly.items.map(r => r.key), ['deprecated-rule']);

  // 4. Worker project_board(my_task) exposes business task title/goal/summary/linkedIssues/projectRules without coordinator-only or archived rules
  const myTask = z.object({
    businessTask: z.object({
      id: businessTaskIdSchema,
      title: z.string(),
      goal: z.string(),
      summary: z.string(),
      issueIds: z.array(z.string()),
    }),
    linkedIssues: z.array(z.object({ id: z.string() })),
    projectRules: z.array(z.object({ key: z.string(), text: z.string() })),
  }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'my_task', offset: 0, limit: 20 },
  }, btWithWorker.taskId));
  assert.equal(myTask.businessTask.title, 'Feature #201 delivery');
  assert.equal(myTask.businessTask.goal, 'Support CSV export with tests');
  assert.equal(myTask.businessTask.summary, 'Implementation started');
  assert.deepEqual(myTask.linkedIssues.map(i => i.id), [issueLinked.id]);
  assert.deepEqual(myTask.projectRules.map(r => r.key), ['testing-standard']);

  // 5. Coordinator hot context injects Active Board Digest, 24h closures, triageIssueCount, and active rules (excluding note and archived)
  const ctx = f.loop.projects.context(f.coordinatorId);
  assert.ok(ctx.includes('当前活跃任务权威盘面（数据'));
  assert.ok(ctx.includes('Feature #201 delivery'));
  assert.ok(ctx.includes('Newer delivered task'));
  assert.ok(ctx.includes('"triageIssueCount":1'));
  assert.ok(ctx.includes('Always run full unit tests.'));
  assert.ok(ctx.includes('Batch non-urgent replies.'));
  assert.equal(ctx.includes('QA host is 10.1.2.3.'), false);
  assert.equal(ctx.includes('Deprecated policy.'), false);
});

test('host tool call traceability records tool_end events in execution_events on both success and failure', async t => {
  const f = await createRuntimeFixture(t);
  const coordinator = f.loop.store.actors.task(f.coordinatorId);
  assert.ok(coordinator.threadId && f.codex.projectHandler);
  const snap = f.codex.snapshot(coordinator.threadId);
  assert.ok(snap.turnId);

  const publishedEvents: Array<{ taskId: string; kind: string; label: string; text: string }> = [];
  const unsub = f.loop.execution.subscribe(change => {
    if (change.event && change.event.taskId === f.coordinatorId) {
      publishedEvents.push({
        taskId: change.event.taskId,
        kind: change.event.kind,
        label: change.event.label,
        text: change.event.text,
      });
    }
  });
  t.after(unsub);

  // 1. Successful host tool call
  await f.codex.projectHandler({
    threadId: coordinator.threadId,
    turnId: snap.turnId,
    connectionEpoch: 'fake-epoch',
    callId: 'trace-ok-1',
    call: {
      tool: 'manage_business_task',
      arguments: {
        action: 'create',
        requestId: 'trace-create-1',
        title: 'Traced task',
        status: 'open',
        source: { kind: 'manual' },
      },
    },
  });

  // 2. Failing host tool call
  await assert.rejects(f.codex.projectHandler({
    threadId: coordinator.threadId,
    turnId: snap.turnId,
    connectionEpoch: 'fake-epoch',
    callId: 'trace-fail-1',
    call: {
      tool: 'manage_business_task',
      arguments: {
        action: 'close',
        requestId: 'trace-close-missing',
        businessTaskId: businessTaskIdSchema.parse('bt:missing'),
        outcome: 'delivered',
        summary: 'Does not exist',
        autoFinishWorkers: false,
      },
    },
  }));

  const storedEvents = f.loop.store.actors.readExecutionEvents(f.coordinatorId);
  const okEvent = storedEvents.find(ev => ev.itemId === 'host-tool:trace-ok-1');
  const failEvent = storedEvents.find(ev => ev.itemId === 'host-tool:trace-fail-1');

  assert.ok(okEvent, 'successful host tool call must record tool_end in execution_events');
  assert.equal(okEvent.kind, 'tool_end');
  assert.equal(okEvent.label, 'manage_business_task.create · completed');
  const okPayload = JSON.parse(okEvent.text) as { ok: boolean; tool: string; action: string };
  assert.equal(okPayload.ok, true);
  assert.equal(okPayload.tool, 'manage_business_task');
  assert.equal(okPayload.action, 'create');

  assert.ok(failEvent, 'failed host tool call must record tool_end in execution_events');
  assert.equal(failEvent.kind, 'tool_end');
  assert.equal(failEvent.label, 'manage_business_task.close · failed');
  const failPayload = JSON.parse(failEvent.text) as { ok: boolean; tool: string; action: string; error: string };
  assert.equal(failPayload.ok, false);
  assert.equal(failPayload.tool, 'manage_business_task');
  assert.equal(failPayload.action, 'close');
  assert.ok(failPayload.error.length > 0);

  assert.ok(publishedEvents.some(e => e.kind === 'tool_end' && e.label === 'manage_business_task.create · completed'));
  assert.ok(publishedEvents.some(e => e.kind === 'tool_end' && e.label === 'manage_business_task.close · failed'));
});

test('v8 -> v9 migration keeps busy coordinator running on v1 contract and auto-rotates to v2 once its active turn completes', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pm-redesign-v8-busy-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Build a real v8 database containing an idle project coordinator and a busy project coordinator
  await createV4Database(dir);
  {
    const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
    try {
      db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
      db.exec(`
        CREATE TABLE actors__v8 (
          id                              TEXT    PRIMARY KEY,
          project_id                      TEXT    NOT NULL REFERENCES projects(id),
          source_id                       TEXT    NOT NULL UNIQUE,
          role                            TEXT    NOT NULL CHECK (role IN ('coordinator', 'worker')),
          context_directory               TEXT    NOT NULL,
          skill_path                      TEXT,
          lifecycle_status                TEXT    NOT NULL CHECK (lifecycle_status IN ('pending', 'running', 'idle', 'paused', 'failed')),
          execution_status                TEXT    NOT NULL CHECK (execution_status IN ('unbound', 'idle', 'running', 'completed', 'interrupted', 'failed', 'unknown')),
          reason                          TEXT,
          coordinator_prompt              TEXT,
          display_title                   TEXT    CHECK (display_title IS NULL OR length(trim(display_title)) > 0),
          delegation_prompt               TEXT,
          dispatched_at                   INTEGER,
          dispatch_request_id             TEXT,
          dispatched_by_actor_id          TEXT    REFERENCES actors(id),
          issue_id                        TEXT,
          business_task_id                TEXT    REFERENCES business_tasks(id),
          predecessor_actor_id            TEXT    REFERENCES actors(id),
          execution_backend               TEXT    CHECK (execution_backend IS NULL OR execution_backend IN ('codex', 'agy')),
          execution_model                 TEXT,
          execution_effort                TEXT    CHECK (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh')),
          execution_node                  TEXT    CHECK (execution_node IS NULL OR length(trim(execution_node)) > 0),
          chat_id                         TEXT    UNIQUE,
          group_generation                INTEGER NOT NULL DEFAULT 0 CHECK (group_generation >= 0),
          thread_id                       TEXT    UNIQUE,
          thread_backend                  TEXT    CHECK (thread_backend IS NULL OR thread_backend IN ('codex', 'agy')),
          thread_node                     TEXT    CHECK (thread_node IS NULL OR length(trim(thread_node)) > 0),
          turn_id                         TEXT,
          last_handled_turn_id            TEXT,
          session_generation              INTEGER NOT NULL DEFAULT 0 CHECK (session_generation >= 0),
          last_rotated_generation         INTEGER,
          session_turn_count              INTEGER NOT NULL DEFAULT 0 CHECK (session_turn_count >= 0),
          last_counted_turn_id            TEXT,
          delivered_instructions_hash     TEXT,
          last_final_summary              TEXT,
          completion_state                TEXT    NOT NULL DEFAULT 'open' CHECK (completion_state IN ('open', 'delivered', 'terminated')),
          recovery_attempts               INTEGER NOT NULL DEFAULT 0 CHECK (recovery_attempts >= 0),
          recovery_next_attempt_at        INTEGER,
          recovery_last_error             TEXT,
          recovery_interrupted_turn_id    TEXT,
          recovery_last_continuation_seq  INTEGER,
          created_at                      INTEGER NOT NULL,
          updated_at                      INTEGER NOT NULL
        ) STRICT;
        DROP TABLE actors;
        ALTER TABLE actors__v8 RENAME TO actors;
        ALTER TABLE actor_thread_history ADD COLUMN node TEXT NOT NULL DEFAULT 'local';
        ALTER TABLE execution_migrations ADD COLUMN from_node TEXT;
        ALTER TABLE execution_migrations ADD COLUMN to_node TEXT NOT NULL DEFAULT 'local';
        ALTER TABLE execution_migrations ADD COLUMN previous_thread_node TEXT;
        CREATE TABLE execution_events__v8 (
          actor_id        TEXT    NOT NULL REFERENCES actors(id),
          thread_id       TEXT    NOT NULL,
          thread_backend  TEXT    NOT NULL CHECK (thread_backend IN ('codex', 'agy')),
          thread_node     TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(thread_node)) > 0),
          turn_id         TEXT,
          item_id         TEXT,
          event_key       TEXT    NOT NULL,
          seq             INTEGER NOT NULL,
          kind            TEXT    NOT NULL CHECK (kind IN ('agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status', 'plan_update', 'error')),
          label           TEXT    NOT NULL,
          text            TEXT    NOT NULL,
          is_final_answer INTEGER NOT NULL DEFAULT 0 CHECK (is_final_answer IN (0, 1)),
          created_at      INTEGER,
          PRIMARY KEY (actor_id, thread_id, event_key)
        ) STRICT;
        DROP TABLE execution_events;
        ALTER TABLE execution_events__v8 RENAME TO execution_events;
        CREATE TABLE project_decisions (
          id                        TEXT    PRIMARY KEY,
          project_id                TEXT    NOT NULL REFERENCES projects(id),
          coordinator_actor_id      TEXT    NOT NULL REFERENCES actors(id),
          business_task_id          TEXT    REFERENCES business_tasks(id),
          request_id                TEXT    NOT NULL,
          title                     TEXT    NOT NULL CHECK (length(trim(title)) > 0),
          summary                   TEXT    NOT NULL CHECK (length(trim(summary)) > 0),
          options_json              TEXT    NOT NULL,
          status                    TEXT    NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
          resolution_json           TEXT,
          response_idempotency_key  TEXT,
          created_at                INTEGER NOT NULL,
          updated_at                INTEGER NOT NULL,
          UNIQUE (project_id, request_id),
          CHECK ((status = 'open' AND resolution_json IS NULL) OR (status != 'open' AND resolution_json IS NOT NULL))
        ) STRICT;

        INSERT INTO projects (id, name, canonical_directory, created_at, updated_at)
          VALUES ('busy-proj', 'Busy Project', '${dir.replace(/'/g, "''")}', 1, 1);
        INSERT INTO actors (
          id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
          chat_id, thread_id, thread_backend, thread_node, turn_id, session_generation, created_at, updated_at
        ) VALUES (
          'coord-busy', 'busy-proj', 'project:busy-proj:coordinator', 'coordinator', '${join(dir, 'tasks', 'coord-busy').replace(/'/g, "''")}',
          'running', 'running', 'Coordinate busy project',
          'chat-busy', 'thread-busy-v1', 'codex', 'local', 'turn-busy-1', 0, 1, 1
        );
        PRAGMA user_version = 8;
        COMMIT;
      `);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
      db.close();
    }
  }

  // Opening ControlPlaneStore upgrades v8 -> v9 while keeping busy coordinator running on tool_contract_version = 1
  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(store.actors.task('coord-busy').threadId, 'thread-busy-v1');
  assert.equal(store.actors.toolContractVersion('coord-busy'), 1);

  const codex = new RedesignCodexFake();
  const feishu = new FeishuFake();
  feishu.groups.set('coord-busy', 'chat-busy');
  codex.threads.set('thread-busy-v1', {
    threadId: 'thread-busy-v1',
    status: 'running',
    turnId: 'turn-busy-1',
    requests: [],
    outputs: [],
    seenInputIds: [],
    error: null,
  });

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: dir,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'busy-proj', name: 'Busy Project', directory: dir, repositories: [] }],
  });
  const loop = new ControlPlaneRuntime(config, { codex, feishu, github: new GitHubFake() }, store);
  t.after(async () => { await loop.close(); });

  // While turn is still running, tick keeps thread-busy-v1 intact
  await loop.tick();
  assert.equal(loop.store.actors.task('coord-busy').threadId, 'thread-busy-v1');
  assert.equal(loop.store.actors.toolContractVersion('coord-busy'), 1);

  // Once active turn completes, reconciler auto-rotates coordinator to tool_contract_version = 2
  codex.complete('thread-busy-v1', 'Finished legacy v1 turn.');
  codex.onEvent?.({
    threadId: 'thread-busy-v1',
    turnId: 'turn-busy-1',
    itemId: null,
    kind: 'turn_end',
    label: '本轮结束',
    text: 'completed',
    createdAt: Date.now(),
  });
  await loop.lanes.drain();
  await loop.tick();

  const rotated = loop.store.actors.task('coord-busy');
  assert.equal(rotated.status, 'idle');
  assert.equal(rotated.threadId, null);
  assert.equal(loop.store.actors.sessionGeneration('coord-busy'), 1);
  assert.equal(loop.store.actors.toolContractVersion('coord-busy'), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(loop.store.actors.archivedThread('thread-busy-v1')?.archiveReason, 'coordinator_rotation');
});
