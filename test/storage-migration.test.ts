import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { businessTaskIdSchema, SchemaVersionMismatchError } from '../src/domain.js';
import { createPlanUpdateEvent, parseStoredExecutionPlan } from '../src/execution-events.js';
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

function indexesByName(db: { prepare(sql: string): { all(): unknown[] } }): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map(row => row.name);
}

const V6_EXECUTION_EVENTS_DDL = `CREATE TABLE execution_events__v6 (
  actor_id        TEXT    NOT NULL REFERENCES actors(id),
  thread_id       TEXT    NOT NULL,
  thread_backend  TEXT    NOT NULL CHECK (thread_backend IN ('codex', 'agy')),
  thread_node     TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(thread_node)) > 0),
  turn_id         TEXT,
  item_id         TEXT,
  event_key       TEXT    NOT NULL,
  seq             INTEGER NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status', 'error')),
  label           TEXT    NOT NULL,
  text            TEXT    NOT NULL,
  is_final_answer INTEGER NOT NULL DEFAULT 0 CHECK (is_final_answer IN (0, 1)),
  created_at      INTEGER,
  PRIMARY KEY (actor_id, thread_id, event_key)
) STRICT;`;

function rebuildExecutionEventsToV6(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(V6_EXECUTION_EVENTS_DDL);
  db.exec(`
    INSERT INTO execution_events__v6 SELECT * FROM execution_events;
    DROP TABLE execution_events;
    ALTER TABLE execution_events__v6 RENAME TO execution_events;
    CREATE INDEX idx_execution_events_actor_seq ON execution_events (actor_id, seq);
    CREATE INDEX idx_execution_events_thread_seq ON execution_events (thread_id, seq);
  `);
  db.exec('PRAGMA foreign_keys = ON;');
}

const V7_ACTORS_DDL = `CREATE TABLE actors__v7 (
  id                              TEXT    PRIMARY KEY,
  project_id                      TEXT    NOT NULL REFERENCES projects(id),
  source_id                       TEXT    NOT NULL UNIQUE,
  role                            TEXT    NOT NULL CHECK (role IN ('coordinator', 'worker')),
  context_directory               TEXT    NOT NULL,
  skill_path                      TEXT,
  lifecycle_status                TEXT    NOT NULL CHECK (lifecycle_status IN ('pending', 'running', 'idle', 'paused', 'failed')),
  execution_status                TEXT    NOT NULL CHECK (execution_status IN ('unbound', 'idle', 'running', 'completed', 'interrupted', 'failed', 'unknown')),
  reason                          TEXT,
  coordinator_prompt              TEXT,
  delegation_prompt               TEXT,
  dispatched_at                   INTEGER,
  dispatch_request_id             TEXT,
  dispatched_by_actor_id          TEXT    REFERENCES actors(id),
  issue_id                        TEXT,
  business_task_id                TEXT    REFERENCES business_tasks(id),
  predecessor_actor_id            TEXT    REFERENCES actors(id),
  execution_backend               TEXT    CHECK (execution_backend IS NULL OR execution_backend IN ('codex', 'agy')),
  execution_model                 TEXT,
  execution_effort                TEXT    CHECK (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh')),
  execution_node                  TEXT    CHECK (execution_node IS NULL OR length(trim(execution_node)) > 0),
  chat_id                         TEXT    UNIQUE,
  group_generation                INTEGER NOT NULL DEFAULT 0 CHECK (group_generation >= 0),
  thread_id                       TEXT    UNIQUE,
  thread_backend                  TEXT    CHECK (thread_backend IS NULL OR thread_backend IN ('codex', 'agy')),
  thread_node                     TEXT    CHECK (thread_node IS NULL OR length(trim(thread_node)) > 0),
  turn_id                         TEXT,
  last_handled_turn_id            TEXT,
  session_generation              INTEGER NOT NULL DEFAULT 0 CHECK (session_generation >= 0),
  last_rotated_generation         INTEGER,
  session_turn_count              INTEGER NOT NULL DEFAULT 0 CHECK (session_turn_count >= 0),
  last_counted_turn_id            TEXT,
  delivered_instructions_hash     TEXT,
  last_final_summary              TEXT,
  completion_state                TEXT    NOT NULL DEFAULT 'open' CHECK (completion_state IN ('open', 'delivered', 'terminated')),
  recovery_attempts               INTEGER NOT NULL DEFAULT 0 CHECK (recovery_attempts >= 0),
  recovery_next_attempt_at        INTEGER,
  recovery_last_error             TEXT,
  recovery_interrupted_turn_id    TEXT,
  recovery_last_continuation_seq  INTEGER,
  created_at                      INTEGER NOT NULL,
  updated_at                      INTEGER NOT NULL,
  FOREIGN KEY (project_id, issue_id) REFERENCES project_issues(project_id, issue_id),
  CHECK (
    (thread_id IS NULL AND thread_backend IS NULL AND thread_node IS NULL)
    OR (thread_id IS NOT NULL AND thread_backend IS NOT NULL AND thread_node IS NOT NULL)
  ),
  CHECK (
    (
      role = 'coordinator'
      AND coordinator_prompt IS NOT NULL AND length(trim(coordinator_prompt)) > 0
      AND delegation_prompt IS NULL
      AND dispatched_at IS NULL
      AND dispatch_request_id IS NULL
      AND dispatched_by_actor_id IS NULL
      AND issue_id IS NULL
      AND business_task_id IS NULL
      AND predecessor_actor_id IS NULL
      AND execution_backend IS NULL
      AND execution_model IS NULL
      AND execution_effort IS NULL
      AND execution_node IS NULL
      AND completion_state = 'open'
    )
    OR (
      role = 'worker'
      AND coordinator_prompt IS NULL
      AND delegation_prompt IS NOT NULL AND length(trim(delegation_prompt)) > 0
      AND dispatched_at IS NOT NULL
      AND dispatch_request_id IS NOT NULL
      AND dispatched_by_actor_id IS NOT NULL
      AND execution_backend IS NOT NULL
      AND execution_model IS NOT NULL
      AND execution_effort IS NOT NULL
      AND execution_node IS NOT NULL
    )
  )
) STRICT;`;

function rebuildActorsToV7(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  db.exec(V7_ACTORS_DDL);
  db.exec(`
    INSERT INTO actors__v7 (
      id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
      coordinator_prompt, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      issue_id, business_task_id, predecessor_actor_id,
      execution_backend, execution_model, execution_effort, execution_node,
      chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
      session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
      delivered_instructions_hash, last_final_summary, completion_state,
      recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
      recovery_last_continuation_seq, created_at, updated_at
    )
    SELECT
      id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
      coordinator_prompt, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      issue_id, business_task_id, predecessor_actor_id,
      execution_backend, execution_model, CASE WHEN role = 'coordinator' THEN NULL ELSE execution_effort END, execution_node,
      chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
      session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
      delivered_instructions_hash, last_final_summary, completion_state,
      recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
      recovery_last_continuation_seq, created_at, updated_at
    FROM actors;
    DROP TABLE actors;
    ALTER TABLE actors__v7 RENAME TO actors;
    CREATE UNIQUE INDEX idx_actors_one_coordinator_per_project ON actors (project_id) WHERE role = 'coordinator';
    CREATE UNIQUE INDEX idx_actors_worker_dispatch_unique ON actors (project_id, dispatched_by_actor_id, dispatch_request_id) WHERE role = 'worker';
    CREATE INDEX idx_actors_project_role ON actors (project_id, role, updated_at DESC);
    CREATE INDEX idx_actors_business_task ON actors (business_task_id) WHERE business_task_id IS NOT NULL;
    CREATE INDEX idx_actors_project_issue ON actors (project_id, issue_id) WHERE issue_id IS NOT NULL;
  `);
  db.exec('PRAGMA foreign_keys = ON;');
}

function createV7Database(dir: string, seed?: (db: DatabaseSync) => void): void {
  new ControlPlaneStore(dir).close();
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    rebuildActorsToV7(db);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    seed?.(db);
    db.exec('PRAGMA user_version = 7; COMMIT');
  } finally {
    db.close();
  }
}

function createV6Database(dir: string, seed?: (db: DatabaseSync) => void): void {
  new ControlPlaneStore(dir).close();
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    rebuildActorsToV7(db);
    rebuildExecutionEventsToV6(db);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    seed?.(db);
    db.exec('PRAGMA user_version = 6; COMMIT');
  } finally {
    db.close();
  }
}

function createV5Database(dir: string, seed?: (db: DatabaseSync) => void): void {
  new ControlPlaneStore(dir).close();
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    rebuildActorsToV7(db);
    rebuildExecutionEventsToV6(db);
    db.exec('PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
    db.exec('DROP TABLE project_decisions');
    seed?.(db);
    db.exec('PRAGMA user_version = 5; COMMIT');
  } finally {
    db.close();
  }
}

test('read-write open chains v4 -> v5 -> v6 -> v7 upgrade in place and preserves actors, threads, migrations and events', async t => {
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

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v7-fresh-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(upgradedColumns, columnsByTable(fresh.db));
  assert.deepEqual(indexesByName(reopened.db), indexesByName(fresh.db));

  const decision = reopened.projects.createDecision({
    projectId: 'p1',
    coordinatorTaskId: 'coord',
    requestId: 'after-v4-upgrade',
    title: 'Confirm rollout window',
    summary: 'Choose release schedule after v4->v7 migration.',
    options: [{ id: 'now', label: 'Release now', recommended: true }, { id: 'later', label: 'Wait for Monday' }],
  });
  assert.equal(decision.status, 'open');
  assert.equal(reopened.projects.getDecision('p1', decision.id).title, 'Confirm rollout window');

  const planEvent = createPlanUpdateEvent({
    threadId: 'thread-a',
    turnId: 'turn-after-v4',
    steps: [{ title: 'Verify v7 plan write', status: 'in_progress' }],
    createdAt: 500,
  });
  assert.ok(planEvent);
  reopened.actors.recordExecutionEvent('worker-a', { backend: 'agy', node: 'local' }, planEvent);
  assert.equal(parseStoredExecutionPlan(reopened.actors.latestPlanEvent('worker-a', 'thread-a')!.text)?.totalCount, 1);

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

test('read-write open chains v5 -> v6 -> v7 upgrade in place, preserves data, and enables project_decisions and plan_update', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-to-v7-'));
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
      INSERT INTO execution_events (
        actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
        kind, label, text, is_final_answer, created_at
      ) VALUES ('worker-a', 'thread-a', 'agy', 'neo', 'turn-1', 'msg-1', 'k-1', 1, 'agent_message', 'Agent', 'V5 event', 0, 100);
    `);
  });

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(store.actors.task('worker-a').threadNode, 'neo');
  assert.deepEqual(store.projects.project('p1')?.records.map(r => r.text), ['Keep v5 record']);
  assert.deepEqual(store.actors.readExecutionEvents('worker-a').map(e => e.text), ['V5 event']);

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

  const planEvent = createPlanUpdateEvent({
    threadId: 'thread-a',
    turnId: 'turn-2',
    steps: [{ title: 'Step after v5->v7', status: 'in_progress' }],
    createdAt: 200,
  });
  assert.ok(planEvent);
  store.actors.recordExecutionEvent('worker-a', { backend: 'agy', node: 'neo' }, planEvent);
  assert.equal(parseStoredExecutionPlan(store.actors.latestPlanEvent('worker-a', 'thread-a')!.text)?.currentStepTitle, 'Step after v5->v7');

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v7-compare-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(columnsByTable(store.db), columnsByTable(fresh.db));
  assert.deepEqual(indexesByName(store.db), indexesByName(fresh.db));
});

test('read-write open upgrades a real v6 database to v7 losslessly, preserves all rows, enables plan_update in-place upsert, and is idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-to-v7-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  createV6Database(dir, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        thread_id, thread_backend, thread_node, session_generation, created_at, updated_at
      ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'running', 'running', 'Coordinate p1',
        'thread-coord', 'agy', 'local', 1, 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        execution_backend, execution_model, execution_effort, execution_node,
        thread_id, thread_backend, thread_node, session_generation, created_at, updated_at
      ) VALUES ('worker-1', 'p1', 'project:p1:dispatch:coord:req-1', 'worker', '/data/tasks/worker-1', 'running', 'running',
        'Implement feature', 2, 'req-1', 'coord', 'codex', 'gpt-6.1-sol', 'high', 'local',
        'thread-w1', 'codex', 'local', 0, 2, 2);
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
        lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
        version, created_at, updated_at
      ) VALUES (
        'bt-1', 'p1', 'coord', 'Feature task', 'manual', 'manual:chat:m1',
        '{"kind":"manual","messageId":"m1","chatId":"chat","senderId":"u1","text":"Implement feature","createdAt":10}',
        'active', NULL, 'In progress', 10, 'coord', 1, 10, 10
      );
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES (
        'dec-1', 'p1', 'coord', 'bt-1', 'req-dec-1',
        'Choose strategy', 'Pick migration path', '[{"id":"a","label":"A"}]', 'open', NULL, NULL, 12, 12
      );
      INSERT INTO project_records (
        project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id, record_key, text, created_at
      ) VALUES ('p1', 1, 'rec-v6', 'coord', 'project', NULL, 'plan-note', 'Preserve v6 record', 15);
      INSERT INTO actor_mailbox (
        id, actor_id, provenance_kind, sender_id, source_chat_id, chat_type, from_actor_id,
        text, reply_to_json, provenance_json, associated_request_id, status, error, created_at, updated_at
      ) VALUES (
        'mb-1', 'worker-1', 'user', 'u1', 'chat-1', 'group', NULL,
        'Hello v6', NULL, '{"kind":"user","message":{"id":"m1","chatId":"chat-1","senderId":"u1","text":"Hello v6","attachments":[],"createdAt":20,"chatType":"group"}}',
        NULL, 'delivered', NULL, 20, 20
      );
      INSERT INTO actor_outbox (
        id, actor_id, kind, text, status, created_at, updated_at
      ) VALUES ('ob-1', 'coord', 'system_notice', 'Notice v6', 'sent', 25, 25);
      INSERT INTO execution_events (
        actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
        kind, label, text, is_final_answer, created_at
      ) VALUES
        ('coord', 'thread-coord', 'agy', 'local', 'turn-c1', NULL, '["thread-coord","turn-c1",null,"turn"]', 1, 'turn_start', '本轮开始', 'inProgress', 0, 100),
        ('coord', 'thread-coord', 'agy', 'local', 'turn-c1', 'msg-c1', '["thread-coord","turn-c1","msg-c1","agent"]', 2, 'agent_message', '最终回答', 'Coord summary', 1, 110),
        ('worker-1', 'thread-w1', 'codex', 'local', 'turn-w1', 'cmd-1', '["thread-w1","turn-w1","cmd-1","tool"]', 1, 'tool_end', '命令 · completed', '$ npm test', 0, 120),
        ('worker-1', 'thread-w1', 'codex', 'local', 'turn-w1', NULL, '["thread-w1","turn-w1",null,"error"]', 2, 'error', '执行错误', 'transient hiccup', 0, 130);
    `);
  });

  // Verify pre-upgrade v6 database rejects plan_update and snapshot exact execution_events rows.
  let beforeEvents: Array<Record<string, unknown>>;
  {
    const pre = new DatabaseSync(join(dir, 'tasks.sqlite'));
    try {
      assert.equal((pre.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
      assert.throws(() => pre.prepare(`
        INSERT INTO execution_events (
          actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
          kind, label, text, is_final_answer, created_at
        ) VALUES ('worker-1', 'thread-w1', 'codex', 'local', 'turn-w1', 'plan', 'k-pre', 3, 'plan_update', '任务步骤 · 0/1', '{}', 0, 140)
      `).run(), /CHECK constraint failed/);
      beforeEvents = pre.prepare('SELECT * FROM execution_events ORDER BY actor_id, seq').all().map(row => ({ ...row }));
    } finally {
      pre.close();
    }
  }

  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  // Exact row-for-row preservation of all 13 columns of execution_events.
  const afterEvents = store.db.prepare('SELECT * FROM execution_events ORDER BY actor_id, seq').all().map(row => ({ ...row }));
  assert.deepEqual(afterEvents, beforeEvents);

  // Zero data loss across other tables.
  assert.equal(store.projects.project('p1')?.records.at(0)?.text, 'Preserve v6 record');
  assert.equal(store.projects.getBusinessTask('p1', businessTaskIdSchema.parse('bt-1')).title, 'Feature task');
  assert.equal(store.projects.getDecision('p1', 'dec-1').title, 'Choose strategy');
  assert.equal(store.mailbox.inputs('worker-1').length, 1);
  assert.equal(store.outbox.outputs('coord').length, 1);

  // Inserting and updating plan_update succeeds and overwrites in place (zero row bloat).
  const initialCount = store.actors.executionEventCount('worker-1');
  const firstPlan = createPlanUpdateEvent({
    threadId: 'thread-w1',
    turnId: 'turn-w2',
    steps: [
      { title: 'Read schema', status: 'in_progress' },
      { title: 'Run tests', status: 'pending' },
    ],
    createdAt: 1_000,
  });
  const secondPlan = createPlanUpdateEvent({
    threadId: 'thread-w1',
    turnId: 'turn-w2',
    steps: [
      { title: 'Read schema', status: 'done' },
      { title: 'Run tests', status: 'in_progress' },
    ],
    createdAt: 2_000,
  });
  assert.ok(firstPlan && secondPlan);
  store.actors.recordExecutionEvent('worker-1', { backend: 'codex', node: 'local' }, firstPlan);
  assert.equal(store.actors.executionEventCount('worker-1'), initialCount + 1);
  store.actors.recordExecutionEvent('worker-1', { backend: 'codex', node: 'local' }, secondPlan);
  assert.equal(store.actors.executionEventCount('worker-1'), initialCount + 1);

  const persistedPlan = store.actors.latestPlanEvent('worker-1', 'thread-w1');
  assert.ok(persistedPlan);
  const parsedPlan = parseStoredExecutionPlan(persistedPlan.text);
  assert.equal(parsedPlan?.completedCount, 1);
  assert.equal(parsedPlan?.currentStepIndex, 1);
  assert.equal(parsedPlan?.steps[0]?.startedAt, 1_000);
  assert.equal(parsedPlan?.steps[1]?.startedAt, 2_000);

  const upgradedColumns = columnsByTable(store.db);
  const upgradedIndexes = indexesByName(store.db);
  store.close();

  // Reopen is idempotent and matches fresh v8 schema columns + indexes.
  const reopened = new ControlPlaneStore(dir);
  t.after(() => reopened.close());
  assert.equal((reopened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  assert.equal(reopened.actors.executionEventCount('worker-1'), initialCount + 1);

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v7-fresh-compare-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(upgradedColumns, columnsByTable(fresh.db));
  assert.deepEqual(upgradedIndexes, indexesByName(fresh.db));
  assert.ok(upgradedIndexes.includes('idx_execution_events_plan_latest'));
});

test('a failed v6 -> v7 upgrade rolls back completely to v6, releases owner lock, and succeeds once fixed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-upgrade-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  createV6Database(dir, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        thread_id, thread_backend, thread_node, session_generation, created_at, updated_at
      ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'idle', 'idle', 'Coordinate p1',
        'thread-coord', 'agy', 'local', 0, 1, 1);
    `);
  });

  const corrupt = new DatabaseSync(join(dir, 'tasks.sqlite'));
  corrupt.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
      kind, label, text, is_final_answer, created_at
    ) VALUES ('missing-actor', 'thread-orphan', 'agy', 'local', 'turn-1', 'item-1', 'orphan-key', 1, 'error', 'err', 'orphan', 0, 11);
  `);
  corrupt.close();

  assert.throws(() => new ControlPlaneStore(dir), /foreign key integrity/);
  assertOwnerLockReleased(dir);

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
  assert.throws(() => raw.prepare(`
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
      kind, label, text, is_final_answer, created_at
    ) VALUES ('coord', 'thread-coord', 'agy', 'local', 'turn-1', 'plan', 'k-plan', 1, 'plan_update', 'p', '{}', 0, 12)
  `).run(), /CHECK constraint failed/);
  raw.exec("DELETE FROM execution_events WHERE actor_id = 'missing-actor'");
  raw.close();

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
});

test('read-write open upgrades a real v7 database to v8 losslessly, preserves actors, enables display_title and coordinator execution_effort, and is idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v7-to-v8-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  createV7Database(dir, db => {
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
      ) VALUES ('worker-1', 'p1', 'project:p1:dispatch:coord:req-1', 'worker', '/data/tasks/worker-1', 'idle', 'idle',
        'Implement v7 work', 2, 'req-1', 'coord', 'agy', 'claude-opus-5-5', 'high', 'local',
        'thread-w1', 'agy', 'local', 0, 2, 2);
      INSERT INTO execution_events (
        actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
        kind, label, text, is_final_answer, created_at
      ) VALUES ('worker-1', 'thread-w1', 'agy', 'local', 'turn-1', 'plan', 'k-plan', 1, 'plan_update', '任务步骤 · 0/1', '{"steps":[{"title":"Done","status":"done"}],"totalCount":1,"completedCount":1,"inProgressCount":0,"pendingCount":0,"skippedCount":0,"failedCount":0,"currentStepIndex":null,"currentStepTitle":null,"currentStepStartedAt":null,"updatedAt":10}', 0, 10);
    `);
  });

  // Verify pre-upgrade v7 rejects coordinator execution_effort and lacks display_title.
  {
    const pre = new DatabaseSync(join(dir, 'tasks.sqlite'));
    try {
      assert.equal((pre.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 7);
      const cols = (pre.prepare('PRAGMA table_info(actors)').all() as Array<{ name: string }>).map(row => row.name);
      assert.equal(cols.includes('display_title'), false);
      assert.throws(
        () => pre.prepare("UPDATE actors SET execution_effort = 'medium' WHERE id = 'coord'").run(),
        /CHECK constraint failed/,
      );
    } finally {
      pre.close();
    }
  }

  // Read-only open refuses unmigrated v7 without mutating it.
  assert.throws(
    () => new ControlPlaneStore(dir, { readOnly: true }),
    error => error instanceof SchemaVersionMismatchError && error.foundVersion === 7 && error.expectedVersion === SCHEMA_VERSION,
  );
  assertOwnerLockReleased(dir);

  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 8);

  // Existing rows preserved losslessly with display_title = NULL.
  const migratedWorker = store.actors.task('worker-1');
  assert.equal(migratedWorker.source.kind, 'dispatch');
  if (migratedWorker.source.kind === 'dispatch') {
    assert.equal(migratedWorker.source.prompt, 'Implement v7 work');
    assert.equal(migratedWorker.source.title, undefined);
  }
  assert.equal(store.actors.coordinatorReasoningEffort('coord'), null);

  // Coordinator execution_effort override and worker display_title persist cleanly.
  const coordUpdate = store.actors.updateReasoningEffort('coord', 'medium', 100);
  assert.deepEqual(coordUpdate, { role: 'coordinator', previousEffort: null, nextEffort: 'medium' });
  assert.equal(store.actors.coordinatorReasoningEffort('coord'), 'medium');

  const titledWorker = store.actors.createWorker({
    id: 'worker-2',
    projectId: 'p1',
    sourceId: 'project:p1:dispatch:coord:req-2',
    prompt: 'Long raw prompt body',
    displayTitle: '精简短标题',
    dispatchedAt: 200,
    dispatchRequestId: 'req-2',
    dispatchedByActorId: 'coord',
    contextDirectory: '/data/tasks/worker-2',
    skillPath: null,
    execution: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
  });
  assert.equal(titledWorker.source.kind === 'dispatch' ? titledWorker.source.title : null, '精简短标题');

  const upgradedColumns = columnsByTable(store.db);
  const upgradedIndexes = indexesByName(store.db);
  store.close();

  const reopened = new ControlPlaneStore(dir);
  t.after(() => reopened.close());
  assert.equal((reopened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 8);
  assert.equal(reopened.actors.coordinatorReasoningEffort('coord'), 'medium');
  const reopenedWorker2 = reopened.actors.task('worker-2');
  assert.equal(reopenedWorker2.source.kind === 'dispatch' ? reopenedWorker2.source.title : null, '精简短标题');

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v8-fresh-compare-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(upgradedColumns, columnsByTable(fresh.db));
  assert.deepEqual(upgradedIndexes, indexesByName(fresh.db));
});

test('a failed v7 -> v8 upgrade rolls back completely to v7, releases owner lock, and succeeds once fixed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v7-upgrade-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  createV7Database(dir, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        session_generation, created_at, updated_at
      ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'idle', 'unbound', 'Coordinate p1', 0, 1, 1);
    `);
  });

  const corrupt = new DatabaseSync(join(dir, 'tasks.sqlite'));
  corrupt.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
      kind, label, text, is_final_answer, created_at
    ) VALUES ('missing-actor', 'thread-orphan', 'agy', 'local', 'turn-1', 'item-1', 'orphan-key', 1, 'error', 'err', 'orphan', 0, 11);
  `);
  corrupt.close();

  assert.throws(() => new ControlPlaneStore(dir), /foreign key integrity/);
  assertOwnerLockReleased(dir);

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 7);
  assert.equal((raw.prepare('PRAGMA table_info(actors)').all() as Array<{ name: string }>).some(row => row.name === 'display_title'), false);
  raw.exec("DELETE FROM execution_events WHERE actor_id = 'missing-actor'");
  raw.close();

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 8);
});

test('read-only stores refuse an unmigrated v6 database without modifying it and read after read-write upgrade', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-readonly-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  createV6Database(dir, db => {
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
      && error.foundVersion === 6
      && error.expectedVersion === SCHEMA_VERSION,
  );
  assertOwnerLockReleased(dir);
  const checkRaw = new DatabaseSync(join(dir, 'tasks.sqlite'), { readOnly: true });
  assert.equal((checkRaw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
  checkRaw.close();

  new ControlPlaneStore(dir).close();
  const reader = new ControlPlaneStore(dir, { readOnly: true });
  t.after(() => reader.close());
  assert.equal(reader.actors.task('coord').id, 'coord');
  assert.equal(reader.actors.latestPlanEvent('coord', 'missing'), null);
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
