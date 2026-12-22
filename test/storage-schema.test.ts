import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SchemaVersionMismatchError, projectConfigSchema, type PendingRequest } from '../src/domain.js';
import { ControlPlaneStore, REQUIRED_TABLES, SCHEMA_VERSION } from '../src/storage/index.js';
import { createV4Database } from './schema-v4.js';
import { testExecution } from './test-config.js';

function pendingRequest(overrides: Partial<PendingRequest> = {}): PendingRequest {
  return {
    id: 'req-1',
    threadId: 'thread-1',
    turnId: 'turn-1',
    connectionEpoch: 'epoch-1',
    kind: 'approval',
    prompt: 'Approve shell command?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'ls' },
    isBlocking: true,
    ...overrides,
  };
}

test('fresh v8 database creates exact 26 STRICT tables with user_version=8, display_title, coordinator execution_effort, plan_update CHECK, and partial plan index', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v8-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  const versionRow = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, 8);
  assert.equal(SCHEMA_VERSION, 8);

  const tables = (store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string; sql: string }>);
  assert.deepEqual(
    tables.map(row => row.name),
    [...REQUIRED_TABLES].sort(),
  );
  assert.equal(tables.length, 26);
  for (const row of tables) {
    assert.match(row.sql, /\)\s*STRICT\s*$/i, `table ${row.name} must be STRICT`);
  }
  assert.equal(tables.some(row => ['meta', 'tasks', 'diagnostics'].includes(row.name)), false);
  const columns = (table: string) => (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name);
  assert.ok(columns('actors').includes('execution_node') && columns('actors').includes('thread_node') && columns('actors').includes('display_title'));
  assert.ok(columns('actor_thread_history').includes('node'));
  for (const column of ['from_node', 'to_node', 'previous_thread_node']) assert.ok(columns('execution_migrations').includes(column));
  assert.ok(columns('execution_events').includes('thread_node'));
  for (const column of ['id', 'project_id', 'coordinator_actor_id', 'business_task_id', 'request_id', 'title', 'summary', 'options_json', 'status', 'resolution_json', 'response_idempotency_key', 'created_at', 'updated_at']) {
    assert.ok(columns('project_decisions').includes(column), `project_decisions missing ${column}`);
  }

  const eventsTable = tables.find(row => row.name === 'execution_events');
  assert.ok(eventsTable && eventsTable.sql.includes("'plan_update'"), 'execution_events CHECK must allow plan_update');

  const planIndex = store.db.prepare(
    "SELECT name, sql FROM sqlite_master WHERE type='index' AND name='idx_execution_events_plan_latest'",
  ).get() as { name?: string; sql?: string } | undefined;
  assert.ok(planIndex && typeof planIndex.sql === 'string', 'idx_execution_events_plan_latest must exist');
  assert.match(planIndex.sql, /WHERE\s+kind\s*=\s*'plan_update'/i);

  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p1', name: 'P1', directory: join(dir, 'repo'), repositories: [] }));
  store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate project p1.',
    contextDirectory: join(dir, 'ctx-coord'),
    skillPath: null,
  });
  store.db.prepare(`
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
      kind, label, text, is_final_answer, created_at
    ) VALUES ('coord-1', 'thread-1', 'agy', 'local', 'turn-1', 'plan', 'k-plan', 1, 'plan_update', '任务步骤 · 0/1', '{}', 0, 100)
  `).run();
  assert.throws(() => store.db.prepare(`
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
      kind, label, text, is_final_answer, created_at
    ) VALUES ('coord-1', 'thread-1', 'agy', 'local', 'turn-1', 'bad', 'k-bad', 2, 'unknown_kind', 'bad', '{}', 0, 101)
  `).run(), /CHECK constraint failed/);
});

const OLD_V6_EXECUTION_EVENTS_DDL = `CREATE TABLE execution_events__v6 (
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

function downgradeExecutionEventsToV6(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  db.exec(OLD_V6_EXECUTION_EVENTS_DDL);
  db.exec(`
    INSERT INTO execution_events__v6 SELECT * FROM execution_events;
    DROP TABLE execution_events;
    ALTER TABLE execution_events__v6 RENAME TO execution_events;
    CREATE INDEX idx_execution_events_actor_seq ON execution_events (actor_id, seq);
    CREATE INDEX idx_execution_events_thread_seq ON execution_events (thread_id, seq);
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

const OLD_V7_ACTORS_DDL = `CREATE TABLE actors__v7 (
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

function downgradeActorsToV7(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  db.exec(OLD_V7_ACTORS_DDL);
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
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

test('incompatible schema versions, stray meta table, missing tables, or corrupted v8 CHECK fail fast and release owner lock', async t => {
  const cases: Array<{ name: string; seed: 'none' | 'v4' | 'v5' | 'v6' | 'v7' | 'v8'; setup: (db: DatabaseSync) => void; expectedFound: number; readOnly?: boolean }> = [
    {
      name: 'old user_version=3 database',
      seed: 'none',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.exec('PRAGMA user_version = 3');
      },
      expectedFound: 3,
    },
    { name: 'v8 database with stray meta table', seed: 'v8', setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 8 },
    { name: 'v8 database missing required table', seed: 'v8', setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 8 },
    { name: 'corrupted v8 database missing plan_update in execution_events CHECK', seed: 'v8', setup: db => downgradeExecutionEventsToV6(db), expectedFound: 8 },
    { name: 'corrupted v8 database missing display_title column', seed: 'v8', setup: db => downgradeActorsToV7(db), expectedFound: 8 },
    { name: 'v7 database with stray meta table', seed: 'v7', setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 7 },
    { name: 'v7 database missing required table', seed: 'v7', setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 7 },
    { name: 'corrupted v7 database missing plan_update in execution_events CHECK', seed: 'v7', setup: db => downgradeExecutionEventsToV6(db), expectedFound: 7 },
    { name: 'read-only open of an unmigrated v7 database', seed: 'v7', setup: () => undefined, expectedFound: 7, readOnly: true },
    { name: 'v6 database with stray meta table', seed: 'v6', setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 6 },
    { name: 'v6 database missing required table', seed: 'v6', setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 6 },
    { name: 'read-only open of an unmigrated v6 database', seed: 'v6', setup: () => undefined, expectedFound: 6, readOnly: true },
    { name: 'v5 database with stray meta table', seed: 'v5', setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 5 },
    { name: 'v5 database missing required table', seed: 'v5', setup: db => db.exec('DROP TABLE execution_events'), expectedFound: 5 },
    { name: 'read-only open of an unmigrated v5 database', seed: 'v5', setup: () => undefined, expectedFound: 5, readOnly: true },
    { name: 'v4 database with stray meta table', seed: 'v4', setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 4 },
    { name: 'v4 database missing required table', seed: 'v4', setup: db => db.exec('DROP TABLE execution_events'), expectedFound: 4 },
    { name: 'read-only open of an unmigrated v4 database', seed: 'v4', setup: () => undefined, expectedFound: 4, readOnly: true },
  ];

  for (const scenario of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-loop-schema-mismatch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    if (scenario.seed === 'v8') new ControlPlaneStore(dir).close();
    if (scenario.seed === 'v7') {
      new ControlPlaneStore(dir).close();
      const downgrade = new DatabaseSync(join(dir, 'tasks.sqlite'));
      downgradeActorsToV7(downgrade);
      downgrade.exec('PRAGMA user_version = 7;');
      downgrade.close();
    }
    if (scenario.seed === 'v6') {
      new ControlPlaneStore(dir).close();
      const downgrade = new DatabaseSync(join(dir, 'tasks.sqlite'));
      downgradeActorsToV7(downgrade);
      downgradeExecutionEventsToV6(downgrade);
      downgrade.exec('PRAGMA user_version = 6;');
      downgrade.close();
    }
    if (scenario.seed === 'v5') {
      new ControlPlaneStore(dir).close();
      const downgrade = new DatabaseSync(join(dir, 'tasks.sqlite'));
      downgradeActorsToV7(downgrade);
      downgradeExecutionEventsToV6(downgrade);
      downgrade.exec('DROP TABLE project_decisions; PRAGMA user_version = 5;');
      downgrade.close();
    }
    if (scenario.seed === 'v4') await createV4Database(dir);
    const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
    scenario.setup(raw);
    raw.close();

    assert.throws(
      () => new ControlPlaneStore(dir, { readOnly: scenario.readOnly ?? false }),
      error => error instanceof SchemaVersionMismatchError
        && error.foundVersion === scenario.expectedFound
        && error.expectedVersion === SCHEMA_VERSION,
      scenario.name,
    );

    const ownerCheck = new DatabaseSync(join(dir, 'owner.sqlite'));
    ownerCheck.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;');
    ownerCheck.close();
    const version = new DatabaseSync(join(dir, 'tasks.sqlite'), { readOnly: true });
    assert.equal((version.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, scenario.expectedFound, `${scenario.name} must stay untouched`);
    version.close();
  }
});

test('read-only open tolerates missing database directory and returns empty results', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-ro-empty-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir, { readOnly: true });
  t.after(() => store.close());

  assert.equal(store.isAvailable(), false);
  assert.equal(store.dataVersion(), 0);
  assert.equal(store.heartbeat(), null);
  assert.deepEqual(store.diagnostics(), []);
  assert.deepEqual(store.actors.tasks(), []);
  assert.equal(store.projects.project('missing'), null);
});

test('v4 relational constraints enforce actor roles, pairing, outbox invariants, business task FKs, and interrupt card uniqueness', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-constraints-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  const projectDir = join(dir, 'repo');
  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p1', name: 'P1', directory: projectDir, repositories: [] }));

  const coordinator = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate project p1.',
    contextDirectory: join(dir, 'ctx-coord'),
    skillPath: null,
  });

  assert.throws(() => store.actors.createCoordinator({
    id: 'coord-2',
    projectId: 'p1',
    sourceId: 'project:p1:dup',
    prompt: 'Duplicate coordinator.',
    contextDirectory: join(dir, 'ctx-coord-2'),
    skillPath: null,
  }), /UNIQUE constraint failed/);

  assert.throws(
    () => store.db.prepare("UPDATE actors SET execution_backend = 'codex' WHERE id = ?").run(coordinator.id),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET display_title = 'Coordinator Title' WHERE id = ?").run(coordinator.id),
    /CHECK constraint failed/,
  );
  store.db.prepare("UPDATE actors SET execution_effort = 'medium' WHERE id = ?").run(coordinator.id);
  assert.equal(store.actors.coordinatorReasoningEffort(coordinator.id), 'medium');
  assert.throws(
    () => store.db.prepare("UPDATE actors SET execution_effort = 'invalid' WHERE id = ?").run(coordinator.id),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET delegation_prompt = 'nope' WHERE id = ?").run(coordinator.id),
    /CHECK constraint failed/,
  );

  const worker = store.actors.createWorker({
    id: 'worker-1',
    projectId: 'p1',
    sourceId: 'worker:p1:1',
    prompt: 'Implement task 1.',
    displayTitle: '实现任务 1',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'req-w1',
    dispatchedByActorId: coordinator.id,
    contextDirectory: join(dir, 'ctx-worker-1'),
    skillPath: null,
    execution: testExecution.worker,
  });
  assert.equal(worker.source.kind === 'dispatch' ? worker.source.title : null, '实现任务 1');
  assert.throws(
    () => store.db.prepare("UPDATE actors SET display_title = '   ' WHERE id = ?").run(worker.id),
    /CHECK constraint failed/,
  );

  assert.throws(
    () => store.db.prepare('UPDATE actors SET execution_backend = NULL WHERE id = ?').run(worker.id),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET thread_id = 'thread-orphan', thread_backend = NULL WHERE id = ?").run(worker.id),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET thread_id = NULL, thread_backend = 'codex' WHERE id = ?").run(worker.id),
    /CHECK constraint failed/,
  );

  assert.throws(
    () => store.db.prepare(`
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
        lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
        version, created_at, updated_at
      ) VALUES (
        'bt-bad', 'p1', 'missing-actor', 'Bad', 'manual', 'manual:bad', '{}',
        'active', NULL, 'Active', 1, 'coord-1', 1, 1, 1
      )
    `).run(),
    /FOREIGN KEY constraint failed/,
  );

  assert.throws(
    () => store.db.prepare(`
      INSERT INTO actor_outbox (
        id, actor_id, kind, text, status, created_at, updated_at
      ) VALUES ('ob-bad-card', ?, 'approval_card', 'Approve', 'pending', 1, 1)
    `).run(worker.id),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO actor_outbox (
        id, actor_id, kind, text, status, target_chat_id, target_group_generation, created_at, updated_at
      ) VALUES ('ob-bad-group', ?, 'explicit_group', 'Hi', 'pending', NULL, 0, 1, 1)
    `).run(worker.id),
    /CHECK constraint failed/,
  );
  store.db.prepare(`
    INSERT INTO actor_outbox (
      id, actor_id, kind, text, status, target_chat_id, worker_turn_key, created_at, updated_at
    ) VALUES ('ob-ended-1', ?, 'worker_ended', '本轮已结束', 'dropped', NULL, 'turn-key-1', 1, 1)
  `).run(worker.id);
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO actor_outbox (
        id, actor_id, kind, text, status, target_chat_id, worker_turn_key, created_at, updated_at
      ) VALUES ('ob-ended-2', ?, 'worker_ended', '本轮已结束', 'dropped', NULL, 'turn-key-1', 2, 2)
    `).run(worker.id),
    /UNIQUE constraint failed/,
  );

  const req = pendingRequest();
  const cardGen0 = store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request: req,
    chatId: 'chat-gen-0',
    groupGeneration: 0,
    ownerId: 'owner',
  });
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO interrupt_cards (
        id, actor_id, request_id, connection_epoch, group_generation, thread_id, turn_id, chat_id, owner_id,
        request_json, sequence, status, expires_at, fingerprint, updated_at
      ) VALUES ('dup-gen-0', ?, ?, ?, 0, ?, ?, 'chat-gen-0', 'owner', ?, 0, 'queued', 9999999999, 'fp', 1)
    `).run(worker.id, req.id, req.connectionEpoch, req.threadId, req.turnId, JSON.stringify(req)),
    /UNIQUE constraint failed/,
  );
  const cardGen1 = store.outbox.enqueueApprovalCard({
    actorId: worker.id,
    request: req,
    chatId: 'chat-gen-1',
    groupGeneration: 1,
    ownerId: 'owner',
  });
  assert.notEqual(cardGen0.cardId, cardGen1.cardId);
  assert.equal(store.outbox.interruptCard(cardGen0.cardId)?.groupGeneration, 0);
  assert.equal(store.outbox.interruptCard(cardGen1.cardId)?.groupGeneration, 1);

  assert.throws(
    () => store.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES ('dec-blank-title', 'p1', 'coord-1', NULL, 'req-blank-title', '   ', 'Summary', '[]', 'open', NULL, NULL, 1, 1)
    `).run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES ('dec-open-with-res', 'p1', 'coord-1', NULL, 'req-open-res', 'Title', 'Summary', '[]', 'open', '{}', NULL, 1, 1)
    `).run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES ('dec-closed-no-res', 'p1', 'coord-1', NULL, 'req-closed-no-res', 'Title', 'Summary', '[]', 'resolved', NULL, NULL, 1, 1)
    `).run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES ('dec-bad-fk', 'p1', 'missing-coord', NULL, 'req-bad-fk', 'Title', 'Summary', '[]', 'open', NULL, NULL, 1, 1)
    `).run(),
    /FOREIGN KEY constraint failed/,
  );
  store.db.prepare(`
    INSERT INTO project_decisions (
      id, project_id, coordinator_actor_id, business_task_id, request_id,
      title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
    ) VALUES ('dec-ok-1', 'p1', 'coord-1', NULL, 'req-unique', 'Title', 'Summary', '[{"id":"a","label":"A"}]', 'open', NULL, NULL, 1, 1)
  `).run();
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key, created_at, updated_at
      ) VALUES ('dec-ok-2', 'p1', 'coord-1', NULL, 'req-unique', 'Title 2', 'Summary', '[{"id":"a","label":"A"}]', 'open', NULL, NULL, 2, 2)
    `).run(),
    /UNIQUE constraint failed/,
  );
});

test('transaction rollback reverts SQLite rows and in-memory threadId-to-actorId index together', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-tx-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p1', name: 'P1', directory: join(dir, 'repo'), repositories: [] }));
  const coordinator = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate.',
    contextDirectory: join(dir, 'ctx'),
    skillPath: null,
  });

  assert.throws(() => {
    store.transaction(() => {
      const updated = store.actors.task(coordinator.id);
      updated.threadId = 'thread-rolled-back';
      updated.threadBackend = 'codex';
      store.actors.saveTask(updated);
      assert.equal(store.actors.taskIdForThread('thread-rolled-back'), coordinator.id);
      throw new Error('force rollback');
    });
  }, /force rollback/);

  assert.equal(store.actors.task(coordinator.id).threadId, null);
  assert.equal(store.actors.taskIdForThread('thread-rolled-back'), null);
});
