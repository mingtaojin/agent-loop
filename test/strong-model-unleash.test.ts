import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  classifyToolEndOutcome,
  ConsecutiveToolFailureGuard,
  normalizeToolFailureBucket,
} from '../src/control/tool-failure-guard.js';
import type { BatchDeliveryReconciliation } from '../src/control/project-commands.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

async function createBatchRuntimeFixture(
  t: TestContext,
  deliveryOverrides?: {
    mode?: 'batch' | 'per_issue' | 'manual';
    batchSize?: number;
    maxWaitMinutes?: number;
    urgentLabels?: string[];
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-unleash-'));
  const repoDir = join(dir, 'repo');
  const dataDir = join(dir, 'data');
  await mkdir(repoDir, { recursive: true });

  const config = configSchema.parse({
    dataDir,
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'opentest',
      name: 'OpenTest',
      directory: await realpath(repoDir),
      repositories: [{ name: 'crysound/OpenTest' }],
      instructions: 'Keep tests clean.',
      delivery: {
        verification: {
          mode: deliveryOverrides?.mode ?? 'batch',
          batchSize: deliveryOverrides?.batchSize ?? 2,
          maxWaitMinutes: deliveryOverrides?.maxWaitMinutes ?? 10,
          urgentLabels: deliveryOverrides?.urgentLabels ?? ['P0', 'urgent'],
        },
      },
    }],
  });

  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const runtime = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await runtime.close();
    runtime.store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  await runtime.projects.ensure();
  const routing = runtime.store.projects.routing('opentest');
  assert.ok(routing);
  return { runtime, github, feishu, codex, coordId: routing.coordinatorTaskId, dataDir };
}

test('P0-3A: complete_task(deliveryReady=true) reconciles batch counts, schedules/reuses/cancels fallback reminders, and signals urgent fast-track', async t => {
  const fx = await createBatchRuntimeFixture(t, { mode: 'batch', batchSize: 2, maxWaitMinutes: 10, urgentLabels: ['P0'] });
  const i1 = issue(801, { id: 'issue-801', repository: 'crysound/OpenTest', title: 'Normal bug 1', labels: ['bug'] });
  const i2 = issue(802, { id: 'issue-802', repository: 'crysound/OpenTest', title: 'Normal bug 2', labels: ['bug'] });
  const i3 = issue(803, { id: 'issue-803', repository: 'crysound/OpenTest', title: 'Urgent crash', labels: ['P0'] });
  fx.runtime.store.projects.issue('opentest', i1, 'project:opentest');
  fx.runtime.store.projects.issue('opentest', i2, 'project:opentest');
  fx.runtime.store.projects.issue('opentest', i3, 'project:opentest');

  const createReadyWorker = async (
    issueObj: typeof i1,
    workerId: string,
    requestId: string,
  ): Promise<{ businessTaskId: string; receipt: { operationId: string; taskId: string; batchDelivery?: BatchDeliveryReconciliation } }> => {
    const biz = fx.runtime.store.projects.createBusinessTask('opentest', fx.coordId, {
      kind: 'issue',
      issueId: issueObj.id,
      repository: issueObj.repository,
      number: issueObj.number,
      url: issueObj.url,
      title: issueObj.title,
    }, { trustLevel: 'auto' });
    const worker = fx.runtime.store.actors.createWorker({
      id: workerId,
      projectId: 'opentest',
      sourceId: `dispatch:${workerId}`,
      prompt: `Fix #${issueObj.number}`,
      dispatchedAt: Date.now(),
      dispatchRequestId: `disp:${workerId}`,
      dispatchedByActorId: fx.coordId,
      contextDirectory: join(fx.dataDir, 'tasks', workerId),
      skillPath: null,
      execution: testExecution.worker,
      businessTaskId: biz.id,
      issueId: issueObj.id,
      createdAt: Date.now(),
    });
    fx.runtime.store.projects.assignBusinessTask('opentest', biz.id, worker.id, fx.coordId);
    fx.runtime.store.actors.saveTask({ ...worker, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });
    const receipt = await fx.runtime.projectAction(fx.coordId, {
      action: 'complete_task',
      requestId,
      taskId: worker.id,
      outcome: 'delivered',
      deliveryReady: true,
      summary: `Done #${issueObj.number}`,
      deliveryReferences: [`branch-fix-${issueObj.number}`],
    }) as { operationId: string; taskId: string; batchDelivery?: BatchDeliveryReconciliation };
    return { businessTaskId: biz.id, receipt };
  };

  // 1. Urgent item bypasses batch accumulation and creates no batch window reminder.
  const urgent = await createReadyWorker(i3, 'worker-803', 'complete-803');
  assert.equal(urgent.receipt.batchDelivery?.status, 'urgent_fast_track');
  assert.equal(fx.runtime.store.mailbox.scheduledReminders().length, 0);

  // 2. First non-urgent item (1/2) automatically schedules one fallback reminder.
  const first = await createReadyWorker(i1, 'worker-801', 'complete-801');
  assert.equal(first.receipt.batchDelivery?.status, 'accumulating');
  assert.equal(first.receipt.batchDelivery?.pendingCount, 1);
  assert.equal(first.receipt.batchDelivery?.batchSize, 2);
  assert.equal(first.receipt.batchDelivery?.autoReminder?.created, true);
  const scheduledAfterFirst = fx.runtime.store.mailbox.scheduledReminders();
  assert.equal(scheduledAfterFirst.length, 1);
  assert.match(scheduledAfterFirst[0]!.requestId, /^auto-batch-window:crysound\/opentest:/);
  assert.match(scheduledAfterFirst[0]!.text, /自动合批窗口到期/);

  // 3. Second non-urgent item (2/2) hits batchSize -> returns ready_by_count and cancels obsolete window reminder.
  const second = await createReadyWorker(i2, 'worker-802', 'complete-802');
  assert.equal(second.receipt.batchDelivery?.status, 'ready_by_count');
  assert.equal(second.receipt.batchDelivery?.pendingCount, 2);
  assert.equal(second.receipt.batchDelivery?.autoReminder, null);
  assert.equal(fx.runtime.store.mailbox.scheduledReminders().length, 0);
});

test('P0-3A: dispatching queued items out via set_business_task_lifecycle cancels residual auto-batch reminder', async t => {
  const fx = await createBatchRuntimeFixture(t, { mode: 'batch', batchSize: 3, maxWaitMinutes: 10 });
  const i1 = issue(811, { id: 'issue-811', repository: 'crysound/OpenTest', title: 'Single queued item', labels: ['bug'] });
  fx.runtime.store.projects.issue('opentest', i1, 'project:opentest');
  const biz = fx.runtime.store.projects.createBusinessTask('opentest', fx.coordId, {
    kind: 'issue',
    issueId: i1.id,
    repository: i1.repository,
    number: i1.number,
    url: i1.url,
    title: i1.title,
  }, { trustLevel: 'auto' });
  const worker = fx.runtime.store.actors.createWorker({
    id: 'worker-811',
    projectId: 'opentest',
    sourceId: 'dispatch:worker-811',
    prompt: 'Fix #811',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'disp:worker-811',
    dispatchedByActorId: fx.coordId,
    contextDirectory: join(fx.dataDir, 'tasks', 'worker-811'),
    skillPath: null,
    execution: testExecution.worker,
    businessTaskId: biz.id,
    issueId: i1.id,
    createdAt: Date.now(),
  });
  fx.runtime.store.projects.assignBusinessTask('opentest', biz.id, worker.id, fx.coordId);
  fx.runtime.store.actors.saveTask({ ...worker, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });

  await fx.runtime.projectAction(fx.coordId, {
    action: 'complete_task',
    requestId: 'complete-811',
    taskId: worker.id,
    outcome: 'delivered',
    deliveryReady: true,
    summary: 'Ready #811',
    deliveryReferences: [],
  });
  assert.equal(fx.runtime.store.mailbox.scheduledReminders().length, 1);

  const latestBiz = fx.runtime.store.projects.listBusinessTasks('opentest').find(item => item.id === biz.id);
  assert.ok(latestBiz);
  await fx.runtime.projectAction(fx.coordId, {
    action: 'set_business_task_lifecycle',
    requestId: 'dispatch-811-now',
    businessTaskId: biz.id,
    expectedVersion: latestBiz.version,
    lifecycle: { kind: 'active', deliveryState: 'dispatched', summary: 'Dispatched manually early' },
  });
  assert.equal(fx.runtime.store.mailbox.scheduledReminders().length, 0);
});

test('P0-3B: ConsecutiveToolFailureGuard tracks per-tool-bucket failures, ignores interleaved edits, and fires once at soft/hard thresholds', () => {
  assert.equal(classifyToolEndOutcome({ kind: 'tool_end', label: '命令 · failed', text: '$ npm test' }), 'failed');
  assert.equal(classifyToolEndOutcome({ kind: 'tool_end', label: '命令 · completed · exit 1', text: '$ npm test' }), 'failed');
  assert.equal(classifyToolEndOutcome({ kind: 'tool_end', label: '命令 · completed · exit 0', text: '$ npm test' }), 'succeeded');
  assert.equal(classifyToolEndOutcome({ kind: 'tool_end', label: '文件变更 · completed', text: 'a.ts' }), 'succeeded');
  assert.equal(classifyToolEndOutcome({ kind: 'tool_end', label: '命令 · cancelled', text: '$ npm test' }), 'ignored');
  assert.equal(normalizeToolFailureBucket({ label: '命令 · completed · exit 1' }), '命令');
  assert.equal(normalizeToolFailureBucket({ label: 'mcp/git · failed' }), 'mcp/git');

  const guard = new ConsecutiveToolFailureGuard({ softThreshold: 5, hardThreshold: 10 });
  const base = { threadId: 'th-1', turnId: 'turn-1', itemId: 'item', createdAt: 1_000 };

  assert.equal(guard.recordEvent('w-1', { ...base, kind: 'turn_start', label: '本轮开始', text: '' }), null);

  for (let i = 1; i <= 4; i++) {
    // Interleaved successful file edits must NOT reset the command failure streak.
    assert.equal(guard.recordEvent('w-1', { ...base, itemId: `edit-${i}`, kind: 'tool_end', label: '文件变更 · completed', text: 'verify.mjs' }), null);
    assert.equal(guard.recordEvent('w-1', { ...base, itemId: `cmd-${i}`, kind: 'tool_end', label: '命令 · failed', text: `$ node verify.mjs #${i}` }), null);
  }
  assert.equal(guard.consecutiveFailures('w-1', '命令'), 4);

  const soft = guard.recordEvent('w-1', { ...base, itemId: 'cmd-5', kind: 'tool_end', label: '命令 · completed · exit 1', text: '$ node verify.mjs #5' });
  assert.equal(soft?.level, 'soft');
  assert.equal(soft?.consecutiveFailures, 5);
  assert.equal(soft?.bucket, '命令');

  for (let i = 6; i <= 9; i++) {
    assert.equal(guard.recordEvent('w-1', { ...base, itemId: `cmd-${i}`, kind: 'tool_end', label: '命令 · failed', text: `$ node verify.mjs #${i}` }), null);
  }
  const hard = guard.recordEvent('w-1', { ...base, itemId: 'cmd-10', kind: 'tool_end', label: '命令 · failed', text: '$ node verify.mjs #10' });
  assert.equal(hard?.level, 'hard');
  assert.equal(hard?.consecutiveFailures, 10);

  // 11th failure does not spam again in the same turn.
  assert.equal(guard.recordEvent('w-1', { ...base, itemId: 'cmd-11', kind: 'tool_end', label: '命令 · failed', text: '$ node verify.mjs #11' }), null);

  // Same-bucket success resets streak; turn_end clears state.
  assert.equal(guard.recordEvent('w-1', { ...base, itemId: 'cmd-ok', kind: 'tool_end', label: '命令 · completed · exit 0', text: '$ node verify.mjs' }), null);
  assert.equal(guard.consecutiveFailures('w-1', '命令'), 0);
  assert.equal(guard.recordEvent('w-1', { ...base, kind: 'turn_end', label: '本轮结束', text: 'completed' }), null);
});

test('P0-3B integration: runtime emits soft mid-turn steer on 5th tool failure and escalates to coordinator mailbox on 10th', async t => {
  const fx = await createBatchRuntimeFixture(t);
  const worker = fx.runtime.store.actors.createWorker({
    id: 'worker-guard-1',
    projectId: 'opentest',
    sourceId: 'dispatch:worker-guard-1',
    prompt: 'Investigate flaky script',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'disp:guard-1',
    dispatchedByActorId: fx.coordId,
    contextDirectory: join(fx.dataDir, 'tasks', 'worker-guard-1'),
    skillPath: null,
    execution: testExecution.worker,
    createdAt: Date.now(),
  });
  const threadId = await fx.codex.createThread({
    taskId: worker.id,
    cwd: fx.dataDir,
    instructions: 'test',
    role: 'worker',
    model: 'test-worker',
    reasoningEffort: 'high',
  });
  fx.runtime.executionRouter.registerThreadBackend(threadId, 'codex', 'local');
  Object.assign(fx.codex.snapshot(threadId), { status: 'running', turnId: 'turn-guard-1' });
  fx.runtime.store.actors.saveTask({
    ...worker,
    threadId,
    threadBackend: 'codex',
    threadNode: 'local',
    turnId: 'turn-guard-1',
    status: 'running',
    executionStatus: 'running',
  });

  const coordEventsBefore = fx.runtime.store.mailbox.inputs(fx.coordId).length;
  for (let i = 1; i <= 5; i++) {
    fx.codex.onEvent?.({
      threadId,
      turnId: 'turn-guard-1',
      itemId: `cmd-${i}`,
      kind: 'tool_end',
      label: '命令 · failed',
      text: `$ node verify-issue-999.mjs #${i}`,
      createdAt: Date.now(),
    });
  }
  await fx.runtime.lanes.drain();

  // 5th failure triggers soft steer directly on the running turn without enqueueing a mailbox wakeup item.
  assert.equal(fx.codex.steers.length, 1);
  assert.match(fx.codex.steers[0]!.input[0]!.kind === 'text' ? fx.codex.steers[0]!.input[0]!.text : '', /自动复盘提醒/);
  assert.equal(fx.runtime.store.mailbox.inputs(worker.id).length, 0);
  assert.equal(fx.runtime.store.mailbox.inputs(fx.coordId).length, coordEventsBefore);

  for (let i = 6; i <= 10; i++) {
    fx.codex.onEvent?.({
      threadId,
      turnId: 'turn-guard-1',
      itemId: `cmd-${i}`,
      kind: 'tool_end',
      label: '命令 · failed',
      text: `$ node verify-issue-999.mjs #${i}`,
      createdAt: Date.now(),
    });
  }
  await fx.runtime.lanes.drain();

  // 10th failure notifies coordinator mailbox once with tool_failure_guard provenance.
  const coordInputsAfter = fx.runtime.store.mailbox.inputs(fx.coordId);
  assert.equal(coordInputsAfter.length, coordEventsBefore + 1);
  const hardNotice = coordInputsAfter[coordInputsAfter.length - 1]!;
  assert.match(hardNotice.message.text, /自动止损告警/);
  assert.match(hardNotice.message.text, /连续失败 10 次/);
  assert.equal(hardNotice.provenance.kind, 'agent');
  if (hardNotice.provenance.kind === 'agent') {
    assert.equal(hardNotice.provenance.category, 'tool_failure_guard');
  }
});

test('P0-4: coordinator & worker prompts remain compact (>50% slimmed) while retaining core guardrails', async () => {
  const coordinatorPrompt = await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8');
  const workerPrompt = await readFile(new URL('../prompts/worker.md', import.meta.url), 'utf8');

  assert.ok(coordinatorPrompt.length <= 2_500, `coordinator.md should stay compact, got ${coordinatorPrompt.length} chars`);
  assert.ok(workerPrompt.length <= 1_400, `worker.md should stay compact, got ${workerPrompt.length} chars`);

  // Core coordinator guardrails retained
  assert.match(coordinatorPrompt, /request_decision/);
  assert.match(coordinatorPrompt, /product_rule_conflict/);
  assert.match(coordinatorPrompt, /escalationReason/);
  assert.match(coordinatorPrompt, /deliveredNow: false/);
  assert.match(coordinatorPrompt, /test-high/);

  // Core worker guardrails retained + tiered poteto-mode (not unconditional mandatory)
  assert.match(workerPrompt, /按需使用 `pstack poteto-mode`/);
  assert.match(workerPrompt, /read-only/);
  assert.match(workerPrompt, /test-high/);
  assert.match(workerPrompt, /连续失败/);
});
