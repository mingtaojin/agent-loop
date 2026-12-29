import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { businessTaskIdSchema, CURRENT_TOOL_CONTRACT_VERSION, SchemaVersionMismatchError } from '../src/domain.js';
import { createPlanUpdateEvent, parseStoredExecutionPlan } from '../src/execution-events.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import { boundWorkerProfile } from '../src/execution.js';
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

const V8_ACTORS_DDL = V7_ACTORS_DDL
  .replace('actors__v7', 'actors__v8')
  .replace('  delegation_prompt', '  display_title                   TEXT    CHECK (display_title IS NULL OR length(trim(display_title)) > 0),\n  delegation_prompt')
  .replace('AND delegation_prompt IS NULL', 'AND display_title IS NULL\n      AND delegation_prompt IS NULL')
  .replace('AND execution_effort IS NULL', "AND (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'))");

const PROJECT_DECISIONS_DDL = `CREATE TABLE project_decisions (
  id                        TEXT    PRIMARY KEY,
  project_id                TEXT    NOT NULL REFERENCES projects(id),
  coordinator_actor_id      TEXT    NOT NULL REFERENCES actors(id),
  business_task_id          TEXT    REFERENCES business_tasks(id),
  request_id                TEXT    NOT NULL,
  title                     TEXT    NOT NULL CHECK (length(trim(title)) > 0),
  summary                   TEXT    NOT NULL CHECK (length(trim(summary)) > 0),
  options_json              TEXT    NOT NULL,
  status                    TEXT    NOT NULL CHECK (status IN ('open', 'resolved', 'dismissed')),
  resolution_json           TEXT,
  response_idempotency_key  TEXT,
  created_at                INTEGER NOT NULL,
  updated_at                INTEGER NOT NULL,
  UNIQUE (project_id, request_id),
  CHECK ((status = 'open' AND resolution_json IS NULL) OR (status != 'open' AND resolution_json IS NOT NULL))
) STRICT;
CREATE INDEX idx_project_decisions_project_status ON project_decisions (project_id, status, updated_at);
CREATE INDEX idx_project_decisions_coordinator_status ON project_decisions (coordinator_actor_id, status, updated_at);
CREATE INDEX idx_project_decisions_business ON project_decisions (business_task_id) WHERE business_task_id IS NOT NULL;`;

async function createVersionDatabase(dir: string, version: 5 | 6 | 7 | 8, seed?: (db: DatabaseSync) => void): Promise<void> {
  await createV4Database(dir);
  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
    db.exec(version >= 8 ? V8_ACTORS_DDL : V7_ACTORS_DDL);
    db.exec(`
      DROP TABLE actors;
      ALTER TABLE ${version >= 8 ? 'actors__v8' : 'actors__v7'} RENAME TO actors;
      CREATE UNIQUE INDEX idx_actors_one_coordinator_per_project ON actors (project_id) WHERE role = 'coordinator';
      CREATE UNIQUE INDEX idx_actors_worker_dispatch_unique ON actors (project_id, dispatched_by_actor_id, dispatch_request_id) WHERE role = 'worker';
      CREATE INDEX idx_actors_project_role ON actors (project_id, role, updated_at DESC);
      CREATE INDEX idx_actors_business_task ON actors (business_task_id) WHERE business_task_id IS NOT NULL;
      CREATE INDEX idx_actors_project_issue ON actors (project_id, issue_id) WHERE issue_id IS NOT NULL;
    `);
    db.exec(`
      CREATE TABLE actor_thread_history__v5 (
        thread_id          TEXT    PRIMARY KEY,
        actor_id           TEXT    NOT NULL REFERENCES actors(id),
        backend            TEXT    NOT NULL CHECK (backend IN ('codex', 'agy')),
        node               TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(node)) > 0),
        session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
        archive_reason     TEXT    NOT NULL CHECK (archive_reason IN ('coordinator_rotation', 'execution_migration')),
        archived_at        INTEGER NOT NULL
      ) STRICT;
      DROP TABLE actor_thread_history;
      ALTER TABLE actor_thread_history__v5 RENAME TO actor_thread_history;
      CREATE INDEX idx_actor_thread_history_actor ON actor_thread_history (actor_id, session_generation DESC);

      CREATE TABLE execution_migrations__v5 (
        id                      TEXT    PRIMARY KEY,
        actor_id                TEXT    NOT NULL REFERENCES actors(id),
        request_id              TEXT    NOT NULL,
        fingerprint             TEXT    NOT NULL,
        operator_actor          TEXT    NOT NULL,
        reason                  TEXT,
        force_offline_abandon   INTEGER NOT NULL DEFAULT 0 CHECK (force_offline_abandon IN (0, 1)),
        from_backend            TEXT    CHECK (from_backend IS NULL OR from_backend IN ('codex', 'agy')),
        from_model              TEXT,
        from_effort             TEXT,
        from_node               TEXT    CHECK (from_node IS NULL OR length(trim(from_node)) > 0),
        to_backend              TEXT    NOT NULL CHECK (to_backend IN ('codex', 'agy')),
        to_model                TEXT    NOT NULL,
        to_effort               TEXT    NOT NULL,
        to_node                 TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(to_node)) > 0),
        previous_thread_id      TEXT,
        previous_thread_backend TEXT,
        previous_thread_node    TEXT    CHECK (previous_thread_node IS NULL OR length(trim(previous_thread_node)) > 0),
        new_generation          INTEGER NOT NULL CHECK (new_generation > 0),
        migrated_at             INTEGER NOT NULL,
        UNIQUE (actor_id, request_id)
      ) STRICT;
      DROP TABLE execution_migrations;
      ALTER TABLE execution_migrations__v5 RENAME TO execution_migrations;
      CREATE INDEX idx_execution_migrations_actor ON execution_migrations (actor_id, migrated_at ASC);

      CREATE TABLE execution_events__v5 (
        actor_id        TEXT    NOT NULL REFERENCES actors(id),
        thread_id       TEXT    NOT NULL,
        thread_backend  TEXT    NOT NULL CHECK (thread_backend IN ('codex', 'agy')),
        thread_node     TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(thread_node)) > 0),
        turn_id         TEXT,
        item_id         TEXT,
        event_key       TEXT    NOT NULL,
        seq             INTEGER NOT NULL,
        kind            TEXT    NOT NULL CHECK (kind IN ('agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status', ${version >= 7 ? "'plan_update', " : ''}'error')),
        label           TEXT    NOT NULL,
        text            TEXT    NOT NULL,
        is_final_answer INTEGER NOT NULL DEFAULT 0 CHECK (is_final_answer IN (0, 1)),
        created_at      INTEGER,
        PRIMARY KEY (actor_id, thread_id, event_key)
      ) STRICT;
      DROP TABLE execution_events;
      ALTER TABLE execution_events__v5 RENAME TO execution_events;
      CREATE INDEX idx_execution_events_actor_seq ON execution_events (actor_id, seq);
      CREATE INDEX idx_execution_events_thread_seq ON execution_events (thread_id, seq);
      ${version >= 7 ? "CREATE INDEX idx_execution_events_plan_latest ON execution_events (actor_id, thread_id, seq DESC) WHERE kind = 'plan_update';" : ''}
    `);
    if (version >= 6) {
      db.exec(PROJECT_DECISIONS_DDL);
    }
    db.exec('COMMIT; PRAGMA foreign_keys = ON;');

    db.exec('BEGIN IMMEDIATE');
    seed?.(db);
    db.exec(`PRAGMA user_version = ${version}; COMMIT`);
  } finally {
    db.close();
  }
}

test('read-write open chains v4 -> v5 -> v6 -> v7 -> v8 -> v9 upgrade in place and preserves actors, threads, migrations and events', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-upgrade-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createV4Database(dir, seedV4State);

  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  // Busy coordinator stays bound to thread-coord with tool_contract_version = 1 until turn finishes
  const coordinator = store.actors.task('coord');
  assert.equal(coordinator.threadId, 'thread-coord');
  assert.equal(coordinator.threadBackend, 'agy');
  assert.equal(coordinator.threadNode, 'local');
  assert.equal(store.actors.sessionGeneration('coord'), 2);
  assert.equal(store.actors.toolContractVersion('coord'), 1);

  const workerA = store.actors.task('worker-a');
  assert.deepEqual(workerA.workerExecution ? boundWorkerProfile(workerA.workerExecution) : null, { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' });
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
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'neo' },
  });
  assert.deepEqual(remote.workerExecution ? boundWorkerProfile(remote.workerExecution) : null, { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' });
  store.actors.saveTask({ ...remote, threadId: 'thread-neo', threadBackend: 'agy', threadNode: 'neo', status: 'idle', executionStatus: 'idle', updatedAt: 5 });
  assert.deepEqual(store.actors.resolveThreadRoute('thread-neo'), { backend: 'agy', node: 'neo' });
  const upgradedColumns = columnsByTable(store.db);
  store.close();

  const reopened = new ControlPlaneStore(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.actors.task('worker-neo').threadNode, 'neo');
  assert.equal(reopened.actors.task('coord').threadNode, 'local');

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-fresh-'));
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
    summary: 'Choose release schedule after v4->v9 migration.',
    options: [{ id: 'now', label: 'Release now', recommended: true }, { id: 'later', label: 'Wait for Monday' }],
  });
  assert.equal(decision.status, 'open');
  assert.equal(reopened.projects.getDecision('p1', decision.id).title, 'Confirm rollout window');

  const planEvent = createPlanUpdateEvent({
    threadId: 'thread-a',
    turnId: 'turn-after-v4',
    steps: [{ title: 'Verify v9 plan write', status: 'in_progress' }],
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
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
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

test('read-write open chains v5 -> v9 upgrade in place, preserves data, and matches fresh v9 schema', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v5-to-v9-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createVersionDatabase(dir, 5, db => {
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
  // Idle coordinator auto-rotated during v8->v9 migration
  assert.equal(store.actors.task('coord').threadId, null);
  assert.equal(store.actors.toolContractVersion('coord'), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(store.actors.archivedThread('thread-coord')?.archiveReason, 'coordinator_rotation');

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-compare-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(columnsByTable(store.db), columnsByTable(fresh.db));
  assert.deepEqual(indexesByName(store.db), indexesByName(fresh.db));
});

test('read-write open upgrades a real v6 database to v9 losslessly, preserves all rows, enables plan_update, and is idempotent', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-to-v9-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createVersionDatabase(dir, 6, db => {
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
      INSERT INTO execution_events (
        actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
        kind, label, text, is_final_answer, created_at
      ) VALUES
        ('coord', 'thread-coord', 'agy', 'local', 'turn-c1', NULL, '["thread-coord","turn-c1",null,"turn"]', 1, 'turn_start', '本轮开始', 'inProgress', 0, 100),
        ('worker-1', 'thread-w1', 'codex', 'local', 'turn-w1', 'cmd-1', '["thread-w1","turn-w1","cmd-1","tool"]', 1, 'tool_end', '命令 · completed', '$ npm test', 0, 120);
    `);
  });

  let beforeEvents: Array<Record<string, unknown>>;
  {
    const pre = new DatabaseSync(join(dir, 'tasks.sqlite'));
    try {
      assert.equal((pre.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 6);
      beforeEvents = pre.prepare('SELECT * FROM execution_events ORDER BY actor_id, seq').all().map(row => ({ ...row }));
    } finally {
      pre.close();
    }
  }

  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
  const afterEvents = store.db.prepare('SELECT * FROM execution_events ORDER BY actor_id, seq').all().map(row => ({ ...row }));
  assert.deepEqual(afterEvents, beforeEvents);

  const migratedBt = store.projects.getBusinessTask('p1', businessTaskIdSchema.parse('bt-1'));
  assert.equal(migratedBt.title, 'Feature task');
  assert.equal(migratedBt.source.kind, 'user_input');
  assert.equal(migratedBt.declaredStatus, 'open');
  assert.equal(migratedBt.summary, 'In progress');
  assert.equal(store.projects.getDecision('p1', 'dec-1').title, 'Choose strategy');

  const firstPlan = createPlanUpdateEvent({
    threadId: 'thread-w1',
    turnId: 'turn-w2',
    steps: [{ title: 'Verify v9', status: 'in_progress' }],
    createdAt: 1_000,
  });
  assert.ok(firstPlan);
  store.actors.recordExecutionEvent('worker-1', { backend: 'codex', node: 'local' }, firstPlan);
  assert.equal(parseStoredExecutionPlan(store.actors.latestPlanEvent('worker-1', 'thread-w1')!.text)?.totalCount, 1);

  store.close();
  const reopened = new ControlPlaneStore(dir);
  t.after(() => reopened.close());
  assert.equal((reopened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
});

test('read-write open upgrades v7 -> v9 and v8 -> v9 losslessly, repairs torn workers, classifies records, and rotates idle coordinators safely', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v8-to-v9-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await createVersionDatabase(dir, 8, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES
        ('p-idle', 'Idle Project', '/work/p-idle', 1, 1),
        ('p-busy', 'Busy Project', '/work/p-busy', 1, 1);

      INSERT INTO project_issues (
        project_id, issue_id, repository, repository_norm, number, url, title, body, state,
        assignees_json, labels_json, native_type, updated_at, is_pull_request,
        match_status, match_reason, content_hash, revision_seq, first_seen_at, last_seen_at
      ) VALUES (
        'p-idle', 'issue-42', 'org/repo', 'org/repo', 42, 'https://example.test/42',
        'Issue 42', 'Body', 'open', '[]', '["bug"]', 'Bug', '2026-11-12T00:00:00Z', 0,
        'tracked', 'project:p-idle', 'hash42', 1, 10, 10
      );

      -- Idle clean coordinator (should be rotated and bumped to tool_contract_version=2)
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        thread_id, thread_backend, thread_node, session_generation, created_at, updated_at
      ) VALUES (
        'coord-idle', 'p-idle', 'project:p-idle', 'coordinator', '/data/coord-idle', 'idle', 'completed', 'Coord idle',
        'thread-coord-idle', 'codex', 'local', 3, 1, 1
      );

      -- Busy coordinator (should keep running thread with tool_contract_version=1)
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
        thread_id, thread_backend, thread_node, turn_id, session_generation, created_at, updated_at
      ) VALUES (
        'coord-busy', 'p-busy', 'project:p-busy', 'coordinator', '/data/coord-busy', 'running', 'running', 'Coord busy',
        'thread-coord-busy', 'agy', 'local', 'turn-busy-1', 1, 1, 1
      );

      -- Four business tasks covering all v8 source kinds + active/delivered/terminated lifecycles
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
        lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
        version, created_at, updated_at
      ) VALUES
        (
          'bt-issue-open', 'p-idle', 'coord-idle', 'Fix issue 42', 'issue', 'issue:issue-42',
          '{"kind":"issue","issueId":"issue-42","repository":"org/repo","number":42,"url":"https://example.test/42","title":"Issue 42"}',
          'active', NULL, 'Registered by coordinator', 10, 'coord-idle', 1, 10, 10
        ),
        (
          'bt-closed-delivered', 'p-idle', 'coord-idle', 'Delivered task', 'manual', 'manual:chat:m1',
          '{"kind":"manual","messageId":"m1","chatId":"c1","senderId":"owner","text":"Ship feature","createdAt":20}',
          'historical', 'delivered', 'Delivered and verified', 30, 'coord-idle', 2, 20, 30
        ),
        (
          'bt-closed-terminated', 'p-idle', 'coord-idle', 'Terminated task', 'coordinator-goal', 'coordinator-goal:1',
          '{"kind":"coordinator-goal","coordinatorTaskId":"coord-idle","version":1,"key":"goal","text":"Preserved coordinator goal text","createdAt":25}',
          'historical', 'terminated', '', 35, 'coord-idle', 2, 25, 35
        ),
        (
          'bt-worker-report', 'p-idle', 'coord-idle', 'Follow-up from worker', 'received-goal', 'received:in-1',
          '{"kind":"received-goal","coordinatorTaskId":"coord-idle","inputId":"in-1","fromTaskId":"worker-torn-with-hist","text":"Found follow-up bug","createdAt":40}',
          'active', NULL, 'Investigating', 40, 'coord-idle', 1, 40, 40
        );

      INSERT INTO business_task_events (
        business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
      ) VALUES
        ('bt-closed-delivered', 1, 'created', NULL, 'active', NULL, 'Registered by coordinator', 'coord-idle', 20),
        ('bt-closed-delivered', 2, 'lifecycle', NULL, 'historical', 'delivered', 'Delivered and verified', 'coord-idle', 30);

      -- Torn worker #1 under closed bt-closed-delivered WITH an existing actor_completions row (outcome='delivered')
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        business_task_id, execution_backend, execution_model, execution_effort, execution_node,
        completion_state, created_at, updated_at
      ) VALUES (
        'worker-torn-with-hist', 'p-idle', 'w:torn1', 'worker', '/data/w1', 'idle', 'completed',
        'Do work 1', 21, 'req-w1', 'coord-idle',
        'bt-closed-delivered', 'codex', 'gpt-6.1-sol', 'high', 'local',
        'open', 21, 21
      );
      INSERT INTO actor_completions (
        operation_id, actor_id, project_id, caller_actor_id, request_id,
        outcome, summary, delivery_references_json, inbox_watermark_seq, retained_pending_input_ids_json, completed_at
      ) VALUES (
        'op-hist-1', 'worker-torn-with-hist', 'p-idle', 'coord-idle', 'req-comp-1',
        'delivered', 'Completed before reopen tear', '["pr#1"]', 0, '[]', 28
      );

      -- Torn worker #2 under closed bt-closed-terminated WITHOUT any actor_completions row
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        business_task_id, execution_backend, execution_model, execution_effort, execution_node,
        completion_state, created_at, updated_at
      ) VALUES (
        'worker-torn-no-hist', 'p-idle', 'w:torn2', 'worker', '/data/w2', 'idle', 'completed',
        'Do work 2', 26, 'req-w2', 'coord-idle',
        'bt-closed-terminated', 'codex', 'gpt-6.1-sol', 'high', 'local',
        'open', 26, 26
      );

      -- Project records covering rule, policy-substring, ledger archive, and ordinary note
      INSERT INTO project_records (
        project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id, record_key, text, created_at
      ) VALUES
        ('p-idle', 1, 'r1', 'coord-idle', 'project', NULL, 'rule:no-deploy', 'Never auto deploy', 100),
        ('p-idle', 2, 'r2', 'coord-idle', 'coordinator', NULL, 'release-policy', 'Require QA signoff', 101),
        ('p-idle', 3, 'r3', 'coord-idle', 'coordinator', NULL, 'batch-2026-11', 'Old batch ledger', 102),
        ('p-idle', 4, 'r4', 'coord-idle', 'coordinator', NULL, 'active-queue-v1', 'Old queue ledger', 103),
        ('p-idle', 5, 'r5', 'coord-idle', 'project', NULL, 'staging-hosts', '10.0.0.5', 104);

      -- Legacy action_receipts row preserved
      INSERT INTO action_receipts (
        project_id, caller_actor_id, request_id, tool_name, action_name, fingerprint, status, result_json, created_at, updated_at
      ) VALUES (
        'p-idle', 'coord-idle', 'legacy-req-1', 'project_action', 'dispatch', 'fp-1', 'committed', '{"taskId":"worker-torn-with-hist"}', 50, 50
      );
    `);
  });

  // Read-only open rejects unmigrated v8 database cleanly
  assert.throws(
    () => new ControlPlaneStore(dir, { readOnly: true }),
    error => error instanceof SchemaVersionMismatchError && error.foundVersion === 8 && error.expectedVersion === SCHEMA_VERSION,
  );
  assertOwnerLockReleased(dir);

  const store = new ControlPlaneStore(dir);
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  // 1. Business tasks & issue links
  const btIssue = store.projects.getBusinessTask('p-idle', businessTaskIdSchema.parse('bt-issue-open'));
  assert.equal(btIssue.declaredStatus, 'open');
  assert.equal(btIssue.closureOutcome, null);
  assert.equal(btIssue.summary, '', 'default "Registered by coordinator" clears to empty on open tasks');
  assert.deepEqual(btIssue.issueIds, ['issue-42']);

  const btDelivered = store.projects.getBusinessTask('p-idle', businessTaskIdSchema.parse('bt-closed-delivered'));
  assert.equal(btDelivered.source.kind, 'user_input');
  assert.equal(btDelivered.declaredStatus, 'closed');
  assert.equal(btDelivered.closureOutcome, 'delivered');
  assert.equal(btDelivered.summary, 'Delivered and verified');
  assert.deepEqual(btDelivered.history.map(e => [e.kind, e.declaredStatus, e.closureOutcome]), [
    ['created', 'open', null],
    ['closed', 'closed', 'delivered'],
  ]);

  const btTerminated = store.projects.getBusinessTask('p-idle', businessTaskIdSchema.parse('bt-closed-terminated'));
  assert.equal(btTerminated.source.kind, 'manual');
  assert.equal(btTerminated.goal, 'Preserved coordinator goal text');
  assert.equal(btTerminated.declaredStatus, 'closed');
  assert.equal(btTerminated.closureOutcome, 'abandoned');
  assert.equal(btTerminated.summary, '历史归档');

  const btWorkerReport = store.projects.getBusinessTask('p-idle', businessTaskIdSchema.parse('bt-worker-report'));
  assert.equal(btWorkerReport.source.kind, 'worker_report');

  // 2. Torn workers repaired
  const torn1 = store.actors.readCompletion('worker-torn-with-hist');
  assert.equal(torn1.lifecycle.kind, 'completed');
  if (torn1.lifecycle.kind === 'completed') assert.equal(torn1.lifecycle.outcome, 'delivered');

  const torn2 = store.actors.readCompletion('worker-torn-no-hist');
  assert.equal(torn2.lifecycle.kind, 'completed');
  if (torn2.lifecycle.kind === 'completed') {
    assert.equal(torn2.lifecycle.outcome, 'terminated');
    assert.equal(torn2.lifecycle.operationId, 'migration-v9:worker-torn-no-hist');
  }

  // 3. Coordinator rotation vs busy preservation
  const idleCoord = store.actors.task('coord-idle');
  assert.equal(idleCoord.threadId, null);
  assert.equal(store.actors.sessionGeneration('coord-idle'), 4);
  assert.equal(store.actors.toolContractVersion('coord-idle'), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(store.actors.archivedThread('thread-coord-idle')?.archiveReason, 'coordinator_rotation');

  const busyCoord = store.actors.task('coord-busy');
  assert.equal(busyCoord.threadId, 'thread-coord-busy');
  assert.equal(store.actors.sessionGeneration('coord-busy'), 1);
  assert.equal(store.actors.toolContractVersion('coord-busy'), 1);

  // 4. Project records classification
  const activeRules = store.projects.listCurrentNotes('p-idle', { kind: 'rule', status: 'active' });
  assert.deepEqual(activeRules.map(r => r.key).sort(), ['release-policy', 'rule:no-deploy']);
  const archivedNotes = store.projects.listCurrentNotes('p-idle', { kind: 'note', status: 'archived' });
  assert.deepEqual(archivedNotes.map(r => r.key).sort(), ['active-queue-v1', 'batch-2026-11']);
  const activeNotes = store.projects.listCurrentNotes('p-idle', { kind: 'note', status: 'active' });
  assert.deepEqual(activeNotes.map(r => r.key), ['staging-hosts']);

  // 5. Legacy action_receipts row preserved
  assert.deepEqual(store.projects.receipt('p-idle', 'coord-idle', 'legacy-req-1')?.value, { taskId: 'worker-torn-with-hist' });

  // Schema parity with fresh v9 DB
  const upgradedColumns = columnsByTable(store.db);
  const upgradedIndexes = indexesByName(store.db);
  store.close();

  const reopened = new ControlPlaneStore(dir);
  t.after(() => reopened.close());
  assert.equal((reopened.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-fresh-compare-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(upgradedColumns, columnsByTable(fresh.db));
  assert.deepEqual(upgradedIndexes, indexesByName(fresh.db));
});

test('a failed v8 -> v9 upgrade rolls back completely to v8, releases owner lock, and succeeds once fixed', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v8-upgrade-abort-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await createVersionDatabase(dir, 8, db => {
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
  assert.equal((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 8);
  assert.equal((raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='business_task_issues'").get()), undefined);
  raw.exec("DELETE FROM execution_events WHERE actor_id = 'missing-actor'");
  raw.close();

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, SCHEMA_VERSION);
});

for (const version of [4, 5, 6, 7, 8] as const) {
  test(`read-only stores refuse an unmigrated v${version} database without modifying it and read after read-write upgrade`, async t => {
    const dir = await mkdtemp(join(tmpdir(), `agent-loop-v${version}-readonly-`));
    t.after(() => rm(dir, { recursive: true, force: true }));
    if (version === 4) {
      await createV4Database(dir, seedV4State);
    } else {
      await createVersionDatabase(dir, version, db => {
        db.exec(`
          INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1);
          INSERT INTO actors (
            id, project_id, source_id, role, context_directory, lifecycle_status, execution_status, coordinator_prompt,
            session_generation, created_at, updated_at
          ) VALUES ('coord', 'p1', 'project:p1', 'coordinator', '/data/tasks/coord', 'idle', 'unbound', 'Coordinate p1', 0, 1, 1);
        `);
      });
    }

    assert.throws(
      () => new ControlPlaneStore(dir, { readOnly: true }),
      error => error instanceof SchemaVersionMismatchError
        && error.foundVersion === version
        && error.expectedVersion === SCHEMA_VERSION,
    );
    assertOwnerLockReleased(dir);
    const checkRaw = new DatabaseSync(join(dir, 'tasks.sqlite'), { readOnly: true });
    assert.equal((checkRaw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, version);
    checkRaw.close();

    new ControlPlaneStore(dir).close();
    const reader = new ControlPlaneStore(dir, { readOnly: true });
    t.after(() => reader.close());
    assert.equal(reader.actors.task('coord').id, 'coord');
    assert.deepEqual(reader.projects.listDecisions('p1'), []);
  });
}

test('fresh v12 constraints pair thread routes, enforce thread_node matching execution_node, and allow unbound workers without threads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v12-node-constraints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  store.db.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p1', 'P1', '/work/p1', 1, 1)").run();
  store.actors.createCoordinator({ id: 'coord', projectId: 'p1', sourceId: 'project:p1', prompt: 'Coordinate', contextDirectory: '/data/coord', skillPath: null });
  const worker = store.actors.createWorker({
    id: 'worker', projectId: 'p1', sourceId: 'project:p1:dispatch:coord:req', prompt: 'Work', dispatchedAt: 1, dispatchRequestId: 'req',
    dispatchedByActorId: 'coord', contextDirectory: '/data/worker', skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
  });
  assert.equal((store.db.prepare("SELECT execution_node FROM actors WHERE id = 'worker'").get() as { execution_node: string }).execution_node, 'local');

  assert.throws(() => store.db.prepare("UPDATE actors SET execution_node = 'neo' WHERE id = 'coord'").run(), /CHECK constraint failed/);
  // Unbound worker without thread_id is valid in v12, but attaching a thread while unbound or mismatched is forbidden
  store.db.prepare("UPDATE actors SET execution_node = NULL WHERE id = 'worker'").run();
  assert.throws(() => store.db.prepare("UPDATE actors SET thread_id = 't', thread_backend = 'agy', thread_node = 'local' WHERE id = 'worker'").run(), /CHECK constraint failed/);
  store.db.prepare("UPDATE actors SET execution_node = 'local' WHERE id = 'worker'").run();
  assert.throws(() => store.db.prepare("UPDATE actors SET thread_id = 't', thread_backend = 'agy' WHERE id = 'worker'").run(), /CHECK constraint failed/);
  assert.throws(() => store.db.prepare("UPDATE actors SET thread_node = 'neo' WHERE id = 'worker'").run(), /CHECK constraint failed/);
  assert.throws(() => store.db.prepare("UPDATE actors SET thread_id = 't', thread_backend = 'agy', thread_node = 'neo' WHERE id = 'worker'").run(), /CHECK constraint failed/);
  store.db.prepare("UPDATE actors SET execution_node = 'neo', thread_id = 't', thread_backend = 'agy', thread_node = 'neo' WHERE id = 'worker'").run();
  assert.equal(store.actors.task(worker.id).threadNode, 'neo');
  assert.throws(() => store.db.prepare("UPDATE actors SET execution_node = NULL WHERE id = 'worker'").run(), /CHECK constraint failed/);
});
