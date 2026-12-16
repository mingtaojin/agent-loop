import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SchemaVersionMismatchError } from '../src/domain.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import { createV4Database } from './schema-v4.js';

function seedV4State(db: DatabaseSync): void {
  db.exec(`
    INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
      thread_id, thread_backend, session_generation, created_at, updated_at
    ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'running', 'running', 'Coordinate p1',
      'thread-coord', 'agy', 2, 1, 1);
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
      delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      execution_backend, execution_model, execution_effort, thread_id, thread_backend, session_generation, created_at, updated_at
    ) VALUES ('worker-a', 'p1', 'project:p1:dispatch:coord:req-a', 'worker', '/data/tasks/worker-a', 'idle', 'idle',
      'Do A', 2, 'req-a', 'coord', 'agy', 'gemini-4-neon', 'high', 'thread-a', 'agy', 0, 2, 2);
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, reason,
      delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      execution_backend, execution_model, execution_effort, session_generation, created_at, updated_at
    ) VALUES ('worker-b', 'p1', 'project:p1:dispatch:coord:req-b', 'worker', '/data/tasks/worker-b', 'paused', 'unbound', 'Migrated',
      'Do B', 3, 'req-b', 'coord', 'agy', 'claude-opus-5-5', 'high', 1, 3, 3);
    INSERT INTO actor_thread_history (thread_id, actor_id, backend, session_generation, archive_reason, archived_at)
      VALUES ('thread-old-b', 'worker-b', 'codex', 0, 'execution_migration', 5);
    INSERT INTO execution_migrations (
      id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
      from_backend, from_model, from_effort, to_backend, to_model, to_effort,
      previous_thread_id, previous_thread_backend, new_generation, migrated_at
    ) VALUES ('migration:worker-b:mig-1', 'worker-b', 'mig-1', 'fingerprint', 'operator:cli', NULL, 0,
      'codex', 'gpt-6.1-sol', 'high', 'agy', 'claude-opus-5-5', 'high', 'thread-old-b', 'codex', 1, 5);
    INSERT INTO execution_events (actor_id, thread_id, thread_backend, turn_id, item_id, event_key, seq, kind, label, text, is_final_answer, created_at)
      VALUES ('worker-a', 'thread-a', 'agy', 'turn-1', 'item-1', 'key-1', 1, 'agent_message', '最终回答', 'Finished A', 1, 10);
  `);
}

function columnsByTable(db: { prepare(sql: string): { all(): unknown[] } }): Record<string, string[]> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
  return Object.fromEntries(tables.map(table => [
    table,
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(row => row.name).sort(),
  ]));
}

function assertOwnerLockReleased(dir: string): void {
  const ownerCheck = new DatabaseSync(join(dir, 'owner.sqlite'));
  ownerCheck.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;');
  ownerCheck.close();
}

function createV5Database(dir: string, seed?: (db: DatabaseSync) => void): void {
  new ControlPlaneStore(dir).close();
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    db.exec('DROP TABLE project_decisions');
    seed?.(db);
    db.exec('PRAGMA user_version = 5; COMMIT');
  } finally {
    db.close();
  }
}

test('read-write open chains v4 -> v5 -> v6 upgrade in place and preserves actors, threads, migrations and events', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createV4Database(dir, seedV4State);

  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  const coordinator = store.actors.task('coord');
  assert.equal(coordinator.threadId, 'thread-coord');
  assert.equal(coordinator.threadBackend, 'agy');
  assert.equal(coordinator.threadNode, 'local');
  assert.equal(store.actors.sessionGeneration('coord'), 2);

  const workerA = store.actors.task('worker-a');
  assert.deepEqual(workerA.workerExecution?.profile, { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.equal(workerA.threadNode, 'local');
  assert.deepEqual(store.actors.readExecutionEvents('worker-a').map(event => event.text), ['Finished A']);

  const workerB = store.actors.task('worker-b');
  assert.equal(workerB.threadId, null);
  assert.equal(workerB.threadNode, null);
  assert.equal(workerB.status, 'paused');
  assert.deepEqual(workerB.workerExecution?.migrations, [{
    from: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    to: { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'high' },
    previousThreadId: 'thread-old-b',
    previousThreadBackend: 'codex',
    previousThreadNode: 'local',
    requestId: 'mig-1',
    actor: 'operator:cli',
    migratedAt: 5,
  }]);
  assert.equal(store.actors.findMigration('worker-b', 'mig-1')?.previousThreadNode, 'local');

  assert.deepEqual(store.actors.resolveThreadRoute('thread-a'), { backend: 'agy', node: 'local' });
  assert.deepEqual(store.actors.resolveThreadRoute('thread-old-b'), { backend: 'codex', node: 'local' });
  assert.equal(store.actors.archivedThread('thread-old-b')?.node, 'local');

  const rawActors = store.db.prepare('SELECT id, execution_node, thread_node FROM actors ORDER BY id').all();
  assert.deepEqual(rawActors.map(row => ({ ...row })), [
    { id: 'coord', execution_node: null, thread_node: 'local' },
    { id: 'worker-a', execution_node: 'local', thread_node: 'local' },
    { id: 'worker-b', execution_node: 'local', thread_node: null },
  ]);
  assert.deepEqual({ ...store.db.prepare('SELECT from_node, to_node, previous_thread_node FROM execution_migrations').get() },
    { from_node: 'local', to_node: 'local', previous_thread_node: 'local' });
  assert.deepEqual({ ...store.db.prepare('SELECT thread_node FROM execution_events').get() }, { thread_node: 'local' });

  const remote = store.actors.createWorker({
    id: 'worker-neo', projectId: 'p1', sourceId: 'project:p1:dispatch:coord:req-neo', prompt: 'Do remotely',
    dispatchedAt: 4, dispatchRequestId: 'req-neo', dispatchedByActorId: 'coord', contextDirectory: '/data/tasks/worker-neo', skillPath: null,
    execution: { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
  });
  assert.deepEqual(remote.workerExecution?.profile, { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' });
  store.actors.saveTask({ ...remote, threadId: 'thread-neo', threadBackend: 'agy', threadNode: 'neo', status: 'idle', executionStatus: 'idle', updatedAt: 5 });
  assert.deepEqual(store.actors.resolveThreadRoute('thread-neo'), { backend: 'agy', node: 'neo' });
  const upgradedColumns = columnsByTable(store.db);
  store.close();

  const reopened = new ControlPlaneStore(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.actors.task('worker-neo').threadNode, 'neo');
  assert.equal(reopened.actors.task('coord').threadNode, 'local');

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-fresh-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(upgradedColumns, columnsByTable(fresh.db));

  const decision = reopened.projects.createDecision({
    projectId: 'p1',
    coordinatorTaskId: 'coord',
    requestId: 'after-v4-upgrade',
    title: 'Confirm rollout window',
    summary: 'Choose release schedule after v4->v6 migration.',
    options: [{ id: 'now', label: 'Release now', recommended: true }, { id: 'later', label: 'Wait for Monday' }],
  });
  assert.equal(decision.status, 'open');
  assert.equal(reopened.projects.getDecision('p1', decision.id).title, 'Confirm rollout window');

  assert.throws(() => reopened.db.prepare("UPDATE actors SET execution_node = 'neo' WHERE id = 'coord'").run(), /CHECK constraint failed/);
  assert.throws(() => reopened.db.prepare("UPDATE actors SET execution_node = NULL WHERE id = 'worker-a'").run(), /CHECK constraint failed/);
  assert.throws(() => reopened.db.prepare("UPDATE actors SET thread_id = 't-bad', thread_backend = 'agy', thread_node = NULL WHERE id = 'worker-b'").run(), /CHECK constraint failed/);
  assert.throws(() => reopened.db.prepare("UPDATE actors SET thread_node = '   ' WHERE id = 'worker-a'").run(), /CHECK constraint failed/);
});

test('a failed v4 upgrade rolls back completely, releases the owner lock and succeeds on the next open', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-upgrade-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createV4Database(dir, seedV4State);
  const corrupt = new DatabaseSync(join(dir, 'tasks.sqlite'));
  corrupt.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO execution_events (actor_id, thread_id, thread_backend, turn_id, item_id, event_key, seq, kind, label, text, is_final_answer, created_at)
    VALUES ('missing-actor', 'thread-orphan', 'agy', 'turn-1', 'item-1', 'orphan-key', 1, 'error', 'err', 'orphan', 0, 11);
  `);
  corrupt.close();

  assert.throws(() => new ControlPlaneStore(dir), /foreign key integrity/);
  assertOwnerLockReleased(dir);
  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 4);
  assert.equal((raw.prepare('PRAGMA table_info(actors)').all() as { name: string }[]).some(row => row.name === 'execution_node'), false);
  assert.equal((raw.prepare('SELECT count(*) AS count FROM actors').get() as { count: number }).count, 3);
  raw.exec("DELETE FROM execution_events WHERE actor_id = 'missing-actor'");
  raw.close();

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal(store.actors.task('worker-a').threadNode, 'local');
});

test('a v5 database missing required node columns fails fast and releases owner lock', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-missing-cols-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createV4Database(dir, seedV4State);
  const broken = new DatabaseSync(join(dir, 'tasks.sqlite'));
  broken.exec('PRAGMA user_version = 5');
  broken.close();

  assert.throws(
    () => new ControlPlaneStore(dir),
    error => error instanceof SchemaVersionMismatchError && /missing columns:.*actors\.execution_node/.test(error.message),
  );
  assertOwnerLockReleased(dir);
});

test('read-write open upgrades a v5 database to v6 in place, preserves data, and enables project_decisions constraints', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-to-v6-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  createV5Database(dir, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        thread_id, thread_backend, thread_node, session_generation, created_at, updated_at
      ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'idle', 'idle', 'Coordinate p1',
        'thread-coord', 'agy', 'local', 1, 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        execution_backend, execution_model, execution_effort, execution_node,
        thread_id, thread_backend, thread_node, session_generation, created_at, updated_at
      ) VALUES ('worker-a', 'p1', 'project:p1:dispatch:coord:req-a', 'worker', '/data/tasks/worker-a', 'idle', 'idle',
        'Do A', 2, 'req-a', 'coord', 'agy', 'gemini-4-neon', 'high', 'neo',
        'thread-a', 'agy', 'neo', 0, 2, 2);
      INSERT INTO project_records (
        project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id, record_key, text, created_at
      ) VALUES ('p1', 1, 'rec-1', 'coord', 'project', NULL, 'note', 'Keep v5 record', 3);
    `);
  });

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
  assert.equal(store.actors.task('worker-a').threadNode, 'neo');
  assert.deepEqual(store.projects.project('p1')?.records.map(r => r.text), ['Keep v5 record']);

  const decision = store.projects.createDecision({
    projectId: 'p1',
    coordinatorTaskId: 'coord',
    requestId: 'v5-upgrade-dec',
    title: 'Approve migration path',
    summary: 'Choose target schema rollout.',
    options: [{ id: 'a', label: 'Option A', recommended: true }, { id: 'b', label: 'Option B' }],
  });
  assert.equal(store.projects.findDecision(decision.id)?.status, 'open');
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES ('bad-open', 'p1', 'coord', NULL, 'req-bad', 'Title', 'Summary', '[]', 'open', '{"kind":"resolved"}', NULL, 1, 1)
    `).run(),
    /CHECK constraint failed/,
  );

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-compare-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(columnsByTable(store.db), columnsByTable(fresh.db));
});

test('read-only stores refuse an unmigrated v5 database without modifying it and read after read-write upgrade', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-readonly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  createV5Database(dir, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        session_generation, created_at, updated_at
      ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'idle', 'unbound', 'Coordinate p1', 0, 1, 1);
    `);
  });

  assert.throws(
    () => new ControlPlaneStore(dir, { readOnly: true }),
    error => error instanceof SchemaVersionMismatchError
      && error.foundVersion === 5
      && error.expectedVersion === SCHEMA_VERSION,
  );
  assertOwnerLockReleased(dir);
  const checkRaw = new DatabaseSync(join(dir, 'tasks.sqlite'), { readOnly: true });
  assert.equal((checkRaw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 5);
  checkRaw.close();

  new ControlPlaneStore(dir).close();
  const reader = new ControlPlaneStore(dir, { readOnly: true });
  t.after(() => reader.close());
  assert.deepEqual(reader.projects.listDecisions('p1'), []);
  assert.equal(reader.actors.task('coord').id, 'coord');
});

test('read-only stores refuse an unmigrated v4 database but read it after a read-write upgrade', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-readonly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createV4Database(dir, seedV4State);

  assert.throws(() => new ControlPlaneStore(dir, { readOnly: true }), error => error instanceof SchemaVersionMismatchError && error.foundVersion === 4);
  new ControlPlaneStore(dir).close();
  const reader = new ControlPlaneStore(dir, { readOnly: true });
  t.after(() => reader.close());
  assert.equal(reader.actors.task('worker-a').threadNode, 'local');
});

test('fresh v5 constraints pair thread routes and bind execution nodes to worker roles', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-constraints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  store.db.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1)").run();
  store.actors.createCoordinator({ id: 'coord', projectId: 'p1', sourceId: 'project:p1', prompt: 'Coordinate', contextDirectory: '/data/coord', skillPath: null });
  const worker = store.actors.createWorker({
    id: 'worker', projectId: 'p1', sourceId: 'project:p1:dispatch:coord:req', prompt: 'Work', dispatchedAt: 1, dispatchRequestId: 'req',
    dispatchedByActorId: 'coord', contextDirectory: '/data/worker', skillPath: null,
    execution: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
  });
  assert.equal((store.db.prepare("SELECT execution_node FROM actors WHERE id = 'worker'").get() as { execution_node: string }).execution_node, 'local');

  assert.throws(() => store.db.prepare("UPDATE actors SET execution_node = 'neo' WHERE id = 'coord'").run(), /CHECK constraint failed/);
  assert.throws(() => store.db.prepare("UPDATE actors SET execution_node = NULL WHERE id = 'worker'").run(), /CHECK constraint failed/);
  assert.throws(() => store.db.prepare("UPDATE actors SET thread_id = 't', thread_backend = 'agy' WHERE id = 'worker'").run(), /CHECK constraint failed/);
  assert.throws(() => store.db.prepare("UPDATE actors SET thread_node = 'neo' WHERE id = 'worker'").run(), /CHECK constraint failed/);
  store.db.prepare("UPDATE actors SET thread_id = 't', thread_backend = 'agy', thread_node = 'neo' WHERE id = 'worker'").run();
  assert.equal(store.actors.task(worker.id).threadNode, 'neo');
});
