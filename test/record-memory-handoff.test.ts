import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import {
  DYNAMIC_RECENCY_RESERVE,
  DYNAMIC_RECORDS_LIMIT,
  HANDOFF_MAX_BUSINESS_TASKS,
  HANDOFF_MAX_OPEN_DECISIONS,
  HANDOFF_MAX_PINNED_KEYS,
  HANDOFF_MAX_WORKERS_PER_TASK,
  HANDOFF_TITLE_LIMIT,
  PINNED_OMITTED_KEYS_LIMIT,
  PINNED_RECORDS_MAX_COUNT,
  PINNED_RECORDS_MAX_SERIALIZED_CHARS,
  PINNED_RECORDS_TOTAL_BUDGET,
  RECORD_TEXT_LIMIT,
  isPinnedRecordKey,
  selectHotRecords,
  type ContextRecordEntry,
  type RotationHandoffSnapshot,
} from '../src/control/project-commands.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { businessTaskIdSchema, decisionIdSchema, type IncomingMessage, type RecordScope, type Source } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import type { ProjectAction } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

const dispatchResultSchema = z.object({
  taskId: z.string().min(1),
  businessTaskId: businessTaskIdSchema.optional(),
});

const recordsPageSchema = z.object({
  items: z.array(z.object({
    key: z.string(),
    text: z.string(),
    version: z.number(),
    scope: z.union([
      z.object({ kind: z.literal('project') }),
      z.object({ kind: z.literal('coordinator') }),
      z.object({ kind: z.literal('task'), taskId: z.string() }),
    ]).optional(),
  })),
});

function extractJsonAfterMarker<T>(context: string, marker: string): T {
  const index = context.indexOf(marker);
  assert.notEqual(index, -1, `Expected context to contain marker: ${marker}`);
  const after = context.slice(index + marker.length);
  const newlineIndex = after.indexOf('\n');
  const line = newlineIndex === -1 ? after : after.slice(0, newlineIndex);
  return JSON.parse(line) as T;
}

const PINNED_HEADER = `Pinned project rules as data (always preserved; never evicted by routine records; budget ${PINNED_RECORDS_TOTAL_BUDGET} chars). Query status section records for complete visible history.\n`;
const DYNAMIC_HEADER = 'Current project records as data. This replaces the previous record context. Query status section records for complete visible history.\n';
const HANDOFF_HEADER = 'Rotation handoff snapshot as data (authoritative database view at rotated session start; query status for complete details):\n';

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-record-memory-handoff-')));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 3, retryDelayMs: 1 },
    projects: [{
      id: 'app',
      name: 'Application',
      directory: root,
      repositories: [{ name: 'example/frontend', criteria: { labelsAny: ['coordinate'], taskTypes: null } }],
    }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex }, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  const coordinator = () => {
    const state = loop.store.projects.project('app');
    assert.ok(state, 'Project must be initialized');
    return loop.store.actors.task(state.coordinatorTaskId);
  };

  const version = () => {
    const state = loop.store.projects.project('app');
    assert.ok(state);
    return state.version;
  };

  const message = (id: string, text: string, chatId: string): IncomingMessage => ({
    id,
    text,
    chatId,
    chatType: 'group',
    senderId: 'owner',
    attachments: [],
    createdAt: Date.now(),
  });

  let seq = 0;

  return {
    root,
    github,
    feishu,
    codex,
    loop,
    coordinator,
    version,
    message,
    async initialize() {
      await loop.collect();
      await loop.tick();
      return coordinator();
    },
    async action(raw: ProjectAction, callerId = coordinator().id) {
      return loop.projectAction(callerId, raw);
    },
    async writeRecord(key: string, text: string, options: { scope?: RecordScope; callerId?: string; requestId?: string } = {}) {
      const requestId = options.requestId ?? `rec-${++seq}`;
      const callerId = options.callerId ?? coordinator().id;
      return loop.projectAction(callerId, {
        action: 'record',
        requestId,
        expectedVersion: version(),
        key,
        text,
        ...(options.scope ? { scope: options.scope } : {}),
      });
    },
    async dispatchManual(goalText: string, prompt: string, requestId = `disp-${++seq}`) {
      const coord = coordinator();
      const inputId = `goal-msg-${++seq}`;
      loop.store.mailbox.receive(coord.id, {
        id: inputId,
        text: goalText,
        chatId: coord.chatId ?? 'chat-app',
        senderId: 'owner',
        chatType: 'group',
        attachments: [],
        createdAt: Date.now(),
      }, 'user');
      loop.store.mailbox.markInput(inputId, 'delivered');
      const receipt = dispatchResultSchema.parse(await loop.projectAction(coord.id, {
        action: 'dispatch',
        requestId,
        source: { kind: 'input', inputId },
        role: 'worker',
        prompt,
        execution: testExecution.worker,
      }));
      assert.ok(receipt.businessTaskId);
      return { taskId: receipt.taskId, businessTaskId: receipt.businessTaskId };
    },
    async dispatchDirect(prompt: string, requestId = `direct-${++seq}`) {
      const receipt = dispatchResultSchema.parse(await loop.projectAction(coordinator().id, {
        action: 'dispatch',
        requestId,
        role: 'worker',
        prompt,
        execution: testExecution.worker,
      }));
      return receipt.taskId;
    },
    async idleCoordinator() {
      const coord = coordinator();
      assert.ok(coord.threadId);
      codex.complete(coord.threadId, null);
      await loop.tick();
      assert.equal(coordinator().status, 'idle');
    },
  };
}

function projectIssue(number: number, changes: Partial<Source> = {}): Source {
  return issue(number, {
    id: `example/frontend#${number}`,
    repository: 'example/frontend',
    url: `https://github.com/example/frontend/issues/${number}`,
    labels: ['coordinate'],
    assignees: [],
    nativeType: 'Feature',
    ...changes,
  });
}

test('pinned rules survive a flood of routine records with strict coordinator/worker scope isolation', async t => {
  const f = await fixture(t);
  const coord = await f.initialize();

  assert.ok(!f.loop.projects.context(coord.id).includes('Pinned project rules as data'));

  assert.equal(isPinnedRecordKey('rule:deploy'), true);
  assert.equal(isPinnedRecordKey('POLICY:qa'), true);
  assert.equal(isPinnedRecordKey('  Pin:env '), true);
  assert.equal(isPinnedRecordKey('task-01'), false);

  await f.writeRecord('rule:deploy-guard', 'Never deploy without explicit approval.', { scope: { kind: 'project' } });
  await f.writeRecord('rule:deploy-guard', 'Coordinator private deploy appendix.', { scope: { kind: 'coordinator' } });
  await f.writeRecord('policy:branch-naming', 'Coordinator-only branching policy.', { scope: { kind: 'coordinator' } });
  await f.writeRecord('PIN:resource-lock', 'Shared test device requires lock.', { scope: { kind: 'project' } });
  await f.writeRecord('Rule:review-order', 'Coordinator-only review checklist.', { scope: { kind: 'coordinator' } });

  const workerA = await f.dispatchDirect('Worker A task');
  const workerB = await f.dispatchDirect('Worker B task');
  await f.loop.tick();

  for (let i = 1; i <= 15; i += 1) {
    const label = String(i).padStart(2, '0');
    await f.writeRecord(`task-${label}`, `Routine progress update ${label}`, {
      scope: i % 2 === 0 ? { kind: 'project' } : { kind: 'coordinator' },
    });
  }

  await f.writeRecord('rule:worker-local', 'Worker A private scratch rule.', {
    callerId: workerA,
    scope: { kind: 'task', taskId: workerA },
  });
  await f.writeRecord('note:worker-a', 'Worker A progress note.', {
    callerId: workerA,
    scope: { kind: 'task', taskId: workerA },
  });

  const coordContext = f.loop.projects.context(coord.id);
  const coordPinned = extractJsonAfterMarker<ContextRecordEntry[]>(coordContext, PINNED_HEADER);
  const coordDynamic = extractJsonAfterMarker<ContextRecordEntry[]>(coordContext, DYNAMIC_HEADER);

  assert.deepEqual(
    coordPinned.map(r => `${r.scope?.kind}:${r.key}`),
    [
      'project:rule:deploy-guard',
      'coordinator:rule:deploy-guard',
      'coordinator:policy:branch-naming',
      'project:PIN:resource-lock',
      'coordinator:Rule:review-order',
    ],
  );
  assert.equal(coordDynamic.length, DYNAMIC_RECORDS_LIMIT);
  assert.deepEqual(
    coordDynamic.map(r => r.key),
    ['task-08', 'task-09', 'task-10', 'task-11', 'task-12', 'task-13', 'task-14', 'task-15'],
  );
  assert.ok(!coordContext.includes('rule:worker-local'));

  const workerAContext = f.loop.projects.context(workerA);
  const workerAPinned = extractJsonAfterMarker<ContextRecordEntry[]>(workerAContext, PINNED_HEADER);
  const workerADynamic = extractJsonAfterMarker<ContextRecordEntry[]>(workerAContext, DYNAMIC_HEADER);

  assert.deepEqual(workerAPinned.map(r => r.key), ['rule:deploy-guard', 'PIN:resource-lock']);
  assert.ok(!workerAContext.includes('Coordinator private deploy appendix.'));
  assert.ok(!workerAContext.includes('policy:branch-naming'));
  assert.ok(!workerAContext.includes('Rule:review-order'));
  assert.ok(!workerAPinned.some(r => r.key === 'rule:worker-local'));
  assert.deepEqual(
    workerADynamic.map(r => r.key),
    ['task-04', 'task-06', 'task-08', 'task-10', 'task-12', 'task-14', 'rule:worker-local', 'note:worker-a'],
  );

  const workerBContext = f.loop.projects.context(workerB);
  const workerBPinned = extractJsonAfterMarker<ContextRecordEntry[]>(workerBContext, PINNED_HEADER);
  assert.deepEqual(workerBPinned.map(r => r.key), ['rule:deploy-guard', 'PIN:resource-lock']);
  assert.ok(!workerBContext.includes('Coordinator private deploy appendix.'));
  assert.ok(!workerBContext.includes('policy:branch-naming'));
  assert.ok(!workerBContext.includes('Rule:review-order'));
  assert.ok(!workerBContext.includes('rule:worker-local'));
  assert.ok(!workerBContext.includes('note:worker-a'));
});

test('pinned bucket enforces per-record cap, 8000-char text budget, serialized ceiling, and 32-entry cap with overflow notice', async t => {
  const f = await fixture(t);
  const coord = await f.initialize();

  await f.writeRecord('pin:oldest-small', 'a'.repeat(100), { scope: { kind: 'project' } });
  await f.writeRecord('rule:overflow-trigger', 'b'.repeat(1_500), { scope: { kind: 'project' } });
  await f.writeRecord('rule:keep-1', 'c'.repeat(2_500), { scope: { kind: 'project' } });
  await f.writeRecord('policy:keep-2', 'd'.repeat(2_000), { scope: { kind: 'coordinator' } });
  await f.writeRecord('pin:keep-3', 'e'.repeat(2_000), { scope: { kind: 'project' } });
  await f.writeRecord('rule:keep-4', 'f'.repeat(1_500), { scope: { kind: 'coordinator' } });

  const ctx = f.loop.projects.context(coord.id);
  const pinned = extractJsonAfterMarker<ContextRecordEntry[]>(ctx, PINNED_HEADER);
  assert.deepEqual(pinned.map(r => r.key), ['rule:keep-1', 'policy:keep-2', 'pin:keep-3', 'rule:keep-4']);
  const totalPinnedChars = pinned.reduce((sum, entry) => sum + entry.text.length, 0);
  assert.equal(totalPinnedChars, 7_500);
  assert.ok(totalPinnedChars <= PINNED_RECORDS_TOTAL_BUDGET);
  assert.equal(pinned[0]!.text.length, RECORD_TEXT_LIMIT);
  assert.equal(pinned[0]!.truncated, true);
  assert.equal(pinned[1]!.truncated, false);
  assert.ok(
    ctx.includes(
      'Pinned project rules budget notice: omitted 2 older pinned record(s) to stay within the 8000-char pinned budget (keys: ["pin:oldest-small","rule:overflow-trigger"]). Query status section records for full rules.',
    ),
  );

  const fullRecords = recordsPageSchema.parse(
    await f.action({ action: 'status', section: 'records', offset: 0, limit: 100 }),
  );
  assert.equal(fullRecords.items.length, 6);
  const fullKeep1 = fullRecords.items.find(item => item.key === 'rule:keep-1');
  assert.equal(fullKeep1?.text.length, 2_500);

  const f2 = await fixture(t);
  const coord2 = await f2.initialize();
  for (let i = 1; i <= 35; i += 1) {
    const label = String(i).padStart(2, '0');
    await f2.writeRecord(`rule:item-${label}`, `Short rule ${label}`, { scope: { kind: 'project' } });
  }
  const ctx2 = f2.loop.projects.context(coord2.id);
  const pinned2 = extractJsonAfterMarker<ContextRecordEntry[]>(ctx2, PINNED_HEADER);
  assert.equal(pinned2.length, PINNED_RECORDS_MAX_COUNT);
  assert.equal(pinned2[0]!.key, 'rule:item-04');
  assert.equal(pinned2.at(-1)!.key, 'rule:item-35');
  assert.ok(
    ctx2.includes(
      'Pinned project rules budget notice: omitted 3 older pinned record(s) to stay within the 8000-char pinned budget (keys: ["rule:item-01","rule:item-02","rule:item-03"]). Query status section records for full rules.',
    ),
  );

  const escapeHeavyRecords = Array.from({ length: 32 }, (_, idx) => ({
    requestId: `esc-${idx + 1}`,
    key: `rule:${'k'.repeat(450)}-${String(idx + 1).padStart(2, '0')}`,
    text: '"'.repeat(250),
    version: idx + 1,
    authorTaskId: coord2.id,
    createdAt: idx + 1,
    scope: { kind: 'project' as const },
  }));
  const boundedEscape = selectHotRecords(escapeHeavyRecords);
  assert.ok(JSON.stringify(boundedEscape.pinned).length <= PINNED_RECORDS_MAX_SERIALIZED_CHARS);
  assert.ok(boundedEscape.omittedPinnedCount > 0);
  assert.ok(boundedEscape.omittedPinnedKeys.every(key => key.length <= 129));

  const syntheticRecords = Array.from({ length: PINNED_RECORDS_MAX_COUNT + PINNED_OMITTED_KEYS_LIMIT + 3 }, (_, idx) => ({
    requestId: `req-${idx + 1}`,
    key: `pin:k-${String(idx + 1).padStart(3, '0')}`,
    text: `Rule ${idx + 1}`,
    version: idx + 1,
    authorTaskId: coord2.id,
    createdAt: idx + 1,
    scope: { kind: 'project' as const },
  }));
  const selected = selectHotRecords(syntheticRecords);
  assert.equal(selected.pinned.length, PINNED_RECORDS_MAX_COUNT);
  assert.equal(selected.omittedPinnedCount, PINNED_OMITTED_KEYS_LIMIT + 3);
  assert.equal(selected.omittedPinnedKeys.length, PINNED_OMITTED_KEYS_LIMIT);
  assert.equal(selected.omittedPinnedMore, 3);
  assert.equal(selected.pinnedTotalCount, syntheticRecords.length);
  assert.equal(selected.allPinnedKeys.length, syntheticRecords.length);
});

test('dynamic active bucket prioritizes active business task records while preserving latest recency reserve and issue boundaries', async t => {
  const f = await fixture(t);
  f.github.sources = [
    projectIssue(4, { title: 'Short issue number boundary' }),
    projectIssue(42, { title: 'Fix billing race' }),
  ];
  const coord = await f.initialize();

  await f.writeRecord('goal:checkout-refactor', 'Refactor checkout flow end-to-end.', { scope: { kind: 'project' } });
  const goalVersion = f.version();
  const activeGoalDispatch = dispatchResultSchema.parse(await f.action({
    action: 'dispatch',
    requestId: 'disp-goal',
    source: { kind: 'project-record', version: goalVersion, key: 'goal:checkout-refactor' },
    role: 'worker',
    prompt: 'Execute checkout refactor',
    execution: testExecution.worker,
  }));
  assert.ok(activeGoalDispatch.businessTaskId);

  const activeIssueDispatch = dispatchResultSchema.parse(await f.action({
    action: 'dispatch',
    requestId: 'disp-issue-4',
    source: { kind: 'issue', issueId: 'example/frontend#4' },
    role: 'worker',
    prompt: 'Fix issue 4',
    execution: testExecution.worker,
  }));
  assert.ok(activeIssueDispatch.businessTaskId);

  const historical = await f.dispatchManual('Old migration task', 'Run old migration');
  const histBt = f.loop.store.projects.getBusinessTask('app', historical.businessTaskId);
  await f.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-hist',
    businessTaskId: histBt.id,
    expectedVersion: histBt.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Completed long ago' },
  });

  await f.writeRecord('progress:active-bt-id', `Tracking ${activeGoalDispatch.businessTaskId}`, { scope: { kind: 'coordinator' } });
  await f.writeRecord('progress:active-worker', `Worker ${activeIssueDispatch.taskId} notes`, { scope: { kind: 'project' } });
  await f.writeRecord('progress:active-issue-4', 'Linked to example/frontend#4 repro', { scope: { kind: 'project' } });
  await f.writeRecord('progress:unrelated-issue-42', 'Unrelated note mentioning example/frontend#42 only', { scope: { kind: 'project' } });
  await f.writeRecord('progress:historical-bt', `Old record for ${historical.businessTaskId}`, { scope: { kind: 'project' } });

  await f.writeRecord('worker1:early-plan', 'My early implementation plan', {
    callerId: activeGoalDispatch.taskId,
    scope: { kind: 'task', taskId: activeGoalDispatch.taskId },
  });

  for (let i = 1; i <= 10; i += 1) {
    const label = String(i).padStart(2, '0');
    await f.writeRecord(`routine-${label}`, `Unrelated routine note ${label}`, { scope: { kind: 'project' } });
  }

  const coordCtx = f.loop.projects.context(coord.id);
  const coordDynamic = extractJsonAfterMarker<ContextRecordEntry[]>(coordCtx, DYNAMIC_HEADER);
  assert.equal(coordDynamic.length, DYNAMIC_RECORDS_LIMIT);
  assert.deepEqual(
    coordDynamic.map(r => r.key),
    [
      'goal:checkout-refactor',
      'progress:active-bt-id',
      'progress:active-worker',
      'progress:active-issue-4',
      'routine-07',
      'routine-08',
      'routine-09',
      'routine-10',
    ],
  );
  assert.ok(!coordDynamic.some(r => r.key === 'progress:unrelated-issue-42'));
  assert.ok(!coordDynamic.some(r => r.key === 'progress:historical-bt'));

  const workerCtx = f.loop.projects.context(activeGoalDispatch.taskId);
  const workerDynamic = extractJsonAfterMarker<ContextRecordEntry[]>(workerCtx, DYNAMIC_HEADER);
  assert.deepEqual(
    workerDynamic.map(r => r.key),
    [
      'goal:checkout-refactor',
      'worker1:early-plan',
      'routine-05',
      'routine-06',
      'routine-07',
      'routine-08',
      'routine-09',
      'routine-10',
    ],
  );

  for (let i = 1; i <= 9; i += 1) {
    await f.writeRecord(`active-flood-${i}`, `Update for ${activeGoalDispatch.businessTaskId} step ${i}`, { scope: { kind: 'project' } });
  }
  await f.writeRecord('next-steps', 'URGENT: user paused all deployments until tomorrow.', { scope: { kind: 'coordinator' } });
  await f.writeRecord('user-pref', 'Keep updates concise.', { scope: { kind: 'coordinator' } });

  const afterFloodDynamic = extractJsonAfterMarker<ContextRecordEntry[]>(
    f.loop.projects.context(coord.id),
    DYNAMIC_HEADER,
  );
  assert.equal(afterFloodDynamic.length, DYNAMIC_RECORDS_LIMIT);
  assert.deepEqual(
    afterFloodDynamic.slice(-DYNAMIC_RECENCY_RESERVE).map(r => r.key),
    ['next-steps', 'user-pref'],
  );
  assert.deepEqual(
    afterFloodDynamic.slice(0, DYNAMIC_RECORDS_LIMIT - DYNAMIC_RECENCY_RESERVE).map(r => r.key),
    ['active-flood-4', 'active-flood-5', 'active-flood-6', 'active-flood-7', 'active-flood-8', 'active-flood-9'],
  );
});

test('session rotation injects authoritative handoff snapshot once per rotated thread and converges on steers, retries, and later turns', async t => {
  const f = await fixture(t);
  f.loop.projects.coordinatorTurnLimit = 2;
  const coord = await f.initialize();
  const firstThread = coord.threadId!;
  assert.ok(firstThread);

  const bt1 = await f.dispatchManual('Build payment gateway\n  integration', 'Implement payment gateway');
  const bt2 = await f.dispatchManual('Audit webhook security', 'Audit webhooks');
  await f.loop.tick();
  await f.action({
    action: 'complete_task',
    requestId: 'complete-bt2-worker',
    taskId: bt2.taskId,
    outcome: 'delivered',
    summary: 'Audit finished',
    deliveryReferences: ['pr#101'],
  });

  const btHist = await f.dispatchManual('Legacy cleanup', 'Clean legacy');
  const histObj = f.loop.store.projects.getBusinessTask('app', btHist.businessTaskId);
  await f.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-bt-hist',
    businessTaskId: histObj.id,
    expectedVersion: histObj.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Archived' },
  });

  const openDecisionRes = z.object({ decision: z.object({ id: decisionIdSchema }) }).parse(await f.action({
    action: 'request_decision',
    requestId: 'dec-open-1',
    businessTaskId: bt1.businessTaskId,
    title: 'Choose settlement\n currency',
    summary: 'USD vs EUR default',
    options: [
      { id: 'usd', label: 'USD', recommended: true },
      { id: 'eur', label: 'EUR' },
    ],
    mirrorToFeishu: false,
  }));
  const resolvedDecisionRes = z.object({ decision: z.object({ id: decisionIdSchema }) }).parse(await f.action({
    action: 'request_decision',
    requestId: 'dec-resolved-1',
    title: 'Old resolved choice',
    summary: 'Already decided',
    options: [{ id: 'yes', label: 'Yes' }],
    mirrorToFeishu: false,
  }));
  await f.action({
    action: 'resolve_decision',
    requestId: 'resolve-dec-1',
    decisionId: resolvedDecisionRes.decision.id,
    outcome: 'resolved',
    selectedOptionId: 'yes',
    note: 'Approved by owner',
  });

  await f.writeRecord('rule:no-force-push', 'Never force push main.', { scope: { kind: 'project' } });
  await f.writeRecord('policy:qa-signoff', 'QA must sign off before release.', { scope: { kind: 'coordinator' } });

  await f.action({
    action: 'schedule_reminder',
    requestId: 'rem-1',
    dueAt: Date.now() + 60 * 60 * 1000,
    text: 'Check staging telemetry',
  });

  await f.idleCoordinator();
  await f.loop.receive(f.message('pre-rotate-turn-2', 'Hit rotation threshold.', coord.chatId!));
  await f.idleCoordinator();

  const rotatedIdle = f.loop.store.actors.task(coord.id);
  assert.equal(rotatedIdle.status, 'idle');
  assert.equal(rotatedIdle.threadId, null);
  assert.deepEqual(f.loop.store.actors.coordinatorRotationState(coord.id), {
    sessionGeneration: 1,
    lastRotatedGeneration: 1,
    sessionTurnCount: 0,
    executionStatus: 'completed',
    turnId: null,
  });

  await f.loop.receive(f.message('gen1-turn0', 'Resume after rotation.', coord.chatId!));
  const turn0Start = f.codex.starts.at(-1);
  assert.equal(turn0Start?.deliveryId, 'gen1-turn0');
  const turn0Context = turn0Start?.additionalContext ?? '';
  assert.ok(turn0Context.includes('Coordinator session generation: 1'));
  assert.ok(turn0Context.includes(HANDOFF_HEADER));

  const snapshot = extractJsonAfterMarker<RotationHandoffSnapshot>(turn0Context, HANDOFF_HEADER);
  assert.equal(snapshot.generation, 1);
  assert.equal(snapshot.totalActiveBusinessTasks, 2);
  assert.equal(snapshot.activeBusinessTasksTruncated, false);
  assert.equal(snapshot.activeBusinessTasks.length, 2);

  const snapBt1 = snapshot.activeBusinessTasks.find(item => item.id === bt1.businessTaskId);
  const snapBt2 = snapshot.activeBusinessTasks.find(item => item.id === bt2.businessTaskId);
  assert.ok(snapBt1 && snapBt2);
  assert.equal(snapBt1.title, 'Build payment gateway integration');
  assert.equal(snapBt1.status, 'active');
  assert.equal(snapBt1.workers.length, 1);
  assert.equal(snapBt1.workers[0]!.taskId, bt1.taskId);
  assert.equal(snapBt1.workers[0]!.completion, 'open');
  assert.equal(snapBt1.workers[0]!.node, 'local');

  assert.equal(snapBt2.workers.length, 1);
  assert.equal(snapBt2.workers[0]!.taskId, bt2.taskId);
  assert.equal(snapBt2.workers[0]!.completion, 'delivered');
  assert.equal(snapBt2.workers[0]!.node, 'local');

  assert.equal(snapshot.totalOpenDecisions, 1);
  assert.equal(snapshot.openDecisionsTruncated, false);
  assert.deepEqual(snapshot.openDecisions, [{
    id: openDecisionRes.decision.id,
    title: 'Choose settlement currency',
    businessTaskId: bt1.businessTaskId,
  }]);

  assert.deepEqual(snapshot.pinnedRuleKeys, ['rule:no-force-push', 'policy:qa-signoff']);
  assert.equal(snapshot.loadedPinnedRuleCount, 2);
  assert.equal(snapshot.totalPinnedRules, 2);
  assert.equal(snapshot.pinnedRulesTruncated, false);
  assert.equal(snapshot.scheduledReminderCount, 1);
  assert.equal(snapshot.authoritativeNote, 'Authoritative database snapshot at rotated session start. Query status for complete details.');

  await f.loop.receive(f.message('gen1-turn0-steer', 'Add minor follow-up during turn 0.', coord.chatId!));
  const steerCall = f.codex.steers.at(-1);
  assert.equal(steerCall?.deliveryId, 'gen1-turn0-steer');
  assert.ok((steerCall?.additionalContext ?? '').includes('Coordinator session generation: 1'));
  assert.ok((steerCall?.additionalContext ?? '').includes('rule:no-force-push'));
  assert.ok(!(steerCall?.additionalContext ?? '').includes('Rotation handoff snapshot as data'));

  const gen1Thread = f.loop.store.actors.task(coord.id).threadId!;
  await f.codex.interrupt({ threadId: gen1Thread, turnId: f.codex.snapshot(gen1Thread).turnId! });
  await f.loop.tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  await f.loop.tick();
  const retryStart = f.codex.starts.at(-1);
  assert.ok(retryStart && retryStart.deliveryId !== 'gen1-turn0');
  assert.equal(f.loop.store.actors.coordinatorRotationState(coord.id).sessionTurnCount, 0);
  assert.ok(!(retryStart.additionalContext ?? '').includes('Rotation handoff snapshot as data'));

  await f.idleCoordinator();
  assert.equal(f.loop.store.actors.coordinatorRotationState(coord.id).sessionTurnCount, 1);

  await f.loop.receive(f.message('gen1-turn1', 'Second turn after rotation.', coord.chatId!));
  const turn1Start = f.codex.starts.at(-1);
  assert.equal(turn1Start?.deliveryId, 'gen1-turn1');
  const turn1Context = turn1Start?.additionalContext ?? '';
  assert.ok(turn1Context.includes('Coordinator session generation: 1'));
  assert.ok(turn1Context.includes('rule:no-force-push'));
  assert.ok(!turn1Context.includes('Rotation handoff snapshot as data'));

  await f.idleCoordinator();
  assert.equal(f.loop.store.actors.sessionGeneration(coord.id), 2);
  await f.loop.receive(f.message('gen2-turn0', 'First turn of generation 2.', coord.chatId!));
  const gen2Start = f.codex.starts.at(-1);
  assert.equal(gen2Start?.deliveryId, 'gen2-turn0');
  const gen2Snapshot = extractJsonAfterMarker<RotationHandoffSnapshot>(gen2Start?.additionalContext ?? '', HANDOFF_HEADER);
  assert.equal(gen2Snapshot.generation, 2);
});

test('rotation handoff snapshot prioritizes newest active tasks and decisions while enforcing all bounds', async t => {
  const f = await fixture(t);
  f.loop.projects.coordinatorTurnLimit = 1;
  const coord = await f.initialize();

  const oldestBt = await f.dispatchManual('Oldest task that should be truncated', 'Run oldest task');
  for (let b = 2; b <= HANDOFF_MAX_BUSINESS_TASKS + 1; b += 1) {
    await f.dispatchManual(`Active business task #${b}`, `Run task ${b}`);
  }
  const longTitle = `Long\n\ttitle   ${'X'.repeat(220)}`;
  const newestBt = await f.dispatchManual(longTitle, 'First worker on newest bt');
  for (let w = 2; w <= HANDOFF_MAX_WORKERS_PER_TASK + 2; w += 1) {
    await f.action({
      action: 'dispatch',
      requestId: `bt-newest-worker-${w}`,
      businessTaskId: newestBt.businessTaskId,
      role: 'worker',
      prompt: `Extra worker ${w}`,
      execution: testExecution.worker,
    });
  }

  for (let d = 1; d <= HANDOFF_MAX_OPEN_DECISIONS + 2; d += 1) {
    if (d === 3) await new Promise(resolve => setTimeout(resolve, 5));
    await f.action({
      action: 'request_decision',
      requestId: `bound-dec-${d}`,
      title: `Decision ${d}`,
      summary: `Summary ${d}`,
      options: [{ id: 'a', label: 'Option A' }],
      mirrorToFeishu: false,
    });
  }

  for (let p = 1; p <= HANDOFF_MAX_PINNED_KEYS + 5; p += 1) {
    await f.writeRecord(`rule:bound-${String(p).padStart(2, '0')}`, `Rule ${p}`, { scope: { kind: 'project' } });
  }

  await f.idleCoordinator();
  assert.equal(f.loop.store.actors.sessionGeneration(coord.id), 1);

  await f.loop.receive(f.message('bound-gen1-turn0', 'Inspect bounded handoff.', coord.chatId!));
  const startCall = f.codex.starts.at(-1);
  const snapshot = extractJsonAfterMarker<RotationHandoffSnapshot>(startCall?.additionalContext ?? '', HANDOFF_HEADER);

  assert.equal(snapshot.generation, 1);
  assert.equal(snapshot.activeBusinessTasks.length, HANDOFF_MAX_BUSINESS_TASKS);
  assert.equal(snapshot.totalActiveBusinessTasks, HANDOFF_MAX_BUSINESS_TASKS + 2);
  assert.equal(snapshot.activeBusinessTasksTruncated, true);
  assert.ok(!snapshot.activeBusinessTasks.some(item => item.id === oldestBt.businessTaskId));

  const newestSnap = snapshot.activeBusinessTasks[0]!;
  assert.equal(newestSnap.id, newestBt.businessTaskId);
  assert.equal(newestSnap.title.length, HANDOFF_TITLE_LIMIT);
  assert.ok(!/[\n\t]/.test(newestSnap.title));
  assert.equal(newestSnap.workers.length, HANDOFF_MAX_WORKERS_PER_TASK);
  assert.equal(newestSnap.workersTruncated, true);

  assert.equal(snapshot.openDecisions.length, HANDOFF_MAX_OPEN_DECISIONS);
  assert.equal(snapshot.totalOpenDecisions, HANDOFF_MAX_OPEN_DECISIONS + 2);
  assert.equal(snapshot.openDecisionsTruncated, true);
  assert.ok(!snapshot.openDecisions.some(d => d.title === 'Decision 1' || d.title === 'Decision 2'));
  assert.ok(snapshot.openDecisions.some(d => d.title === `Decision ${HANDOFF_MAX_OPEN_DECISIONS + 2}`));

  assert.equal(snapshot.pinnedRuleKeys.length, HANDOFF_MAX_PINNED_KEYS);
  assert.equal(snapshot.pinnedRuleKeys[0], 'rule:bound-06');
  assert.equal(snapshot.pinnedRuleKeys.at(-1), 'rule:bound-55');
  assert.equal(snapshot.loadedPinnedRuleCount, PINNED_RECORDS_MAX_COUNT);
  assert.equal(snapshot.totalPinnedRules, HANDOFF_MAX_PINNED_KEYS + 5);
  assert.equal(snapshot.pinnedRulesTruncated, true);
});

test('coordinatorRotationState throws on unknown task and execution migration clears stale rotation note before or after rotation', async t => {
  const f = await fixture(t);
  f.loop.projects.coordinatorTurnLimit = 1;
  const coord = await f.initialize();

  assert.throws(
    () => f.loop.store.actors.coordinatorRotationState('unknown-actor-id'),
    /Unknown task unknown-actor-id/,
  );

  f.loop.store.actors.commitExecutionMigration({
    actorId: coord.id,
    role: 'coordinator',
    requestId: 'mig-before-rotate',
    fingerprint: 'fp-mig-1',
    operatorActor: 'owner',
    reason: 'Switch model before rotation',
    forceOfflineAbandon: false,
    fromProfile: testExecution.coordinator,
    toProfile: testExecution.coordinator,
    oldThreadId: coord.threadId,
    oldThreadRoute: { backend: 'codex', node: 'local' },
    now: Date.now(),
  });

  const beforeRotateCtx = f.loop.projects.context(coord.id);
  assert.ok(!beforeRotateCtx.includes('Rotation handoff snapshot as data'));
  assert.ok(!beforeRotateCtx.includes('Coordinator session generation:'));

  const f2 = await fixture(t);
  f2.loop.projects.coordinatorTurnLimit = 1;
  const coord2 = await f2.initialize();
  await f2.idleCoordinator();
  assert.equal(f2.loop.store.actors.coordinatorRotationState(coord2.id).lastRotatedGeneration, 1);

  f2.loop.store.actors.commitExecutionMigration({
    actorId: coord2.id,
    role: 'coordinator',
    requestId: 'mig-after-rotate',
    fingerprint: 'fp-mig-2',
    operatorActor: 'owner',
    reason: 'Switch model after rotation',
    forceOfflineAbandon: false,
    fromProfile: testExecution.coordinator,
    toProfile: testExecution.coordinator,
    oldThreadId: null,
    oldThreadRoute: null,
    now: Date.now(),
  });

  const postMigrateState = f2.loop.store.actors.coordinatorRotationState(coord2.id);
  assert.equal(postMigrateState.sessionGeneration, 2);
  assert.equal(postMigrateState.lastRotatedGeneration, 1);
  const postMigrateCtx = f2.loop.projects.context(coord2.id);
  assert.ok(!postMigrateCtx.includes('Coordinator session generation: 1'));
  assert.ok(!postMigrateCtx.includes('Rotation handoff snapshot as data'));
});
