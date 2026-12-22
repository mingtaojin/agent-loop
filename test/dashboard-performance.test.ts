import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Task } from '../src/domain.js';
import type { ExecutionEvent } from '../src/execution-events.js';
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
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  t.after(async () => { await dashboard?.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  for (let index = 0; index < diagnosticRetentionLimit + 100; index++) store.diagnostic('scope', 'same failure');
  assert.equal(store.diagnostics().filter(item => item.scope === 'scope' && item.message === 'same failure').length, 1);
  dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0, host: '127.0.0.1' });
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
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  t.after(async () => { await dashboard?.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  source.publish(saved.id, event('turn_start', 'inProgress', 10));
  source.publish(saved.id, { ...event('agent_message', 'Visible output', 11), label: '最终回答' });
  source.publish(saved.id, event('tool_output', 'PRIVATE_OUTPUT', 12));
  dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0, host: '127.0.0.1' });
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
