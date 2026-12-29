import { ExecutionFixture } from './execution-fixture.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { Task } from '../src/domain.js';
import type { ExecutionEvent } from '../src/execution-events.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { ControlPlaneStore, diagnosticRetentionLimit } from '../src/storage/index.js';

function seedTask(store: ControlPlaneStore, root: string, id = 'task', patch: Partial<Task> = {}): Task {
  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coordinatorId = store.actors.coordinatorIdForProject('app') ?? store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'coord:source', prompt: 'Coordinate app', contextDirectory: root, skillPath: null, createdAt: 1,
  }).id;
  const worker = store.actors.createWorker({
    id,
    projectId: 'app',
    sourceId: `${id}:source`,
    prompt: 'Keep this user message',
    dispatchedAt: 1,
    dispatchRequestId: `req:${id}`,
    dispatchedByActorId: coordinatorId,
    contextDirectory: root,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 1,
  });
  const next: Task = {
    ...worker,
    status: 'idle',
    executionStatus: 'idle',
    chatId: id === 'task' ? 'chat' : `${id}-chat`,
    threadId: id === 'task' ? 'thread' : `${id}-thread`,
    threadBackend: 'codex',
    turnId: 'turn',
    ...patch,
  };
  store.actors.saveTask(next);
  return next;
}

function event(kind: ExecutionEvent['kind'], text: string, createdAt = 10): ExecutionEvent {
  return { threadId: 'thread', turnId: 'turn', itemId: 'item', kind, label: kind, text, createdAt };
}

test('thread event routing resolves only the task identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-thread-lookup-'));
  const store = new ControlPlaneStore(root); const saved = seedTask(store, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  assert.equal(store.actors.taskIdForThread(saved.threadId!), saved.id);
  assert.equal(store.actors.taskIdForThread('missing-thread'), null);
  saved.threadId = 'new-thread'; store.actors.saveTask(saved);
  assert.equal(store.actors.taskIdForThread('thread'), null);
  assert.equal(store.actors.taskIdForThread('new-thread'), saved.id);
  assert.throws(() => store.transaction(() => { saved.threadId = 'rolled-back-thread'; store.actors.saveTask(saved); throw new Error('rollback'); }));
  assert.equal(store.actors.taskIdForThread('new-thread'), saved.id);
  assert.equal(store.actors.taskIdForThread('rolled-back-thread'), null);
});

test('a rejected task save retains both existing thread routes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-thread-conflict-'));
  const store = new ControlPlaneStore(root); const saved = seedTask(store, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  seedTask(store, root, 'other');
  assert.throws(() => store.actors.saveTask({ ...saved, threadId: 'other-thread' }), /UNIQUE constraint failed/);
  assert.equal(store.actors.task(saved.id).threadId, 'thread');
  assert.equal(store.actors.taskIdForThread('thread'), saved.id);
  assert.equal(store.actors.taskIdForThread('other-thread'), 'other');
});

test('outbox status selection preserves insertion order and isolates tasks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-outbox-filter-'));
  const store = new ControlPlaneStore(root); const saved = seedTask(store, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  seedTask(store, root, 'other');
  const ids = (['sent', 'pending', 'dropped', 'uncertain', 'sending'] as const).map(status => {
    const id = store.outbox.enqueue(saved.id, status, status); store.outbox.markOutput(id, status); return id;
  });
  store.outbox.enqueue('other', 'Other pending message', 'other');
  assert.deepEqual(store.outbox.outputs(saved.id).map(row => row.id), ids);
  assert.deepEqual(store.outbox.outputs(saved.id, ['sending', 'pending', 'uncertain']).map(row => row.id), [ids[1], ids[3], ids[4]]);
  assert.deepEqual(store.outbox.outputs(saved.id, []), []);
  assert.deepEqual(store.outbox.outputs(saved.id, ['sent']).map(row => row.text), ['sent']);
  assert.equal(store.outbox.hasOutputs(saved.id, ['pending']), true);
  assert.equal(store.outbox.hasOutputs(saved.id, []), false);
});

test('diagnostics roll up duplicates and data_version invalidates the dashboard read model', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-cache-'));
  const source = new ExecutionFixture();
  const store = new ControlPlaneStore(root); const saved = seedTask(store, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  for (let index = 0; index < diagnosticRetentionLimit + 100; index++) store.diagnostic('scope', 'same failure');
  assert.equal(store.diagnostics().filter(item => item.scope === 'scope' && item.message === 'same failure').length, 1);
  const dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(async () => { await dashboard.close(); });
  const first = await (await fetch(dashboard.url + '/api/snapshot')).json();
  saved.updatedAt = 2; saved.reason = 'changed'; store.actors.saveTask(saved);
  const second = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(first.tasks.find((item: { id: string }) => item.id === saved.id).reason, null);
  assert.equal(second.tasks.find((item: { id: string }) => item.id === saved.id).reason, 'changed');
});

test('Dashboard v1 timeline exposes typed visible events and omits private tool output', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-v1-timeline-'));
  const source = new ExecutionFixture();
  const store = new ControlPlaneStore(root); const saved = seedTask(store, root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  source.publish(saved.id, event('turn_start', 'inProgress', 10));
  source.publish(saved.id, { ...event('agent_message', 'Visible output', 11), label: '最终回答' });
  source.publish(saved.id, event('tool_output', 'PRIVATE_OUTPUT', 12));
  const dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(async () => dashboard.close());
  const detail = await (await fetch(dashboard.url + '/api/tasks/' + saved.id)).json();
  assert.ok(detail.timeline.some((entry: { type: string }) => entry.type === 'PHASE'));
  assert.ok(detail.timeline.some((entry: { type: string }) => entry.type === 'OUTPUT'));
  assert.equal(detail.timeline.some((entry: { text: string }) => entry.text.includes('PRIVATE_OUTPUT')), false);
});

test('Dashboard v1 API remains under the 500 ms interface budget with a retained event fixture', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-v1-api-'));
  const source = new ExecutionFixture();
  const store = new ControlPlaneStore(root); const saved = seedTask(store, root);
  for (let index = 0; index < 500; index++) source.publish(saved.id, event('turn_status', 'running', index + 1));
  const dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(async () => { await dashboard.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const samples: number[] = [];
  for (let index = 0; index < 12; index++) {
    const started = performance.now();
    const response = await fetch(dashboard.url + (index % 2 ? '/api/projects' : '/api/snapshot'));
    await response.arrayBuffer();
    assert.equal(response.status, 200);
    samples.push(performance.now() - started);
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
  console.log(JSON.stringify({ benchmark: 'dashboard-v1-interface', count: samples.length, p50Ms: Number(samples[Math.floor(samples.length / 2)]!.toFixed(3)), p95Ms: Number(p95.toFixed(3)), maxMs: Number(samples.at(-1)!.toFixed(3)), thresholdMs: 500 }));
  assert.ok(p95 < 500, `dashboard p95 ${p95.toFixed(3)}ms exceeded 500ms`);
});

test('in-memory live execution publish does not mutate sqlite while normalized event projections remain bounded', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-no-trace-'));
  const store = new ControlPlaneStore(root); seedTask(store, root);
  const source = new ExecutionFixture();
  const db = new DatabaseSync(join(root, 'tasks.sqlite'));
  t.after(async () => { db.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const version = db.prepare('PRAGMA data_version').get();
  source.publish('task', event('agent_message', 'TRACE_SENTINEL'));
  assert.deepEqual(db.prepare('PRAGMA data_version').get(), version);
  assert.equal(store.actors.readExecutionEvents('task').length, 0);
  store.actors.recordExecutionEvent('task', { backend: 'agy', node: 'local' }, event('agent_delta', 'DELTA_SKIPPED'));
  store.actors.recordExecutionEvent('task', { backend: 'agy', node: 'local' }, event('tool_output', 'PRIVATE_TOOL_OUTPUT'));
  assert.equal(store.actors.readExecutionEvents('task').length, 0);
  source.restart();
  assert.deepEqual(source.execution.current('task'), []);
  assert.equal((await source.execution.read('task', 'thread')).entries[0]?.text, 'TRACE_SENTINEL');
});

test('runtime heartbeats keep workbench snapshot ETag 304 with fresh headers while business writes and stop invalidate it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-heartbeat-etag-'));
  const repoDir = join(root, 'repo');
  const dataDir = join(root, 'data');
  await mkdir(repoDir, { recursive: true });
  const config = configSchema.parse({
    execution: testExecution,
    dataDir,
    projects: [{ id: 'app', name: 'App', directory: repoDir, repositories: [], instructions: '' }],
    feishu: { userOpenId: 'owner' },
    pollIntervalMs: 60_000,
    executionPollMs: 60_000,
  });
  const loop = new ControlPlaneRuntime(config, {
    codex: new CodexFake(),
    feishu: new FeishuFake(),
    github: new GitHubFake(),
  });
  let loopClosed = false;
  await loop.start();
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.workbench,
    watchdog: loop.watchdog,
    workerSlots: loop.workerSlots,
    heartbeat: loop.heartbeatSource,
    dataDir,
    port: 0,
    host: '127.0.0.1',
  });
  t.after(async () => {
    await dashboard.close();
    if (!loopClosed) await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  const firstRes = await fetch(`${dashboard.url}/api/snapshot?view=workbench`);
  assert.equal(firstRes.status, 200);
  const etag1 = firstRes.headers.get('etag');
  const seen1 = Number(firstRes.headers.get('x-dashboard-runtime-last-seen'));
  const now1 = Number(firstRes.headers.get('x-dashboard-now'));
  assert.ok(etag1);
  assert.ok(Number.isFinite(seen1) && seen1 > 0);
  assert.ok(Number.isFinite(now1) && now1 > 0);
  const firstBody = await firstRes.json() as { runtime: { status: string; lastSeenAt: number } };
  assert.equal(firstBody.runtime.status, 'running');
  assert.equal(firstBody.runtime.lastSeenAt, seen1);

  // In-memory heartbeat tick must NOT invalidate ETag and must refresh response headers on 304.
  await new Promise(resolve => setTimeout(resolve, 15));
  await loop.tick();
  const res304Tick = await fetch(`${dashboard.url}/api/snapshot?view=workbench`, {
    headers: { 'if-none-match': etag1 },
  });
  assert.equal(res304Tick.status, 304);
  assert.equal(res304Tick.headers.get('etag'), etag1);
  const seen2 = Number(res304Tick.headers.get('x-dashboard-runtime-last-seen'));
  const now2 = Number(res304Tick.headers.get('x-dashboard-now'));
  assert.ok(seen2 > seen1, `expected heartbeat header to advance (${seen2} > ${seen1})`);
  assert.ok(now2 >= now1);

  // Even when a heartbeat is persisted to SQLite, businessMutationVersion stays unchanged -> still 304.
  await new Promise(resolve => setTimeout(resolve, 15));
  loop.store.saveHeartbeat('running', config.executionPollMs);
  await loop.tick();
  const res304Persisted = await fetch(`${dashboard.url}/api/snapshot?view=workbench`, {
    headers: { 'if-none-match': etag1 },
  });
  assert.equal(res304Persisted.status, 304);
  const seen3 = Number(res304Persisted.headers.get('x-dashboard-runtime-last-seen'));
  assert.ok(seen3 > seen2);

  // A 200 request without If-None-Match immediately reflects the fresh in-memory lastSeenAt.
  const fresh200 = await fetch(`${dashboard.url}/api/snapshot?view=workbench`);
  assert.equal(fresh200.status, 200);
  assert.equal(fresh200.headers.get('etag'), etag1);
  const freshBody = await fresh200.json() as { runtime: { lastSeenAt: number } };
  assert.equal(freshBody.runtime.lastSeenAt, seen3);

  // A real business write immediately invalidates ETag.
  const coordId = loop.store.actors.coordinatorIdForProject('app');
  assert.ok(coordId);
  const { businessTask } = loop.store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coordId,
    title: 'Real mutation invalidates ETag',
    source: { kind: 'manual', createdAt: Date.now() },
  });
  const afterWrite = await fetch(`${dashboard.url}/api/snapshot?view=workbench`, {
    headers: { 'if-none-match': etag1 },
  });
  assert.equal(afterWrite.status, 200);
  const etag2 = afterWrite.headers.get('etag');
  assert.ok(etag2 && etag2 !== etag1);
  const afterWriteBody = await afterWrite.json() as { businessTasks: Array<{ id: string }> };
  assert.ok(afterWriteBody.businessTasks.some(item => item.id === businessTask.id));

  // Stopping runtime (running -> stopped) immediately invalidates ETag even after writer store closes.
  await loop.close();
  loopClosed = true;
  const afterStop = await fetch(`${dashboard.url}/api/snapshot?view=workbench`, {
    headers: { 'if-none-match': etag2 },
  });
  const afterStopText = await afterStop.text();
  assert.equal(afterStop.status, 200, afterStopText);
  const etag3 = afterStop.headers.get('etag');
  assert.ok(etag3 && etag3 !== etag2);
  const afterStopBody = JSON.parse(afterStopText) as { runtime: { status: string } };
  assert.equal(afterStopBody.runtime.status, 'stopped');
});

test('workbench snapshot slims closed business tasks and archived workers while preserving supervisory items and full snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-workbench-slim-'));
  const store = new ControlPlaneStore(root);
  t.after(async () => {
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'app',
    sourceId: 'coord:1',
    prompt: 'Coordinate app',
    contextDirectory: root,
    skillPath: null,
    createdAt: 10,
  });

  // Active business task with one running worker + one completed historical worker (both must remain in workbench tasks).
  const { businessTask: bizActive } = store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coord.id,
    title: 'Active feature delivery',
    source: { kind: 'manual', createdAt: 100 },
    now: 100,
  });
  const wActiveRun = store.actors.createWorker({
    id: 'w-active-run',
    projectId: 'app',
    sourceId: 'w:active-run',
    prompt: 'Implement active step',
    displayTitle: 'Active running worker',
    dispatchedAt: 110,
    dispatchRequestId: 'req-active-run',
    dispatchedByActorId: coord.id,
    businessTaskId: bizActive.id,
    contextDirectory: root,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 110,
  });
  store.actors.saveTask({ ...wActiveRun, status: 'running', executionStatus: 'running', updatedAt: 120 });
  store.projects.assignBusinessTask('app', bizActive.id, wActiveRun.id, coord.id);

  const wActiveDone = store.actors.createWorker({
    id: 'w-active-done',
    projectId: 'app',
    sourceId: 'w:active-done',
    prompt: 'Completed step on active task',
    displayTitle: 'Active task completed worker',
    dispatchedAt: 115,
    dispatchRequestId: 'req-active-done',
    dispatchedByActorId: coord.id,
    businessTaskId: bizActive.id,
    contextDirectory: root,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 115,
  });
  store.actors.saveTask({ ...wActiveDone, status: 'idle', executionStatus: 'completed', updatedAt: 125 });
  store.projects.assignBusinessTask('app', bizActive.id, wActiveDone.id, coord.id);
  store.actors.recordCompletion({
    taskId: wActiveDone.id,
    callerId: coord.id,
    projectId: 'app',
    requestId: 'comp-active-done',
    outcome: 'delivered',
    summary: 'Step 1 delivered',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 130,
  });

  // Closed business task with long summary (>240 chars) and archived completed worker.
  const longArchiveSummary = 'Archived conclusion '.repeat(20).trim();
  assert.ok(longArchiveSummary.length > 300);
  const { businessTask: bizClosed } = store.projects.createBusinessTask({
    projectId: 'app',
    coordinatorTaskId: coord.id,
    title: 'Closed historical task',
    source: { kind: 'manual', createdAt: 200 },
    now: 200,
  });
  const wClosedDone = store.actors.createWorker({
    id: 'w-closed-done',
    projectId: 'app',
    sourceId: 'w:closed-done',
    prompt: 'Finished closed task work',
    displayTitle: 'Closed task worker',
    dispatchedAt: 210,
    dispatchRequestId: 'req-closed-done',
    dispatchedByActorId: coord.id,
    businessTaskId: bizClosed.id,
    contextDirectory: root,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 210,
  });
  store.actors.saveTask({ ...wClosedDone, status: 'idle', executionStatus: 'completed', updatedAt: 220 });
  store.projects.assignBusinessTask('app', bizClosed.id, wClosedDone.id, coord.id);
  store.actors.recordCompletion({
    taskId: wClosedDone.id,
    callerId: coord.id,
    projectId: 'app',
    requestId: 'comp-closed-done',
    outcome: 'delivered',
    summary: 'Done',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 225,
  });
  store.projects.closeBusinessTask({
    projectId: 'app',
    businessTaskId: bizClosed.id,
    authorTaskId: coord.id,
    outcome: 'delivered',
    summary: longArchiveSummary,
    now: 230,
  });

  // Standalone workers: one active, one archived.
  const wSoloActive = store.actors.createWorker({
    id: 'w-solo-active',
    projectId: 'app',
    sourceId: 'w:solo-active',
    prompt: 'Active standalone worker',
    displayTitle: 'Solo active',
    dispatchedAt: 300,
    dispatchRequestId: 'req-solo-active',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 300,
  });
  store.actors.saveTask({ ...wSoloActive, status: 'running', executionStatus: 'running', updatedAt: 310 });

  const wSoloArchived = store.actors.createWorker({
    id: 'w-solo-archived',
    projectId: 'app',
    sourceId: 'w:solo-archived',
    prompt: 'Archived standalone worker',
    displayTitle: 'Solo archived',
    dispatchedAt: 320,
    dispatchRequestId: 'req-solo-archived',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 320,
  });
  store.actors.saveTask({ ...wSoloArchived, status: 'idle', executionStatus: 'completed', updatedAt: 330 });
  store.actors.recordCompletion({
    taskId: wSoloArchived.id,
    callerId: coord.id,
    projectId: 'app',
    requestId: 'comp-solo-archived',
    outcome: 'delivered',
    summary: 'Standalone completed',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 335,
  });

  const reader = new ProjectDashboardReader(store);
  const workbench = reader.workbenchOverview();
  const full = reader.overview();

  // Workbench drops closed businessTasks and archived completed workers outside active business tasks.
  assert.deepEqual(workbench.businessTasks.map(b => b.id), [bizActive.id]);
  const wbTaskIds = new Set(workbench.tasks.map(item => item.id));
  assert.equal(wbTaskIds.has(coord.id), true);
  assert.equal(wbTaskIds.has(wActiveRun.id), true);
  assert.equal(wbTaskIds.has(wActiveDone.id), true);
  assert.equal(wbTaskIds.has(wSoloActive.id), true);
  assert.equal(wbTaskIds.has(wClosedDone.id), false);
  assert.equal(wbTaskIds.has(wSoloArchived.id), false);
  assert.deepEqual(workbench.unassociatedWorkers.map(item => item.id), [wSoloActive.id]);
  assert.deepEqual(workbench.projects[0]?.members, []);
  assert.deepEqual(workbench.projects[0]?.tasks, []);

  // Supervisory items & counts stay complete (active + archived), with compacted archived detail.
  assert.equal(workbench.supervisory.counts.archived, 2);
  const wbSupIds = new Set(workbench.supervisory.items.map(item => item.id));
  assert.equal(wbSupIds.has(`biz:${bizActive.id}`), true);
  assert.equal(wbSupIds.has(`biz:${bizClosed.id}`), true);
  assert.equal(wbSupIds.has(`worker:${wSoloActive.id}`), true);
  assert.equal(wbSupIds.has(`worker:${wSoloArchived.id}`), true);
  const wbClosedSup = workbench.supervisory.items.find(item => item.id === `biz:${bizClosed.id}`);
  assert.ok(wbClosedSup?.supervisory.detail);
  assert.ok(wbClosedSup.supervisory.detail.length <= 241);
  assert.ok(wbClosedSup.supervisory.detail.endsWith('…'));

  // Full overview stays 100% unchanged.
  assert.equal(full.businessTasks.some(b => b.id === bizClosed.id), true);
  assert.equal(full.tasks.some(item => item.id === wClosedDone.id), true);
  assert.equal(full.tasks.some(item => item.id === wSoloArchived.id), true);
  assert.equal(full.unassociatedWorkers.some(item => item.id === wSoloArchived.id), true);
  assert.equal(full.projects[0]?.members.length, 6);
  assert.equal(full.projects[0]?.tasks.length, 6);
  const fullClosedSup = full.supervisory.items.find(item => item.id === `biz:${bizClosed.id}`);
  assert.equal(fullClosedSup?.supervisory.detail, longArchiveSummary);

  // Verify HTTP endpoints match reader projections (both ?view=workbench and full /api/snapshot).
  const dashboard = await startDashboard({ dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(() => dashboard.close());
  const wbHttp = await (await fetch(`${dashboard.url}/api/snapshot?view=workbench`)).json() as typeof workbench;
  assert.deepEqual(wbHttp.businessTasks.map(b => b.id), [bizActive.id]);
  assert.equal(wbHttp.tasks.some(item => item.id === wClosedDone.id), false);
  assert.equal(wbHttp.unassociatedWorkers.some(item => item.id === wSoloArchived.id), false);
  assert.equal(wbHttp.supervisory.counts.archived, 2);
  assert.equal(wbHttp.supervisory.items.some(item => item.id === `biz:${bizClosed.id}`), true);

  const fullHttp = await (await fetch(`${dashboard.url}/api/snapshot`)).json() as typeof full;
  assert.equal(fullHttp.businessTasks.some(b => b.id === bizClosed.id), true);
  assert.equal(fullHttp.tasks.some(item => item.id === wClosedDone.id), true);
  assert.equal(fullHttp.unassociatedWorkers.some(item => item.id === wSoloArchived.id), true);
});
