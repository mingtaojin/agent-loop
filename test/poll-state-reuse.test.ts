import { ExecutionFixture } from './execution-fixture.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { incomingSchema, taskSchema } from '../src/domain.js';
import { Store } from '../src/store.js';
import { TaskCompletion, taskCompletionSchema } from '../src/task-completion.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'poll-state-'));
  const store = new Store(root);
  const task = taskSchema.parse({
    id: 'task', sourceId: 'project:app:dispatch:source',
    source: { kind: 'dispatch', projectId: 'app', prompt: 'Original', dispatchedAt: 1 },
    contextDirectory: root, status: 'idle', reason: null, prompt: '', promptHash: '', skillPath: null,
    chatId: 'chat', threadId: 'thread', turnId: null, executionStatus: 'idle', lastHandledTurnId: null,
    requests: [], createdAt: 1, updatedAt: 1,
  });
  store.saveTask(task);
  const db = new DatabaseSync(join(root, 'tasks.sqlite'));
  t.after(async () => { db.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, task, db, get completion() { return new TaskCompletion(store); } };
}

test('repeated task snapshots reuse validation and isolate caller mutations', async t => {
  const { store, task } = await fixture(t);
  assert.equal(typeof taskSchema.parse, 'function');
  const parsing = t.mock.method(taskSchema, 'parse');
  const first = store.task(task.id);
  assert.equal(first.source.kind, 'dispatch');
  if (first.source.kind === 'dispatch') first.source.prompt = 'Unsaved change';
  first.recovery.lastError = 'Unsaved error';
  for (const value of [store.task(task.id), store.tasks()[0], store.taskForSource(task.sourceId), store.taskForChat('chat'), store.taskForThread('thread')]) {
    assert.deepEqual(value, task);
  }
  assert.equal(parsing.mock.callCount(), 1);
  store.saveTask({ ...task, reason: 'Saved change' });
  assert.equal(store.task(task.id).reason, 'Saved change');
  assert.equal(parsing.mock.callCount(), 2);
});

test('task snapshots observe external edits, rollback, invalid data and deletion', async t => {
  const { store, task, db } = await fixture(t);
  assert.deepEqual(store.task(task.id), task);
  db.prepare('UPDATE tasks SET payload=? WHERE id=?').run(JSON.stringify({ ...task, reason: 'External' }), task.id);
  assert.equal(store.task(task.id).reason, 'External');
  assert.throws(() => store.transaction(() => {
    store.saveTask({ ...task, reason: 'Uncommitted' });
    assert.equal(store.tasks()[0]?.reason, 'Uncommitted');
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.taskForChat('chat')?.reason, 'External');
  db.prepare('UPDATE tasks SET payload=? WHERE id=?').run('{}', task.id);
  assert.throws(() => store.task(task.id));
  db.prepare('DELETE FROM tasks WHERE id=?').run(task.id);
  assert.equal(store.taskForThread('thread'), null);
  assert.deepEqual(store.tasks(), []);
  assert.throws(() => store.task(task.id), /Unknown task/);
});

test('repeated polling reuses SQL preparation without retaining parameter bindings', async t => {
  const { store } = await fixture(t);
  store.setMeta('one', 'first'); store.setMeta('two', 'second');
  const preparing = t.mock.method(DatabaseSync.prototype, 'prepare');
  for (let i = 0; i < 10; i++) {
    assert.equal(store.meta('one'), 'first'); assert.equal(store.meta('two'), 'second'); assert.equal(store.meta('missing'), null);
  }
  assert.equal(preparing.mock.calls.filter(call => call.arguments[0] === 'SELECT value FROM meta WHERE key=?').length, 1);
});

test('completion status reuse observes writes, external edits, deletion and rollback', async t => {
  const { store, task, db, completion } = await fixture(t);
  const key = `task-completion:${task.id}`;
  const open = completion.read(task.id);
  const completed = taskCompletionSchema.parse({ ...open, lifecycle: { kind: 'completed', outcome: 'delivered', summary: 'Done', deliveryReferences: [], at: 1, operationId: 'done' } });
  store.setMeta(key, JSON.stringify(open));
  const parsing = t.mock.method(taskCompletionSchema, 'parse');
  for (let i = 0; i < 10; i++) assert.equal(completion.completed(task.id), false);
  assert.equal(parsing.mock.callCount(), 1);
  store.setMeta(key, JSON.stringify(completed));
  assert.equal(completion.completed(task.id), true);
  assert.throws(() => store.transaction(() => {
    store.setMeta(key, JSON.stringify(open));
    assert.equal(completion.completed(task.id), false);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(completion.completed(task.id), true);
  db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(open), key);
  assert.equal(completion.completed(task.id), false);
  db.prepare('UPDATE meta SET value=? WHERE key=?').run('{}', key);
  assert.throws(() => completion.completed(task.id));
  db.prepare('DELETE FROM meta WHERE key=?').run(key);
  assert.equal(completion.completed(task.id), false);
});

test('read-only stores see changed cached records and reject reads after closing', async t => {
  const { root, store, task } = await fixture(t);
  const reader = new Store(root, { readOnly: true });
  assert.deepEqual(reader.task(task.id), task);
  store.saveTask({ ...task, reason: 'Changed' });
  assert.equal(reader.task(task.id).reason, 'Changed');
  reader.close();
  assert.throws(() => reader.task(task.id));
});

test('event and inbox polling reuse compiled validation and preserve ordered facts', async t => {
  const { store, task } = await fixture(t);
  const source = new ExecutionFixture();
  for (let i = 0; i < 12; i++) {
    source.publish(task.id, { threadId: 'thread', turnId: 'turn', itemId: `item-${i}`, kind: 'agent_message',
      label: 'Assistant', text: `Reply ${i}`, createdAt: i + 1 });
    const message = incomingSchema.parse({ id: `input-${i}`, chatId: 'chat', senderId: 'owner', text: `Request ${i}`, attachments: [], createdAt: i + 1 });
    assert.equal(store.receive(task.id, message), true);
  }
  const events = source.execution.current(task.id);
  const inputs = store.inputs(task.id);
  assert.deepEqual(events.map(event => event.text), Array.from({ length: 12 }, (_, i) => `Reply ${i}`));
  assert.deepEqual(inputs.map(input => input.message.text), Array.from({ length: 12 }, (_, i) => `Request ${i}`));
  assert.ok(inputs.every(input => input.provenance.kind === 'user' && input.provenance.message.id === input.id));
  const compile = t.mock.method(globalThis, 'Function');
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(source.execution.current(task.id), events);
    assert.deepEqual(store.inputs(task.id), inputs);
  }
  assert.equal(compile.mock.callCount(), 0);
});
