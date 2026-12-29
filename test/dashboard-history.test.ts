import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ControlPlaneStore } from '../src/storage/index.js';
import type { Task } from '../src/domain.js';
import { startDashboard } from '../src/dashboard/server.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { executionKey } from '../src/execution-events.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';

function seedTask(store: ControlPlaneStore, root: string, patch: Partial<Task> = {}): Task {
  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coordinatorId = store.actors.coordinatorIdForProject('app') ?? store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'coord:source', prompt: 'Coordinate app', contextDirectory: root, skillPath: null, createdAt: 1,
  }).id;
  const worker = store.actors.createWorker({
    id: 'task',
    projectId: 'app',
    sourceId: 'source',
    prompt: 'Business question',
    dispatchedAt: 1,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: coordinatorId,
    contextDirectory: '/tmp',
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 1,
  });
  const next: Task = {
    ...worker,
    status: 'running',
    executionStatus: 'running',
    chatId: 'chat',
    threadId: 'thread',
    threadBackend: 'codex',
    turnId: 'turn',
    ...patch,
  };
  store.actors.saveTask(next);
  return next;
}

const event = (text: string) => ({ threadId: 'thread', turnId: 'turn', itemId: 'item', kind: 'agent_message' as const, label: 'Agent', text, createdAt: 2 });

async function streamText(url: string): Promise<string> {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 2000);
  try {
    const response = await fetch(url, { signal: abort.signal });
    const reader = response.body!.getReader();
    let text = '';
    while (!text.includes('event: reset')) { const result = await reader.read(); if (result.done) break; text += new TextDecoder().decode(result.value); }
    return text;
  } finally { clearTimeout(timeout); abort.abort(); }
}

test('detail rehydrates from Codex across process restart, retains business records on outage and resets old SSE cursors', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-history-'));
  const store = new ControlPlaneStore(directory); seedTask(store, directory);
  store.mailbox.receive('task', { id: 'input', chatId: 'chat', chatType: 'group', senderId: 'owner', text: 'Business input', attachments: [], createdAt: 1 });
  store.outbox.enqueue('task', 'Business final output', 'output');
  const source = new ExecutionFixture(); source.publish('task', event('Codex owned historical text'));
  let dashboard = await startDashboard({ dataDir: directory, port: 0, host: '127.0.0.1', execution: source.execution });
  t.after(async () => { await dashboard.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  for (let i = 0; i < 3; i++) await fetch(dashboard.url + '/api/snapshot');
  assert.deepEqual(source.reads, []);
  const first = await (await fetch(dashboard.url + '/api/tasks/task')).json();
  assert.equal(first.history.kind, 'available'); assert.match(JSON.stringify(first.timeline), /Codex owned historical text/);
  await dashboard.close(); source.restart();
  dashboard = await startDashboard({ dataDir: directory, port: 0, host: '127.0.0.1', execution: source.execution });
  assert.deepEqual(source.execution.current('task'), []);
  const second = await (await fetch(dashboard.url + '/api/tasks/task')).json();
  assert.match(JSON.stringify(second.timeline), /Codex owned historical text/); assert.notEqual(first.cursor, second.cursor);
  assert.match(await streamText(dashboard.url + '/api/events?taskId=task&after=' + encodeURIComponent(first.cursor)), /event: reset/);
  source.unavailable = true;
  const unavailable = await (await fetch(dashboard.url + '/api/tasks/task')).json();
  assert.equal(unavailable.history.kind, 'unavailable');
  assert.equal(unavailable.inputs[0].text, 'Business input'); assert.equal(unavailable.outputs[0].text, 'Business final output');
  assert.match(JSON.stringify(unavailable.timeline), /Business input/);
});

test('task binding is revalidated after history awaits, and fetch-to-subscribe rotation requests reset', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-binding-'));
  const store = new ControlPlaneStore(directory); const saved = seedTask(store, directory);
  let release!: () => void, entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const execution = new LiveExecution({ readHistory: async threadId => {
    if (threadId === 'thread') { entered(); await new Promise<void>(resolve => { release = resolve; }); }
    const item = { ...event(threadId === 'thread' ? 'obsolete' : 'current'), threadId };
    return [{ ...item, key: executionKey(item) }];
  } });
  const dashboard = await startDashboard({ dataDir: directory, port: 0, host: '127.0.0.1', execution });
  t.after(async () => { await dashboard.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const request = fetch(dashboard.url + '/api/tasks/task'); await reading;
  store.actors.saveTask({ ...saved, threadId: 'replacement' }); release();
  const detail = await (await request).json();
  assert.equal(detail.threadId, 'replacement'); assert.doesNotMatch(JSON.stringify(detail.timeline), /obsolete/);
  store.actors.saveTask({ ...saved, threadId: 'newer' });
  assert.match(await streamText(dashboard.url + '/api/events?taskId=task&threadId=replacement&after=' + encodeURIComponent(detail.cursor)), /event: reset/);
});

test('an unbound subscription stays open and detaches synchronously when its task disappears', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-unbound-'));
  const store = new ControlPlaneStore(directory); seedTask(store, directory, { threadId: null, threadBackend: null, turnId: null });
  const execution = new LiveExecution();
  const subscribe = execution.subscribe.bind(execution);
  let subscribed = 0, delivered = 0;
  execution.subscribe = listener => {
    subscribed++;
    const detach = subscribe(change => { delivered++; listener(change); });
    return () => { subscribed--; detach(); };
  };
  const dashboard = await startDashboard({ dataDir: directory, port: 0, host: '127.0.0.1', execution });
  const abort = new AbortController();
  t.after(async () => { abort.abort(); await dashboard.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const response = await fetch(dashboard.url + '/api/events?taskId=task&threadId=&after=' + encodeURIComponent(execution.cursor), { signal: abort.signal });
  const reader = response.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.doesNotMatch(first, /event: reset/);
  assert.equal(subscribed, 1);
  const db = new DatabaseSync(join(directory, 'tasks.sqlite'));
  try { db.exec("DELETE FROM actors WHERE id = 'task'"); } finally { db.close(); }
  execution.publish('other', event('one'));
  assert.equal(subscribed, 0);
  execution.publish('other', event('two'));
  assert.equal(delivered, 1);
  const rest = new TextDecoder().decode((await reader.read()).value);
  assert.match(rest, /event: reset/);
  assert.equal((await reader.read()).done, true);
});

test('a task removed during a history read returns not found', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dashboard-removed-'));
  const store = new ControlPlaneStore(directory); seedTask(store, directory);
  let release!: () => void, entered!: () => void;
  const reading = new Promise<void>(resolve => { entered = resolve; });
  const execution = new LiveExecution({ readHistory: async () => { entered(); await new Promise<void>(resolve => { release = resolve; }); return []; } });
  const dashboard = await startDashboard({ dataDir: directory, port: 0, host: '127.0.0.1', execution });
  t.after(async () => { await dashboard.close(); store.close(); await rm(directory, { recursive: true, force: true }); });
  const request = fetch(dashboard.url + '/api/tasks/task'); await reading;
  const db = new DatabaseSync(join(directory, 'tasks.sqlite'));
  try { db.exec("DELETE FROM actors WHERE id = 'task'"); } finally { db.close(); }
  release();
  assert.equal((await request).status, 404);
});
