import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import {
  ACTIVE_BOARD_DIGEST_LIMIT,
  ACTIVE_RULES_HEADING,
  HANDOFF_TITLE_LIMIT,
  PINNED_OMITTED_KEYS_LIMIT,
  PINNED_RECORDS_MAX_COUNT,
  PINNED_RECORDS_MAX_SERIALIZED_CHARS,
  PINNED_RECORDS_TOTAL_BUDGET,
  RECORD_TEXT_LIMIT,
  selectActiveRules,
  type ContextRuleEntry,
} from '../src/control/project-commands.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { businessTaskIdSchema, decisionIdSchema, type IncomingMessage, type Source } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import type { ProjectRuleScope, ProjectToolCall } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

const dispatchResultSchema = z.object({
  taskId: z.string().min(1),
  businessTaskId: businessTaskIdSchema,
});

const rulesPageSchema = z.object({
  items: z.array(z.object({
    key: z.string(),
    kind: z.enum(['rule', 'note']),
    status: z.enum(['active', 'archived']),
    text: z.string(),
    version: z.number(),
    scope: z.union([
      z.object({ kind: z.literal('project') }),
      z.object({ kind: z.literal('coordinator') }),
      z.object({ kind: z.literal('task'), taskId: z.string() }),
    ]),
  })),
});

interface ActiveBoardDigest {
  totalActiveTasks: number;
  shownCount: number;
  overflowCount?: number;
  truncated: boolean;
  omittedActiveTaskCount?: number;
  tasks: Array<{
    id: string;
    title: string;
    declaredStatus: 'open' | 'waiting' | 'blocked' | 'closed';
    derivedSubStatus: string | null;
    supervisoryBucket: string;
    subStatus: string;
    needsDecision: boolean;
    hasExecutionAnomaly: boolean;
    completedWorkerCount?: number;
    supersededWorkerCount?: number;
    workers?: Array<{ taskId: string; assignmentStatus: string; runtimeStatus: string; node: string }>;
    openDecisionIds?: string[];
  }>;
  overflowTasks?: Array<{
    id: string;
    title: string;
    declaredStatus: 'open' | 'waiting' | 'blocked' | 'closed';
    derivedSubStatus: string | null;
  }>;
}

interface RecentChangesDigest {
  triageIssueCount: number;
  recentlyClosedTasks: Array<{ id: string; title: string; closureOutcome: string; summary: string }>;
  recentlyResolvedDependencies: Array<{ businessTaskId: string; businessTaskTitle: string }>;
}

function extractJsonAfterMarker<T>(context: string, marker: string): T {
  const index = context.indexOf(marker);
  assert.notEqual(index, -1, `Expected context to contain marker: ${marker}`);
  const after = context.slice(index + marker.length);
  const newlineIndex = after.indexOf('\n');
  const line = newlineIndex === -1 ? after : after.slice(0, newlineIndex);
  return JSON.parse(line) as T;
}

const BOARD_DIGEST_HEADER = '当前活跃任务权威盘面（数据，按优先级与最近更新排序；查完整详情、分页、已归档任务或参考备忘请调用 project_board）：\n';
const RECENT_CHANGES_HEADER = '近 24 小时变更与未分诊 Issue（数据）：\n';
const RULES_HEADER = `${ACTIVE_RULES_HEADING}（kind="rule"，status="active"；预算 ${PINNED_RECORDS_TOTAL_BUDGET} 字符；查归档规则或参考备忘请调用 project_board 的 "rules" 视图）：\n`;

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
    message,
    async initialize() {
      await loop.collect();
      await loop.tick();
      return coordinator();
    },
    async call(raw: ProjectToolCall, callerId = coordinator().id) {
      return loop.projectCall(callerId, raw);
    },
    async upsertRule(
      key: string,
      text: string,
      options: { kind?: 'rule' | 'note'; scope?: ProjectRuleScope; requestId?: string } = {},
    ) {
      return loop.projectCall(coordinator().id, {
        tool: 'manage_project_rule',
        arguments: {
          action: 'upsert',
          requestId: options.requestId ?? `rule-${++seq}`,
          key,
          kind: options.kind ?? 'rule',
          scope: options.scope ?? { kind: 'project' },
          text,
        },
      });
    },
    async archiveRule(key: string, scope: ProjectRuleScope = { kind: 'project' }, reason?: string) {
      return loop.projectCall(coordinator().id, {
        tool: 'manage_project_rule',
        arguments: {
          action: 'archive',
          requestId: `arch-${++seq}`,
          key,
          scope,
          ...(reason ? { reason } : {}),
        },
      });
    },
    async dispatchTask(title: string, prompt: string, requestId = `disp-${++seq}`) {
      const receipt = dispatchResultSchema.parse(await loop.projectCall(coordinator().id, {
        tool: 'manage_worker',
        arguments: {
          action: 'dispatch',
          requestId,
          title: title.replace(/\s+/g, ' ').trim().slice(0, 120) || 'Worker task',
          prompt,
          execution: testExecution.worker,
          newTask: {
            title,
            source: { kind: 'manual' },
          },
        },
      }));
      return receipt;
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

test('active kind="rule" entries survive note floods, exclude kind="note" and archived rules, and isolate scopes', async t => {
  const f = await fixture(t);
  const coord = await f.initialize();

  assert.ok(!f.loop.projects.context(coord.id).includes(ACTIVE_RULES_HEADING));
  assert.ok(!f.loop.projects.context(coord.id).includes('Active project rules as data'));

  // Rules work with arbitrary keys (no key-prefix convention required)
  await f.upsertRule('deploy-guard', 'Never deploy without explicit approval.', { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('deploy-guard', 'Coordinator private deploy appendix.', { kind: 'rule', scope: { kind: 'coordinator' } });
  await f.upsertRule('branch-naming', 'Coordinator-only branching policy.', { kind: 'rule', scope: { kind: 'coordinator' } });
  await f.upsertRule('resource-lock', 'Shared test device requires lock.', { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('retired-rule', 'Old rule to archive.', { kind: 'rule', scope: { kind: 'project' } });
  await f.archiveRule('retired-rule', { kind: 'project' }, 'No longer needed');

  // Even a key named "rule:scratch" with kind="note" stays out of hot context
  await f.upsertRule('rule:scratch', 'Reference scratch note only.', { kind: 'note', scope: { kind: 'project' } });
  for (let i = 1; i <= 15; i += 1) {
    await f.upsertRule(`note-${String(i).padStart(2, '0')}`, `Routine reference note ${i}`, {
      kind: 'note',
      scope: i % 2 === 0 ? { kind: 'project' } : { kind: 'coordinator' },
    });
  }

  const workerA = (await f.dispatchTask('Task A', 'Worker A task')).taskId;
  const workerB = (await f.dispatchTask('Task B', 'Worker B task')).taskId;
  await f.loop.lanes.drain();
  await f.loop.tick();

  const coordContext = f.loop.projects.context(coord.id);
  const coordRules = extractJsonAfterMarker<ContextRuleEntry[]>(coordContext, RULES_HEADER);
  assert.deepEqual(
    coordRules.map(r => `${r.scope.kind}:${r.key}`),
    [
      'project:deploy-guard',
      'coordinator:deploy-guard',
      'coordinator:branch-naming',
      'project:resource-lock',
    ],
  );
  assert.equal(coordContext.includes('Old rule to archive.'), false);
  assert.equal(coordContext.includes('Reference scratch note only.'), false);
  assert.equal(coordContext.includes('Routine reference note'), false);

  for (const workerId of [workerA, workerB]) {
    const workerCtx = f.loop.projects.context(workerId);
    const workerRules = extractJsonAfterMarker<ContextRuleEntry[]>(workerCtx, RULES_HEADER);
    assert.deepEqual(workerRules.map(r => r.key), ['deploy-guard', 'resource-lock']);
    assert.equal(workerCtx.includes('Coordinator private deploy appendix.'), false);
    assert.equal(workerCtx.includes('branch-naming'), false);
    assert.equal(workerCtx.includes('Old rule to archive.'), false);
    assert.equal(workerCtx.includes('Reference scratch note only.'), false);
  }

  // Archived rules and notes remain queryable on demand via project_board(view: 'rules')
  const archivedRules = rulesPageSchema.parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'rules', status: 'archived', offset: 0, limit: 20 },
  }));
  assert.deepEqual(archivedRules.items.map(r => r.key), ['retired-rule']);
  const notes = rulesPageSchema.parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'rules', kind: 'note', status: 'active', offset: 0, limit: 50 },
  }));
  assert.equal(notes.items.length, 16);
});

test('active rules budget enforces per-rule cap, 8000-char text budget, serialized ceiling, and 32-entry cap with overflow notice', async t => {
  const f = await fixture(t);
  const coord = await f.initialize();

  await f.upsertRule('oldest-small', 'a'.repeat(100), { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('overflow-trigger', 'b'.repeat(1_500), { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('keep-1', 'c'.repeat(2_500), { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('keep-2', 'd'.repeat(2_000), { kind: 'rule', scope: { kind: 'coordinator' } });
  await f.upsertRule('keep-3', 'e'.repeat(2_000), { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('keep-4', 'f'.repeat(1_500), { kind: 'rule', scope: { kind: 'coordinator' } });

  const ctx = f.loop.projects.context(coord.id);
  const rules = extractJsonAfterMarker<ContextRuleEntry[]>(ctx, RULES_HEADER);
  assert.deepEqual(rules.map(r => r.key), ['keep-1', 'keep-2', 'keep-3', 'keep-4']);
  const totalChars = rules.reduce((sum, entry) => sum + entry.text.length, 0);
  assert.equal(totalChars, 7_500);
  assert.ok(totalChars <= PINNED_RECORDS_TOTAL_BUDGET);
  assert.equal(rules[0]!.text.length, RECORD_TEXT_LIMIT);
  assert.equal(rules[0]!.truncated, true);
  assert.equal(rules[1]!.truncated, false);
  assert.ok(
    ctx.includes(
      '生效规则预算提示：为满足 8000 字符预算，已省略 2 条较早规则（键名：["oldest-small","overflow-trigger"]）。请调用 project_board 的 "rules" 视图查看全部规则。',
    ),
  );

  const fullRules = rulesPageSchema.parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'rules', kind: 'rule', status: 'active', offset: 0, limit: 100 },
  }));
  assert.equal(fullRules.items.length, 6);
  assert.equal(fullRules.items.find(item => item.key === 'keep-1')?.text.length, 2_500);

  const f2 = await fixture(t);
  const coord2 = await f2.initialize();
  for (let i = 1; i <= 35; i += 1) {
    const label = String(i).padStart(2, '0');
    await f2.upsertRule(`item-${label}`, `Short rule ${label}`, { kind: 'rule', scope: { kind: 'project' } });
  }
  const ctx2 = f2.loop.projects.context(coord2.id);
  const rules2 = extractJsonAfterMarker<ContextRuleEntry[]>(ctx2, RULES_HEADER);
  assert.equal(rules2.length, PINNED_RECORDS_MAX_COUNT);
  assert.equal(rules2[0]!.key, 'item-04');
  assert.equal(rules2.at(-1)!.key, 'item-35');
  assert.ok(
    ctx2.includes(
      '生效规则预算提示：为满足 8000 字符预算，已省略 3 条较早规则（键名：["item-01","item-02","item-03"]）。请调用 project_board 的 "rules" 视图查看全部规则。',
    ),
  );

  const escapeHeavyRules = Array.from({ length: 32 }, (_, idx) => ({
    requestId: `esc-${idx + 1}`,
    key: `${'k'.repeat(450)}-${String(idx + 1).padStart(2, '0')}`,
    kind: 'rule' as const,
    status: 'active' as const,
    text: '"'.repeat(250),
    version: idx + 1,
    authorTaskId: coord2.id,
    createdAt: idx + 1,
    scope: { kind: 'project' as const },
  }));
  const boundedEscape = selectActiveRules(escapeHeavyRules);
  assert.ok(JSON.stringify(boundedEscape.rules).length <= PINNED_RECORDS_MAX_SERIALIZED_CHARS);
  assert.ok(boundedEscape.omittedCount > 0);
  assert.ok(boundedEscape.omittedKeys.every(key => key.length <= 129));

  const syntheticRules = Array.from({ length: PINNED_RECORDS_MAX_COUNT + PINNED_OMITTED_KEYS_LIMIT + 3 }, (_, idx) => ({
    requestId: `req-${idx + 1}`,
    key: `k-${String(idx + 1).padStart(3, '0')}`,
    kind: 'rule' as const,
    status: 'active' as const,
    text: `Rule ${idx + 1}`,
    version: idx + 1,
    authorTaskId: coord2.id,
    createdAt: idx + 1,
    scope: { kind: 'project' as const },
  }));
  const selected = selectActiveRules(syntheticRules);
  assert.equal(selected.rules.length, PINNED_RECORDS_MAX_COUNT);
  assert.equal(selected.omittedCount, PINNED_OMITTED_KEYS_LIMIT + 3);
  assert.equal(selected.omittedKeys.length, PINNED_OMITTED_KEYS_LIMIT);
  assert.equal(selected.omittedMore, 3);
  assert.equal(selected.totalCount, syntheticRules.length);
});

test('coordinator session rotation injects authoritative Active Board Digest, 24h changes, open decisions, rules, and generation marker', async t => {
  const f = await fixture(t);
  f.github.sources = [projectIssue(101, { title: 'Untriaged open bug' })];
  f.loop.projects.coordinatorTurnLimit = 2;
  const coord = await f.initialize();
  const firstThread = coord.threadId!;
  assert.ok(firstThread);

  const bt1 = await f.dispatchTask('Build payment gateway\n  integration', 'Implement payment gateway');
  const bt2 = await f.dispatchTask('Audit webhook security', 'Audit webhooks');
  const btClosed = await f.dispatchTask('Legacy cleanup', 'Clean legacy');
  await f.loop.lanes.drain();
  await f.loop.tick();

  // Finish bt2 worker (keeps bt2 open / awaiting_coordinator)
  f.codex.complete(f.loop.store.actors.task(bt2.taskId).threadId!, 'Audit finished');
  await f.loop.tick();
  await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'complete-bt2-worker',
      workerTaskId: bt2.taskId,
      outcome: 'delivered',
      summary: 'Audit finished',
      deliverables: [{ kind: 'pr', label: 'PR #101', ref: 'pr#101' }],
    },
  });

  // Close btClosed cleanly so it appears in 24h recent closures
  f.codex.complete(f.loop.store.actors.task(btClosed.taskId).threadId!, 'Cleaned');
  await f.loop.tick();
  await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'close-bt-hist',
      workerTaskId: btClosed.taskId,
      outcome: 'delivered',
      summary: 'Legacy cleaned up',
      deliverables: [],
      closeTask: { outcome: 'delivered', summary: 'Archived cleanly', autoFinishWorkers: false },
    },
  });

  const openDecisionRes = z.object({ decision: z.object({ id: decisionIdSchema }) }).parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-open-1',
      businessTaskId: bt1.businessTaskId,
      title: 'Choose settlement currency',
      summary: 'USD vs EUR default',
      options: [
        { id: 'usd', label: 'USD', recommended: true },
        { id: 'eur', label: 'EUR' },
      ],
      mirrorToFeishu: false,
    },
  }));
  const resolvedDecisionRes = z.object({ decision: z.object({ id: decisionIdSchema }) }).parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-resolved-1',
      title: 'Old resolved choice',
      summary: 'Already decided',
      options: [{ id: 'yes', label: 'Yes' }],
      mirrorToFeishu: false,
    },
  }));
  await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'resolve',
      requestId: 'resolve-dec-1',
      decisionId: resolvedDecisionRes.decision.id,
      outcome: 'resolved',
      selectedOptionId: 'yes',
      note: 'Approved by owner',
    },
  });

  await f.upsertRule('no-force-push', 'Never force push main.', { kind: 'rule', scope: { kind: 'project' } });
  await f.upsertRule('qa-signoff', 'QA must sign off before release.', { kind: 'rule', scope: { kind: 'coordinator' } });

  await f.call({
    tool: 'manage_reminder',
    arguments: {
      action: 'schedule',
      requestId: 'rem-1',
      dueAt: Date.now() + 60 * 60 * 1000,
      text: 'Check staging telemetry',
    },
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
  assert.ok(turn0Context.includes('协调者会话代次：1'));

  const board = extractJsonAfterMarker<ActiveBoardDigest>(turn0Context, BOARD_DIGEST_HEADER);
  assert.equal(board.totalActiveTasks, 2);
  assert.equal(board.shownCount, 2);
  assert.equal(board.truncated, false);
  // bt1 has open decision (priority 1) so it sorts ahead of bt2 (awaiting_coordinator, priority 4)
  assert.equal(board.tasks[0]?.id, bt1.businessTaskId);
  assert.equal(board.tasks[0]?.title, 'Build payment gateway integration');
  assert.equal(board.tasks[0]?.needsDecision, true);
  assert.deepEqual(board.tasks[0]?.openDecisionIds, [openDecisionRes.decision.id]);
  assert.equal(board.tasks[0]?.workers?.[0]?.assignmentStatus, 'active');

  assert.equal(board.tasks[1]?.id, bt2.businessTaskId);
  assert.equal(board.tasks[1]?.derivedSubStatus, 'awaiting_coordinator');
  assert.equal(board.tasks[1]?.completedWorkerCount, 1);
  assert.equal(board.tasks[1]?.workers, undefined);

  const recent = extractJsonAfterMarker<RecentChangesDigest>(turn0Context, RECENT_CHANGES_HEADER);
  assert.equal(recent.triageIssueCount, 1);
  assert.equal(recent.recentlyClosedTasks.length, 1);
  assert.equal(recent.recentlyClosedTasks[0]?.id, btClosed.businessTaskId);
  assert.equal(recent.recentlyClosedTasks[0]?.closureOutcome, 'delivered');

  const rules = extractJsonAfterMarker<ContextRuleEntry[]>(turn0Context, RULES_HEADER);
  assert.deepEqual(rules.map(r => r.key), ['no-force-push', 'qa-signoff']);
  assert.ok(turn0Context.includes('Check staging telemetry'));
  assert.ok(turn0Context.includes(openDecisionRes.decision.id));
  assert.equal(turn0Context.includes(resolvedDecisionRes.decision.id), false);

  // Subsequent turns in the rotated generation keep the authoritative digest and generation marker
  await f.idleCoordinator();
  await f.loop.receive(f.message('gen1-turn1', 'Second turn after rotation.', coord.chatId!));
  const turn1Start = f.codex.starts.at(-1);
  assert.equal(turn1Start?.deliveryId, 'gen1-turn1');
  assert.ok((turn1Start?.additionalContext ?? '').includes('协调者会话代次：1'));
  assert.ok((turn1Start?.additionalContext ?? '').includes('no-force-push'));
  assert.ok((turn1Start?.additionalContext ?? '').includes(BOARD_DIGEST_HEADER));
});

test('Active Board Digest enforces 25-task cap, priority ordering, and bounded title normalization', async t => {
  const f = await fixture(t);
  const coord = await f.initialize();

  // Create 26 pending_dispatch tasks plus 1 high-priority blocked task with a long multiline title
  for (let i = 1; i <= ACTIVE_BOARD_DIGEST_LIMIT + 1; i += 1) {
    await f.call({
      tool: 'manage_business_task',
      arguments: {
        action: 'create',
        requestId: `bt-fill-${i}`,
        title: `Queued task #${i}`,
        status: 'open',
        source: { kind: 'manual' },
      },
    });
  }
  const longTitle = `Urgent\n\tblocked   ${'X'.repeat(180)}`;
  const urgentBlocked = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'bt-urgent-blocked',
      title: longTitle,
      status: 'blocked',
      statusNote: 'Waiting on VPN credentials',
      source: { kind: 'manual' },
    },
  }));

  const ctx = f.loop.projects.context(coord.id);
  const board = extractJsonAfterMarker<ActiveBoardDigest>(ctx, BOARD_DIGEST_HEADER);
  assert.equal(board.totalActiveTasks, ACTIVE_BOARD_DIGEST_LIMIT + 2);
  assert.equal(board.shownCount, ACTIVE_BOARD_DIGEST_LIMIT);
  assert.equal(board.overflowCount, 2);
  assert.equal(board.overflowTasks?.length, 2);
  assert.equal(board.truncated, false);
  assert.equal(board.omittedActiveTaskCount, undefined);

  // Blocked task (priority 2) sorts first despite 26 open/pending_dispatch tasks (priority 5)
  assert.equal(board.tasks[0]?.id, urgentBlocked.businessTask.id);
  assert.equal(board.tasks[0]?.title.length, HANDOFF_TITLE_LIMIT);
  assert.ok(!/[\n\t]/.test(board.tasks[0]!.title));
});

test('coordinatorRotationState throws on unknown task and execution migration clears stale rotation marker', async t => {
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
  assert.ok(!beforeRotateCtx.includes('协调者会话代次：'));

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
  assert.ok(!postMigrateCtx.includes('协调者会话代次：1'));
});
