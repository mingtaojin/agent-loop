import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { reconcileReplayedUpdates } from '../src/adapters/agy.js';
import { codexExecutionEvent } from '../src/adapters/codex-events.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LoopbackCsrfGuard } from '../src/dashboard/auth-guard.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardScript } from '../src/dashboard/ui-script.js';
import { createPlanUpdateEvent, parseStoredExecutionPlan } from '../src/execution-events.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

test('embedded dashboardScript parses cleanly as valid JavaScript', () => {
  assert.doesNotThrow(() => {
    new Function(dashboardScript);
  });
});

test('PR #109 dual-backend plan normalization, replay extraction, Watchdog linkage, and timeline exclusion', async t => {
  // 1. Codex turn/plan/updated normalization
  const codexPlan = codexExecutionEvent('turn/plan/updated', {
    threadId: 'thr-c1',
    turnId: 'turn-c1',
    explanation: 'Running verification plan',
    plan: [
      { step: 'Inspect code', status: 'completed' },
      { step: 'Run tests', status: 'inProgress' },
      { step: 'Report findings', status: 'pending' },
    ],
  });
  assert.ok(codexPlan);
  assert.equal(codexPlan.kind, 'plan_update');
  const parsedCodex = parseStoredExecutionPlan(codexPlan.text);
  assert.ok(parsedCodex);
  assert.equal(parsedCodex.totalCount, 3);
  assert.equal(parsedCodex.completedCount, 1);
  assert.equal(parsedCodex.inProgressCount, 1);
  assert.equal(parsedCodex.currentStepTitle, 'Run tests');

  // 2. AGY replay plan extraction (update_steps tool_call)
  const replayed = reconcileReplayedUpdates('sess-agy-1', [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Fix bug #42' } },
    {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-plan-1',
      name: 'default_api:update_steps',
      status: 'completed',
      rawInput: {
        steps: [
          { title: 'Read issue', status: 'done' },
          { title: 'Patch module', status: 'in_progress' },
        ],
      },
    },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working on patch.' } },
  ]);
  assert.ok(replayed.latestPlan);
  assert.equal(replayed.latestPlan.plan.totalCount, 2);
  assert.equal(replayed.latestPlan.plan.completedCount, 1);
  assert.equal(replayed.latestPlan.plan.currentStepTitle, 'Patch module');

  // 3. End-to-end Live Todo + Watchdog stall linkage + timeline exclusion
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-plan-wd-'));
  let clock = Date.now() + 10_000;
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    watchdog: {
      enabled: true,
      inactivityWarnMs: 60_000,
      stuckToolWarnMs: 60_000,
      hardTimeoutMs: 180_000,
      hardAction: 'warn_only',
    },
    projects: [{ id: 'p-plan', name: 'PlanProj', directory: root, repositories: [] }],
  });
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(
    config,
    { github: new GitHubFake(), feishu: new FeishuFake(), codex },
    undefined,
    { now: () => clock },
  );
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const coordId = loop.store.projects.routing('p-plan')!.coordinatorTaskId;
  codex.complete(loop.store.actors.task(coordId).threadId!, 'Ready');
  await loop.tick();

  const receipt = await loop.projectAction(coordId, {
    action: 'dispatch',
    requestId: 'req-plan-1',
    role: 'worker',
    title: '验证实时计划与看门狗联动',
    prompt: 'Long prompt instructions about verifying live plan and watchdog',
    execution: testExecution.worker,
  }) as { taskId: string };
  await loop.tick();

  const worker = loop.store.actors.task(receipt.taskId);
  assert.ok(worker.threadId && worker.turnId);
  assert.equal(worker.source.kind, 'dispatch');
  if (worker.source.kind === 'dispatch') {
    assert.equal(worker.source.title, '验证实时计划与看门狗联动');
  }

  codex.onEvent?.({
    threadId: worker.threadId,
    turnId: worker.turnId,
    itemId: null,
    kind: 'turn_start',
    label: '开始',
    text: '',
    createdAt: clock,
  });
  const planEv = createPlanUpdateEvent({
    threadId: worker.threadId,
    turnId: worker.turnId,
    steps: [
      { title: '收集复现日志', status: 'completed' },
      { title: '执行回归测试', status: 'in_progress' },
    ],
    createdAt: clock,
  });
  assert.ok(planEv);
  codex.onEvent?.(planEv);

  const reader = new ProjectDashboardReader(loop.store, loop.execution, root, loop.watchdog, () => config.execution.coordinator);
  const overviewBefore = reader.overview();
  const cardBefore = overviewBefore.tasks.find(t => t.id === worker.id);
  assert.ok(cardBefore);
  assert.equal(cardBefore.displayTitle, '验证实时计划与看门狗联动');
  assert.ok(cardBefore.currentPlan);
  assert.equal(cardBefore.currentPlan.completedCount, 1);
  assert.equal(cardBefore.currentPlan.currentStepTitle, '执行回归测试');
  assert.equal(cardBefore.currentPlan.stalled, false);

  // Advance clock past inactivityWarnMs -> Watchdog warns -> plan links stall!
  clock += 70_000;
  await loop.watchdog.check(clock);
  const overviewAfter = reader.overview();
  const cardAfter = overviewAfter.tasks.find(t => t.id === worker.id);
  assert.ok(cardAfter);
  assert.equal(cardAfter.operational.stall?.level, 'warn');
  assert.equal(cardAfter.currentPlan?.stalled, true);
  assert.equal(cardAfter.currentPlan?.stallLevel, 'warn');

  // Task detail excludes plan_update from timeline and events
  const detail = await reader.taskDetail(worker.id);
  assert.ok(detail);
  assert.ok(detail.currentPlan);
  assert.equal(detail.events.some(e => e.kind === 'plan_update'), false);
  assert.equal(detail.timeline.some(e => e.id.includes('__plan__')), false);
});

test('PR #111 live reasoning effort switching API (worker & coordinator), LAN 403 guard, and web:/dashboard: directChat projection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-effort-chat-'));
  const agyWorker = { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const };
  const config = configSchema.parse({
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      worker: [testExecution.worker, agyWorker],
    },
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'p-eff', name: 'EffortProj', directory: root, repositories: [] }],
  });
  const agy = new CodexFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu: new FeishuFake(),
    codex,
    agy,
  });
  const authGuard = new LoopbackCsrfGuard('secret-local-token');
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.commandPort(),
    authGuard,
    watchdog: loop.watchdog,
    coordinatorExecution: () => config.execution.coordinator,
    config,
    dataDir: root,
    host: '127.0.0.1',
    port: 0,
  });
  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const coordId = loop.store.projects.routing('p-eff')!.coordinatorTaskId;
  agy.complete(loop.store.actors.task(coordId).threadId!, 'Coordinator online');
  await loop.tick();

  const dispatched = await loop.projectAction(coordId, {
    action: 'dispatch',
    requestId: 'req-eff-1',
    role: 'worker',
    title: '挡位切换与问答测试',
    prompt: 'Verify reasoning effort switching',
    execution: agyWorker,
  }) as { taskId: string };
  await loop.tick();

  // 1. Missing CSRF token rejected with 403
  const unauthRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(dispatched.taskId)}/reasoning-effort`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reasoningEffort: 'low' }),
  });
  assert.equal(unauthRes.status, 403);

  const authHeaders = {
    'content-type': 'application/json',
    'x-agentloop-token': 'secret-local-token',
  };

  // 2. Invalid effort for gemini-4-neon (e.g. 'none') rejected with 400
  const badEffortRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(dispatched.taskId)}/reasoning-effort`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ reasoningEffort: 'none' }),
  });
  assert.equal(badEffortRes.status, 400);

  // 3. Unknown actor rejected with 404
  const notFoundRes = await fetch(`${dashboard.url}/api/v1/actors/missing-actor/reasoning-effort`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ reasoningEffort: 'low' }),
  });
  assert.equal(notFoundRes.status, 404);

  // 4. Switch worker effort live (without restarting thread) -> 200 & persisted
  const workerRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(dispatched.taskId)}/reasoning-effort`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ reasoningEffort: 'xhigh' }),
  });
  assert.equal(workerRes.status, 200);
  const workerPayload = await workerRes.json() as { ok: boolean; execution: { reasoningEffort: string; allowedEfforts: string[] }; appliesOn: string };
  assert.equal(workerPayload.ok, true);
  assert.equal(workerPayload.execution.reasoningEffort, 'xhigh');
  assert.deepEqual(workerPayload.execution.allowedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(workerPayload.appliesOn, 'next_turn');
  assert.equal(loop.projects.executionProfile(dispatched.taskId)?.reasoningEffort, 'xhigh');

  // 5. Switch coordinator effort live -> 200 & reflected in executionProfile and /api/snapshot
  const coordRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordId)}/reasoning-effort`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ reasoningEffort: 'medium' }),
  });
  assert.equal(coordRes.status, 200);
  assert.equal(loop.projects.executionProfile(coordId)?.reasoningEffort, 'medium');

  const snapRes = await fetch(`${dashboard.url}/api/snapshot`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json() as { tasks: Array<{ id: string; displayTitle: string; execution: { reasoningEffort: string; allowedEfforts: string[] } | null }> };
  const snapCoord = snap.tasks.find(item => item.id === coordId);
  assert.equal(snapCoord?.execution?.reasoningEffort, 'medium');
  assert.deepEqual(snapCoord?.execution?.allowedEfforts, ['low', 'medium', 'high', 'xhigh']);
  const snapWorker = snap.tasks.find(item => item.id === dispatched.taskId);
  assert.equal(snapWorker?.displayTitle, '挡位切换与问答测试');
  assert.equal(snapWorker?.execution?.reasoningEffort, 'xhigh');

  // 6. Send a web message via /api/v1/actors/:taskId/messages (id prefix web:) & verify directChat projects it as channel='dashboard'
  const msgRes = await fetch(`${dashboard.url}/api/v1/actors/${encodeURIComponent(coordId)}/messages`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ text: '目前进展如何？' }),
  });
  assert.equal(msgRes.status, 202);
  await loop.lanes.drain();

  const detailRes = await fetch(`${dashboard.url}/api/tasks/${encodeURIComponent(coordId)}`);
  assert.equal(detailRes.status, 200);
  const detailPayload = await detailRes.json() as { directChat: Array<{ role: string; text: string; channel?: string }> };
  assert.ok(detailPayload.directChat.some(m => m.role === 'user' && m.text === '目前进展如何？' && m.channel === 'dashboard'));
});
