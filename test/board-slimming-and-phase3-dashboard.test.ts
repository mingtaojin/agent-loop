import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ACTIVE_BOARD_DIGEST_LIMIT, OVERFLOW_BOARD_DIGEST_LIMIT } from '../src/control/project-commands.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { dashboardEvent } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { businessTaskIdSchema, type Source } from '../src/domain.js';
import { extractHostToolMirrorName } from '../src/tools.js';
import { testProject } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function makeIssue(number: number, overrides: Partial<Source> = {}): Source {
  return {
    id: `github:acme/app#${number}`,
    repository: 'acme/app',
    number,
    url: `https://github.com/acme/app/issues/${number}`,
    title: `Issue #${number}`,
    body: `Body for #${number}`,
    state: 'open',
    assignees: ['alice'],
    labels: ['bug'],
    nativeType: 'Bug',
    updatedAt: `2026-12-27T00:00:${String(number % 60).padStart(2, '0')}Z`,
    isPullRequest: false,
    ...overrides,
  };
}

async function createFixture(t: TestContext, options: { readOnly?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'board-phase3-'));
  const baseProject = testProject(root);
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    projects: [{
      ...baseProject,
      repositories: [{
        name: 'acme/app',
        criteria: {
          states: ['open'],
          assigneesAny: ['alice'],
          labelsAll: [],
          labelsAny: [],
          labelsNone: [],
          taskTypes: ['bug'],
          typeLabels: { bug: 'bug' },
          nativeTypes: { Bug: 'bug' },
        },
      }],
    }],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  const dashboard = await startDashboard({
    execution: loop.execution,
    ...(options.readOnly ? {} : { commands: loop.workbench }),
    watchdog: loop.watchdog,
    workerSlots: loop.workerSlots,
    coordinatorExecution: config.execution.coordinator,
    projects: config.projects,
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
  const routing = loop.store.projects.routing(baseProject.id);
  assert.ok(routing);
  return {
    root,
    config,
    github,
    feishu,
    codex,
    loop,
    dashboard,
    projectId: routing.id,
    coordinatorTaskId: routing.coordinatorTaskId,
  };
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const payload = await response.json() as Record<string, unknown>;
  return { status: response.status, payload };
}

test('Step 1: project_board(active) slims payload and context() appends overflowTasks without silently dropping waiting tasks', async t => {
  const fx = await createFixture(t);
  const coordId = fx.coordinatorTaskId;
  const longGoal = 'G'.repeat(4000);
  const longSummary = 'S'.repeat(800);
  const longNote = 'W'.repeat(800);
  const deliverables = Array.from({ length: 10 }, (_, idx) => ({
    kind: 'pr' as const,
    label: `PR #${idx + 1}`,
    ref: `https://example.com/pr/${idx + 1}/${'x'.repeat(200)}`,
    url: `https://example.com/pr/${idx + 1}/${'x'.repeat(200)}`,
  }));

  const createdIds: string[] = [];
  const totalTasks = ACTIVE_BOARD_DIGEST_LIMIT + 7; // 32 active tasks -> 25 digest + 7 overflow
  for (let i = 0; i < totalTasks; i++) {
    const res = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await fx.loop.projectCall(coordId, {
      tool: 'manage_business_task',
      arguments: {
        action: 'create',
        requestId: `bulk-create-${i}`,
        title: `排队任务 #${i + 1}`,
        goal: longGoal,
        status: i < 5 ? 'open' : 'waiting',
        ...(i >= 5 ? { waitingCategory: 'resource', waitingSummary: `等待实机槽位 #${i + 1}`, statusNote: `${longNote}-${i + 1}` } : {}),
        summary: longSummary,
        deliverables,
        source: { kind: 'manual' },
      },
    }));
    createdIds.push(res.businessTask.id);
  }

  // Active board view omits raw goal & full deliverables array, keeps compact preview & counts
  const activeBoard = z.object({
    total: z.number(),
    items: z.array(z.record(z.string(), z.unknown())),
  }).parse(await fx.loop.projectCall(coordId, {
    tool: 'project_board',
    arguments: { view: 'active', status: 'active', offset: 0, limit: 20 },
  }));

  assert.equal(activeBoard.total, totalTasks);
  assert.equal(activeBoard.items.length, 20);
  const first = activeBoard.items[0]!;
  assert.equal('goal' in first, false, 'active board list item should omit raw goal');
  assert.equal('deliverables' in first, false, 'active board list item should omit full deliverables array');
  assert.equal('deliverablesPreview' in first, false, 'active board list item should omit deliverables preview strings');
  assert.equal(first.deliverableCount, 10);
  assert.ok(String(first.summary).length <= 160);

  // Serialized 20-item page should stay well under 15KB even with huge goal/summary/deliverables in DB
  const serializedLen = JSON.stringify(activeBoard).length;
  assert.ok(serializedLen < 15_000, `Expected compact active board (<15KB), got ${serializedLen} chars`);

  // Hot context includes all 32 tasks via 25 tasks + 7 overflowTasks (0 silently omitted)
  const ctx = fx.loop.projects.context(coordId);
  const match = ctx.match(/当前活跃任务权威盘面[^\n]*\n(\{[^\n]+\})/);
  assert.ok(match?.[1], 'board digest JSON line must be present in coordinator context');
  const digest = z.object({
    totalActiveTasks: z.number(),
    shownCount: z.number(),
    overflowCount: z.number().optional(),
    truncated: z.boolean(),
    omittedActiveTaskCount: z.number().optional(),
    tasks: z.array(z.object({ id: z.string() })),
    overflowTasks: z.array(z.object({ id: z.string(), title: z.string() })).optional(),
  }).parse(JSON.parse(match[1]));

  assert.equal(digest.totalActiveTasks, totalTasks);
  assert.equal(digest.shownCount, ACTIVE_BOARD_DIGEST_LIMIT);
  assert.equal(digest.overflowCount, 7);
  assert.equal(digest.overflowTasks?.length, 7);
  assert.equal(digest.truncated, false);
  assert.equal(digest.omittedActiveTaskCount, undefined);

  const visibleIds = new Set([
    ...digest.tasks.map(item => item.id),
    ...(digest.overflowTasks ?? []).map(item => item.id),
  ]);
  for (const id of createdIds) {
    assert.ok(visibleIds.has(id), `task ${id} must be visible in context digest or overflowTasks`);
  }

  // Pushing above 25 + 40 = 65 accurately caps overflowTasks at OVERFLOW_BOARD_DIGEST_LIMIT
  for (let i = totalTasks; i < ACTIVE_BOARD_DIGEST_LIMIT + OVERFLOW_BOARD_DIGEST_LIMIT + 3; i++) {
    await fx.loop.projectCall(coordId, {
      tool: 'manage_business_task',
      arguments: {
        action: 'create',
        requestId: `bulk-create-extra-${i}`,
        title: `溢出任务 #${i + 1}`,
        status: 'waiting',
        waitingCategory: 'resource',
        waitingSummary: '排队等测试机',
        source: { kind: 'manual' },
      },
    });
  }
  const ctxLarge = fx.loop.projects.context(coordId);
  const matchLarge = ctxLarge.match(/当前活跃任务权威盘面[^\n]*\n(\{[^\n]+\})/);
  assert.ok(matchLarge?.[1]);
  const digestLarge = z.object({
    totalActiveTasks: z.number(),
    shownCount: z.number(),
    overflowCount: z.number(),
    truncated: z.boolean(),
    omittedActiveTaskCount: z.number(),
    overflowTasks: z.array(z.unknown()),
  }).parse(JSON.parse(matchLarge[1]));
  assert.equal(digestLarge.totalActiveTasks, ACTIVE_BOARD_DIGEST_LIMIT + OVERFLOW_BOARD_DIGEST_LIMIT + 3);
  assert.equal(digestLarge.shownCount, ACTIVE_BOARD_DIGEST_LIMIT);
  assert.equal(digestLarge.overflowTasks.length, OVERFLOW_BOARD_DIGEST_LIMIT);
  assert.equal(digestLarge.truncated, true);
  assert.equal(digestLarge.omittedActiveTaskCount, 3);
});

test('Step 1: triage issues filter out tracked issues reassigned away from project criteria across context, project_board, and dashboard API', async t => {
  const fx = await createFixture(t);
  const projectConfig = fx.config.projects[0]!;
  const issueKeep = makeIssue(201, { assignees: ['alice'] });
  const issueReassigned = makeIssue(202, { assignees: ['alice'] });

  await fx.loop.projects.recordGitHubIssue(issueKeep, projectConfig);
  await fx.loop.projects.recordGitHubIssue(issueReassigned, projectConfig);

  // Initially both match criteria and are untriaged
  const triageBefore = z.object({ total: z.number(), items: z.array(z.object({ id: z.string() })) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, { tool: 'project_board', arguments: { view: 'triage_issues', status: 'active', offset: 0, limit: 20 } }),
  );
  assert.equal(triageBefore.total, 2);

  // Upstream reassigns #202 to bob (no longer matching criteria.assigneesAny = ['alice'])
  await fx.loop.projects.recordGitHubIssue(
    makeIssue(202, { assignees: ['bob'], updatedAt: '2026-12-27T01:00:00Z' }),
    projectConfig,
  );

  // Control-plane board, context, and dashboard API all report ONLY #201
  const triageAfter = z.object({ total: z.number(), items: z.array(z.object({ id: z.string() })) }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, { tool: 'project_board', arguments: { view: 'triage_issues', status: 'active', offset: 0, limit: 20 } }),
  );
  assert.deepEqual(triageAfter.items.map(i => i.id), [issueKeep.id]);

  const activeAfter = z.object({ triageIssueCount: z.number() }).parse(
    await fx.loop.projectCall(fx.coordinatorTaskId, { tool: 'project_board', arguments: { view: 'active', status: 'active', offset: 0, limit: 20 } }),
  );
  assert.equal(activeAfter.triageIssueCount, 1);
  assert.match(fx.loop.projects.context(fx.coordinatorTaskId), /"triageIssueCount":1/);

  const dashTriageRes = await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/triage-issues`);
  assert.equal(dashTriageRes.status, 200);
  const dashTriage = z.object({ issues: z.array(z.object({ id: z.string() })) }).parse(await dashTriageRes.json());
  assert.deepEqual(dashTriage.issues.map(i => i.id), [issueKeep.id]);

  const snapRes = await fetch(`${fx.dashboard.url}/api/snapshot?view=workbench`);
  const snap = z.object({
    projects: z.array(z.object({ id: z.string(), triageIssueCount: z.number() })),
  }).parse(await snapRes.json());
  assert.equal(snap.projects[0]?.triageIssueCount, 1);

  // Reassigning #202 back to alice restores it automatically
  await fx.loop.projects.recordGitHubIssue(
    makeIssue(202, { assignees: ['alice'], updatedAt: '2026-12-27T02:00:00Z' }),
    projectConfig,
  );
  const dashTriageRestored = z.object({ issues: z.array(z.object({ id: z.string() })) }).parse(
    await (await fetch(`${fx.dashboard.url}/api/projects/${fx.projectId}/triage-issues`)).json(),
  );
  assert.equal(dashTriageRestored.issues.length, 2);
});

test('Step 1: host MCP tool mirror events are deduplicated at ingest and formatted cleanly on read', async t => {
  assert.equal(extractHostToolMirrorName('$ MCP Tool project_board'), 'project_board');
  assert.equal(extractHostToolMirrorName('MCP Tool manage_business_task'), 'manage_business_task');
  assert.equal(extractHostToolMirrorName('$ MCP Tool third_party_tool'), null);
  assert.equal(extractHostToolMirrorName('$ ls -la'), null);

  // Historical mirrored AGY event is folded to null by dashboardEvent
  assert.equal(dashboardEvent({
    key: '1', seq: 1, taskId: 'coord', threadId: 'th-1', turnId: 'turn-1', itemId: 'call_123',
    kind: 'tool_end', label: '命令 · completed', text: '$ MCP Tool manage_business_task', createdAt: 1000,
  }), null);

  // Non-host command and external MCP tool remain visible
  const regularCmd = dashboardEvent({
    key: '2', seq: 2, taskId: 'coord', threadId: 'th-1', turnId: 'turn-1', itemId: 'call_124',
    kind: 'tool_end', label: '命令 · completed', text: '$ git status', createdAt: 1001,
  });
  assert.equal(regularCmd?.text, '$ git status');

  const externalMcp = dashboardEvent({
    key: '3', seq: 3, taskId: 'coord', threadId: 'th-1', turnId: 'turn-1', itemId: 'call_125',
    kind: 'tool_end', label: '命令 · completed', text: '$ MCP Tool third_party_tool', createdAt: 1002,
  });
  assert.equal(externalMcp?.text, '$ MCP Tool third_party_tool');

  // Structured host-tool JSON trace is formatted into readable Chinese action summary
  const structured = dashboardEvent({
    key: '4', seq: 4, taskId: 'coord', threadId: 'th-1', turnId: 'turn-1', itemId: 'host-tool:mcp:abc',
    kind: 'tool_end',
    label: 'manage_business_task.update · completed',
    text: JSON.stringify({
      ok: true,
      tool: 'manage_business_task',
      action: 'update',
      args: { action: 'update', status: 'waiting', statusNote: '等待 QA 实例空闲' },
      result: { businessTask: { title: '修复导出弹窗卡死' } },
    }),
    createdAt: 1003,
  });
  assert.equal(structured?.label, '更新业务任务 · 成功');
  assert.match(structured?.text ?? '', /修复导出弹窗卡死/);
  assert.match(structured?.text ?? '', /等待中/);
  assert.match(structured?.text ?? '', /等待 QA 实例空闲/);

  // Runtime event handler drops future host MCP mirror events from persistence
  const fx = await createFixture(t);
  const coord = fx.loop.store.actors.task(fx.coordinatorTaskId);
  assert.ok(coord.threadId, 'coordinator should have an active thread after tick');
  const beforeCount = fx.loop.store.actors.readExecutionEvents(coord.id).length;

  fx.codex.onEvent?.({
    threadId: coord.threadId,
    turnId: coord.turnId,
    itemId: 'call_mirror_1',
    kind: 'tool_start',
    label: '命令 · running',
    text: '$ MCP Tool project_board',
    createdAt: Date.now(),
  });
  fx.codex.onEvent?.({
    threadId: coord.threadId,
    turnId: coord.turnId,
    itemId: 'call_mirror_1',
    kind: 'tool_end',
    label: '命令 · completed',
    text: '$ MCP Tool project_board',
    createdAt: Date.now(),
  });
  assert.equal(fx.loop.store.actors.readExecutionEvents(coord.id).length, beforeCount, 'mirror events must not be persisted');

  fx.codex.onEvent?.({
    threadId: coord.threadId,
    turnId: coord.turnId,
    itemId: 'call_real_cmd',
    kind: 'tool_end',
    label: '命令 · completed',
    text: '$ echo keep-me',
    createdAt: Date.now(),
  });
  assert.equal(fx.loop.store.actors.readExecutionEvents(coord.id).length, beforeCount + 1, 'ordinary shell command must still persist');
});

test('Step 2: dashboard rules hot-management API supports create, idempotent retry, conflict 409, edit, archive, restore, and read-only 405', async t => {
  const fx = await createFixture(t);
  const baseUrl = `${fx.dashboard.url}/api/projects/${fx.projectId}/rules`;

  // Create rule
  const createRes = await postJson(baseUrl, {
    key: 'rule:verify-policy',
    kind: 'rule',
    scope: 'project',
    text: '修改完成前必须实机验证并保留截图。',
    idempotencyKey: 'rule-create-1',
  });
  assert.equal(createRes.status, 200);
  assert.equal(createRes.payload.ok, true);
  assert.equal(createRes.payload.duplicate, false);

  // Identical idempotency retry returns duplicate: true
  const retryRes = await postJson(baseUrl, {
    key: 'rule:verify-policy',
    kind: 'rule',
    scope: 'project',
    text: '修改完成前必须实机验证并保留截图。',
    idempotencyKey: 'rule-create-1',
  });
  assert.equal(retryRes.status, 200);
  assert.equal(retryRes.payload.duplicate, true);

  // Different payload with same idempotencyKey returns 409
  const conflictRes = await postJson(baseUrl, {
    key: 'rule:verify-policy',
    kind: 'rule',
    scope: 'project',
    text: '冲突修改内容',
    idempotencyKey: 'rule-create-1',
  });
  assert.equal(conflictRes.status, 409);

  // Create reference note (coordinator scope)
  const noteRes = await postJson(baseUrl, {
    key: 'note:qa-hosts',
    kind: 'note',
    scope: 'coordinator',
    text: '测试机列表见内部清单。',
    idempotencyKey: 'note-create-1',
  });
  assert.equal(noteRes.status, 200);

  // Immediately visible in coordinator hot context (rule only) and GET /rules & /snapshot counts
  const ctx = fx.loop.projects.context(fx.coordinatorTaskId);
  assert.match(ctx, /rule:verify-policy/);
  assert.doesNotMatch(ctx, /note:qa-hosts/);

  const listPayload = z.object({
    counts: z.object({ activeRules: z.number(), activeNotes: z.number(), archived: z.number() }),
    rules: z.array(z.object({ key: z.string(), status: z.string(), kind: z.string(), version: z.number() })),
  }).parse(await (await fetch(baseUrl)).json());
  assert.deepEqual(listPayload.counts, { activeRules: 1, activeNotes: 1, archived: 0 });

  const snap = z.object({
    projects: z.array(z.object({ activeRuleCount: z.number(), activeNoteCount: z.number() })),
  }).parse(await (await fetch(`${fx.dashboard.url}/api/snapshot?view=workbench`)).json());
  assert.equal(snap.projects[0]?.activeRuleCount, 1);
  assert.equal(snap.projects[0]?.activeNoteCount, 1);

  // Archive rule -> leaves hot context
  const archRes = await postJson(`${baseUrl}/archive`, {
    key: 'rule:verify-policy',
    scope: 'project',
    reason: '合并到新规范',
    idempotencyKey: 'rule-arch-1',
  });
  assert.equal(archRes.status, 200);
  assert.doesNotMatch(fx.loop.projects.context(fx.coordinatorTaskId), /rule:verify-policy/);

  // Archiving already-archived rule with new idempotency key returns 409
  const archAgain = await postJson(`${baseUrl}/archive`, {
    key: 'rule:verify-policy',
    scope: 'project',
    idempotencyKey: 'rule-arch-2',
  });
  assert.equal(archAgain.status, 409);

  // Archiving unknown key returns 404
  const archMissing = await postJson(`${baseUrl}/archive`, {
    key: 'rule:does-not-exist',
    scope: 'project',
    idempotencyKey: 'rule-arch-missing',
  });
  assert.equal(archMissing.status, 404);

  // Restore rule by upserting again
  const restoreRes = await postJson(baseUrl, {
    key: 'rule:verify-policy',
    kind: 'rule',
    scope: 'project',
    text: '恢复后的实机验证规则。',
    idempotencyKey: 'rule-restore-1',
  });
  assert.equal(restoreRes.status, 200);
  assert.match(fx.loop.projects.context(fx.coordinatorTaskId), /恢复后的实机验证规则/);

  // Read-only dashboard rejects rule writes with 405
  const ro = await createFixture(t, { readOnly: true });
  const roWrite = await postJson(`${ro.dashboard.url}/api/projects/${ro.projectId}/rules`, {
    key: 'rule:blocked',
    kind: 'rule',
    scope: 'project',
    text: 'readonly',
  });
  assert.equal(roWrite.status, 405);
});

test('Step 2: business task dependencies/dependents bidirectional projection and dashboardScript syntax + ADR 0028 boundary', async t => {
  // Verify generated browser script parses cleanly without syntax errors
  assert.doesNotThrow(() => new Function(dashboardScript));

  // Verify ADR 0028: src/dashboard never imports src/control
  const dashboardDir = resolve(process.cwd(), 'src/dashboard');
  const files = (await readdir(dashboardDir)).filter(name => name.endsWith('.ts'));
  for (const name of files) {
    const content = await readFile(join(dashboardDir, name), 'utf8');
    assert.doesNotMatch(content, /from\s+['"]\.\.\/control\//, `ADR 0028 violation in src/dashboard/${name}`);
  }

  const fx = await createFixture(t);
  const coordId = fx.coordinatorTaskId;

  const taskA = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await fx.loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: { action: 'create', requestId: 'dep-a', title: '前置底座任务 A', status: 'open', source: { kind: 'manual' } },
  })).businessTask.id;

  const taskB = z.object({ businessTask: z.object({ id: businessTaskIdSchema }) }).parse(await fx.loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'dep-b',
      title: '下游等待任务 B',
      status: 'waiting',
      waitingCategory: 'dependency',
      waitingSummary: '等待底座 A 完成',
      waitForTaskIds: [taskA],
      source: { kind: 'manual' },
    },
  })).businessTask.id;

  // Verify snapshot supervisory work item carries unsatisfiedDependencyCount and waitingReason
  const snap = z.object({
    supervisory: z.object({
      items: z.array(z.object({
        businessTaskId: z.string().nullable(),
        unsatisfiedDependencyCount: z.number(),
        waitingReason: z.string().nullable(),
      })),
    }),
  }).parse(await (await fetch(`${fx.dashboard.url}/api/snapshot?view=workbench`)).json());
  const itemB = snap.supervisory.items.find(it => it.businessTaskId === taskB);
  assert.equal(itemB?.unsatisfiedDependencyCount, 1);
  assert.equal(itemB?.waitingReason, '等待底座 A 完成');

  // Verify task A detail exposes downstream dependent B, and task B detail exposes upstream dependency A
  const detailA = z.object({
    businessTask: z.object({ dependents: z.array(z.object({ taskId: z.string(), title: z.string() })) }),
  }).parse(await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(taskA)}`)).json());
  assert.deepEqual(detailA.businessTask.dependents.map(d => d.taskId), [taskB]);

  const detailB = z.object({
    businessTask: z.object({ dependencies: z.array(z.object({ taskId: z.string(), satisfiedAt: z.number().nullable() })) }),
  }).parse(await (await fetch(`${fx.dashboard.url}/api/business-tasks/${encodeURIComponent(taskB)}`)).json());
  assert.equal(detailB.businessTask.dependencies[0]?.taskId, taskA);
  assert.equal(detailB.businessTask.dependencies[0]?.satisfiedAt, null);
});
