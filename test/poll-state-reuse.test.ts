import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { incomingSchema, type Task } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'poll-state-'));
  const store = new ControlPlaneStore(root);
  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coordinator = store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'project:app:coordinator', prompt: 'Coordinate app', contextDirectory: root, skillPath: null, createdAt: 1,
  });
  const created = store.actors.createWorker({
    id: 'task',
    projectId: 'app',
    sourceId: 'project:app:dispatch:source',
    prompt: 'Original',
    dispatchedAt: 1,
    dispatchRequestId: 'req-1',
    dispatchedByActorId: coordinator.id,
    contextDirectory: root,
    skillPath: null,
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 1,
  });
  const task: Task = {
    ...created,
    status: 'idle',
    executionStatus: 'idle',
    chatId: 'chat',
    threadId: 'thread',
    threadBackend: 'codex',
    threadNode: 'local',
    turnId: null,
    updatedAt: 1,
  };
  store.actors.saveTask(task);
  const db = new DatabaseSync(join(root, 'tasks.sqlite'));
  t.after(async () => { db.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, coordinator, task, db };
}

test('repeated task reads isolate caller mutations and reflect saved updates', async t => {
  const { store, task } = await fixture(t);
  const first = store.actors.task(task.id);
  assert.equal(first.source.kind, 'dispatch');
  if (first.source.kind === 'dispatch') first.source.prompt = 'Unsaved change';
  first.recovery.lastError = 'Unsaved error';
  for (const value of [
    store.actors.task(task.id),
    store.actors.tasks().find(item => item.id === task.id),
    store.actors.taskForSource(task.sourceId),
    store.actors.taskForChat('chat'),
    store.actors.taskForThread('thread'),
  ]) {
    assert.deepEqual(value, task);
  }
  store.actors.saveTask({ ...task, reason: 'Saved change' });
  assert.equal(store.actors.task(task.id).reason, 'Saved change');
});

test('task reads observe external edits, rollback and deletion', async t => {
  const { store, task, db } = await fixture(t);
  assert.deepEqual(store.actors.task(task.id), task);
  db.prepare('UPDATE actors SET reason = ? WHERE id = ?').run('External', task.id);
  assert.equal(store.actors.task(task.id).reason, 'External');
  assert.throws(() => store.transaction(() => {
    store.actors.saveTask({ ...task, reason: 'Uncommitted' });
    assert.equal(store.actors.task(task.id).reason, 'Uncommitted');
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.actors.taskForChat('chat')?.reason, 'External');
  db.prepare('DELETE FROM actors WHERE id = ?').run(task.id);
  assert.equal(store.actors.taskForThread('thread'), null);
  assert.throws(() => store.actors.task(task.id), /Unknown task/);
});

test('repeated polling reuses SQL preparation without retaining parameter bindings', async t => {
  const { root, task, coordinator } = await fixture(t);
  const reader = new ControlPlaneStore(root, { readOnly: true });
  t.after(() => reader.close());
  const preparing = t.mock.method(DatabaseSync.prototype, 'prepare');
  for (let i = 0; i < 10; i++) {
    assert.equal(reader.actors.findTask(task.id)?.id, task.id);
    assert.equal(reader.actors.findTask(coordinator.id)?.id, coordinator.id);
    assert.equal(reader.actors.findTask('missing'), null);
  }
  assert.equal(preparing.mock.calls.filter(call => call.arguments[0] === 'SELECT * FROM actors WHERE id = ?').length, 1);
});

test('completion state observes writes, reopen, external edits and rollback', async t => {
  const { store, coordinator, task, db } = await fixture(t);
  assert.equal(store.actors.isCompleted(task.id), false);
  store.actors.recordCompletion({
    taskId: task.id,
    callerId: coordinator.id,
    projectId: 'app',
    requestId: 'done-1',
    outcome: 'delivered',
    summary: 'Done',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
  });
  assert.equal(store.actors.isCompleted(task.id), true);
  assert.throws(() => store.transaction(() => {
    store.actors.reopenCompletion(task.id);
    assert.equal(store.actors.isCompleted(task.id), false);
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(store.actors.isCompleted(task.id), true);
  db.prepare("UPDATE actors SET completion_state = 'active' WHERE id = ?").run(task.id);
  assert.equal(store.actors.isCompleted(task.id), false);
});

test('read-only stores see changed records and reject reads after closing', async t => {
  const { root, store, task } = await fixture(t);
  const reader = new ControlPlaneStore(root, { readOnly: true });
  assert.deepEqual(reader.actors.task(task.id), task);
  store.actors.saveTask({ ...task, reason: 'Changed' });
  assert.equal(reader.actors.task(task.id).reason, 'Changed');
  reader.close();
  assert.throws(() => reader.actors.task(task.id));
});

test('event and inbox polling preserve ordered facts', async t => {
  const { store, task } = await fixture(t);
  const source = new ExecutionFixture();
  for (let i = 0; i < 12; i++) {
    source.publish(task.id, {
      threadId: 'thread', turnId: 'turn', itemId: `item-${i}`, kind: 'agent_message',
      label: 'Assistant', text: `Reply ${i}`, createdAt: i + 1,
    });
    const message = incomingSchema.parse({ id: `input-${i}`, chatId: 'chat', senderId: 'owner', text: `Request ${i}`, attachments: [], createdAt: i + 1 });
    assert.equal(store.mailbox.receive(task.id, message), true);
  }
  const events = source.execution.current(task.id);
  const inputs = store.mailbox.inputs(task.id);
  assert.deepEqual(events.map(event => event.text), Array.from({ length: 12 }, (_, i) => `Reply ${i}`));
  assert.deepEqual(inputs.map(input => input.message.text), Array.from({ length: 12 }, (_, i) => `Request ${i}`));
});
