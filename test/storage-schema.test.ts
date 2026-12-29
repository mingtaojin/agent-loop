import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { CURRENT_TOOL_CONTRACT_VERSION, SchemaVersionMismatchError, projectConfigSchema, type PendingRequest } from '../src/domain.js';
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

const V5_BASE_EXECUTION_EVENTS_DDL = `CREATE TABLE execution_events__v6 (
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
) STRICT;`;

const V12_ACTORS_DDL = `CREATE TABLE actors__v12 (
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
  display_title                   TEXT    CHECK (display_title IS NULL OR length(trim(display_title)) > 0),
  delegation_prompt               TEXT,
  dispatched_at                   INTEGER,
  dispatch_request_id             TEXT,
  dispatched_by_actor_id          TEXT    REFERENCES actors(id),
  issue_id                        TEXT,
  business_task_id                TEXT    REFERENCES business_tasks(id),
  predecessor_actor_id            TEXT    REFERENCES actors(id),
  superseded_by_actor_id          TEXT    REFERENCES actors(id),
  authorization_json              TEXT,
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
  tool_contract_version           INTEGER NOT NULL DEFAULT 5 CHECK (tool_contract_version >= 1),
  completion_state                TEXT    NOT NULL DEFAULT 'active' CHECK (completion_state IN ('active', 'delivered', 'superseded', 'terminated')),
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
    superseded_by_actor_id IS NULL
    OR (role = 'worker' AND completion_state = 'superseded')
  ),
  CHECK (
    (
      role = 'coordinator'
      AND coordinator_prompt IS NOT NULL AND length(trim(coordinator_prompt)) > 0
      AND display_title IS NULL
      AND delegation_prompt IS NULL
      AND dispatched_at IS NULL
      AND dispatch_request_id IS NULL
      AND dispatched_by_actor_id IS NULL
      AND issue_id IS NULL
      AND business_task_id IS NULL
      AND predecessor_actor_id IS NULL
      AND superseded_by_actor_id IS NULL
      AND authorization_json IS NULL
      AND execution_backend IS NULL
      AND execution_model IS NULL
      AND (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'))
      AND execution_node IS NULL
      AND completion_state = 'active'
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

function downgradeActorsToV12(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  db.exec(V12_ACTORS_DDL);
  db.exec(`
    DROP TABLE actors;
    ALTER TABLE actors__v12 RENAME TO actors;
    CREATE UNIQUE INDEX idx_actors_one_coordinator_per_project ON actors (project_id) WHERE role = 'coordinator';
    CREATE UNIQUE INDEX idx_actors_worker_dispatch_unique ON actors (project_id, dispatched_by_actor_id, dispatch_request_id) WHERE role = 'worker';
    CREATE INDEX idx_actors_project_role ON actors (project_id, role, updated_at DESC);
    CREATE INDEX idx_actors_business_task ON actors (business_task_id) WHERE business_task_id IS NOT NULL;
    CREATE INDEX idx_actors_project_issue ON actors (project_id, issue_id) WHERE issue_id IS NOT NULL;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
}

async function createVersionedDatabase(dir: string, version: 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13): Promise<void> {
  if (version === 13) {
    new ControlPlaneStore(dir).close();
    return;
  }
  if (version === 12) {
    new ControlPlaneStore(dir).close();
    const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
    try {
      downgradeActorsToV12(db);
      db.exec('PRAGMA user_version = 12;');
    } finally {
      db.close();
    }
    return;
  }
  if (version === 11 || version === 10 || version === 9) {
    new ControlPlaneStore(dir).close();
    const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
    try {
      downgradeActorsToV12(db);
      db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
      db.exec('DROP TABLE IF EXISTS project_watch_comments; DROP TABLE IF EXISTS business_task_watches; DROP TABLE IF EXISTS project_watch_targets;');
      db.exec(`PRAGMA user_version = ${version}; COMMIT;`);
    } finally {
      db.exec('PRAGMA foreign_keys = ON;');
      db.close();
    }
    return;
  }
  await createV4Database(dir);
  if (version === 4) return;

  const db = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
    // Upgrade v4 -> v5 shape
    db.exec(version >= 8 ? V8_ACTORS_DDL : V7_ACTORS_DDL);
    db.exec(`DROP TABLE actors; ALTER TABLE ${version >= 8 ? 'actors__v8' : 'actors__v7'} RENAME TO actors;`);
    db.exec(`
      ALTER TABLE actor_thread_history ADD COLUMN node TEXT NOT NULL DEFAULT 'local';
      ALTER TABLE execution_migrations ADD COLUMN from_node TEXT;
      ALTER TABLE execution_migrations ADD COLUMN to_node TEXT NOT NULL DEFAULT 'local';
      ALTER TABLE execution_migrations ADD COLUMN previous_thread_node TEXT;
      ALTER TABLE execution_events ADD COLUMN thread_node TEXT NOT NULL DEFAULT 'local';
    `);
    if (version >= 6) {
      db.exec(PROJECT_DECISIONS_DDL);
    }
    if (version >= 7) {
      db.exec(`
        CREATE TABLE execution_events__v7 (
          actor_id        TEXT    NOT NULL REFERENCES actors(id),
          thread_id       TEXT    NOT NULL,
          thread_backend  TEXT    NOT NULL CHECK (thread_backend IN ('codex', 'agy')),
          thread_node     TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(thread_node)) > 0),
          turn_id         TEXT,
          item_id         TEXT,
          event_key       TEXT    NOT NULL,
          seq             INTEGER NOT NULL,
          kind            TEXT    NOT NULL CHECK (kind IN ('agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status', 'plan_update', 'error')),
          label           TEXT    NOT NULL,
          text            TEXT    NOT NULL,
          is_final_answer INTEGER NOT NULL DEFAULT 0 CHECK (is_final_answer IN (0, 1)),
          created_at      INTEGER,
          PRIMARY KEY (actor_id, thread_id, event_key)
        ) STRICT;
        DROP TABLE execution_events;
        ALTER TABLE execution_events__v7 RENAME TO execution_events;
      `);
    }
    db.exec(`PRAGMA user_version = ${version}; COMMIT;`);
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
    db.close();
  }
}

function downgradeExecutionEventsToV6(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  db.exec(V5_BASE_EXECUTION_EVENTS_DDL);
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

test('fresh v13 database creates exact 31 STRICT tables with user_version=13, v13 columns, CHECK constraints, and indexes', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v13-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  const versionRow = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, 13);
  assert.equal(SCHEMA_VERSION, 13);
  assert.equal(CURRENT_TOOL_CONTRACT_VERSION, 6);

  const tables = store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string; sql: string }>;
  assert.deepEqual(
    tables.map(row => row.name),
    [...REQUIRED_TABLES].sort(),
  );
  assert.equal(tables.length, 31);
  for (const row of tables) {
    assert.match(row.sql, /\)\s*STRICT\s*$/i, `table ${row.name} must be STRICT`);
  }
  assert.equal(tables.some(row => ['meta', 'tasks', 'diagnostics'].includes(row.name)), false);

  const columns = (table: string) => (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name);
  for (const col of ['execution_node', 'thread_node', 'display_title', 'superseded_by_actor_id', 'authorization_json', 'tool_contract_version', 'candidate_nodes_json', 'queue_priority', 'queued_at']) {
    assert.ok(columns('actors').includes(col), `actors missing ${col}`);
  }
  assert.ok(columns('actor_completions').includes('superseded_by_actor_id'));
  for (const col of ['goal', 'declared_status', 'waiting_category', 'waiting_summary', 'status_note', 'closure_outcome', 'summary', 'deliverables_json', 'status_updated_at', 'status_author_actor_id']) {
    assert.ok(columns('business_tasks').includes(col), `business_tasks missing ${col}`);
  }
  for (const col of ['project_id', 'business_task_id', 'issue_id', 'created_at']) {
    assert.ok(columns('business_task_issues').includes(col), `business_task_issues missing ${col}`);
  }
  for (const col of ['business_task_id', 'depends_on_task_id', 'created_at', 'satisfied_at']) {
    assert.ok(columns('business_task_dependencies').includes(col), `business_task_dependencies missing ${col}`);
  }
  for (const col of ['declared_status', 'closure_outcome', 'summary', 'request_id', 'payload_json']) {
    assert.ok(columns('business_task_events').includes(col), `business_task_events missing ${col}`);
  }
  for (const col of ['kind', 'status']) {
    assert.ok(columns('project_records').includes(col), `project_records missing ${col}`);
  }
  for (const col of ['id', 'project_id', 'coordinator_actor_id', 'business_task_id', 'request_id', 'title', 'summary', 'options_json', 'status', 'resolution_json', 'response_idempotency_key', 'created_at', 'updated_at']) {
    assert.ok(columns('project_decisions').includes(col), `project_decisions missing ${col}`);
  }
  for (const col of ['project_id', 'repository', 'repository_norm', 'number', 'github_node_id', 'kind', 'sync_status', 'remote_state', 'url', 'title', 'assignees_json', 'labels_json', 'updated_at', 'merged_at', 'content_hash', 'revision_seq', 'comments_hydrated', 'comments_since', 'last_synced_at', 'last_error', 'created_at', 'updated_local_at']) {
    assert.ok(columns('project_watch_targets').includes(col), `project_watch_targets missing ${col}`);
  }
  for (const col of ['project_id', 'business_task_id', 'repository', 'repository_norm', 'number', 'created_at']) {
    assert.ok(columns('business_task_watches').includes(col), `business_task_watches missing ${col}`);
  }
  for (const col of ['project_id', 'repository_norm', 'number', 'comment_id', 'url', 'author', 'body', 'created_at', 'updated_at', 'content_hash', 'revision_seq', 'observed_at']) {
    assert.ok(columns('project_watch_comments').includes(col), `project_watch_comments missing ${col}`);
  }

  const actorsTable = tables.find(row => row.name === 'actors');
  assert.ok(
    actorsTable && actorsTable.sql.includes('execution_node = thread_node') && actorsTable.sql.includes('queue_priority'),
    'actors CHECK must enforce v13 placement and queue_priority invariants',
  );

  const eventsTable = tables.find(row => row.name === 'execution_events');
  assert.ok(eventsTable && eventsTable.sql.includes("'plan_update'"), 'execution_events CHECK must allow plan_update');

  const receiptsTable = tables.find(row => row.name === 'action_receipts');
  assert.ok(receiptsTable && receiptsTable.sql.includes("'manage_business_task'") && receiptsTable.sql.includes("'manage_worker'"));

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
  assert.equal(store.actors.toolContractVersion('coord-1'), CURRENT_TOOL_CONTRACT_VERSION);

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

test('incompatible schema versions, stray meta table, missing tables, or corrupted CHECK constraints fail fast and release owner lock', async t => {
  const cases: Array<{ name: string; seed: 'none' | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13; setup: (db: DatabaseSync) => void; expectedFound: number; readOnly?: boolean }> = [
    {
      name: 'old user_version=3 database',
      seed: 'none',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.exec('PRAGMA user_version = 3');
      },
      expectedFound: 3,
    },
    { name: 'v13 database with stray meta table', seed: 13, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 13 },
    { name: 'v13 database missing business_task_issues table', seed: 13, setup: db => db.exec('DROP TABLE business_task_issues'), expectedFound: 13 },
    { name: 'v13 database missing business_task_dependencies table', seed: 13, setup: db => db.exec('DROP TABLE business_task_dependencies'), expectedFound: 13 },
    { name: 'v13 database missing project_watch_targets table', seed: 13, setup: db => { db.exec('PRAGMA foreign_keys = OFF; DROP TABLE project_watch_targets; PRAGMA foreign_keys = ON;'); }, expectedFound: 13 },
    { name: 'v13 database missing business_task_watches table', seed: 13, setup: db => db.exec('DROP TABLE business_task_watches'), expectedFound: 13 },
    { name: 'v13 database missing project_watch_comments table', seed: 13, setup: db => db.exec('DROP TABLE project_watch_comments'), expectedFound: 13 },
    { name: 'corrupted v13 database missing plan_update in execution_events CHECK', seed: 13, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 13 },
    { name: 'corrupted v13 database missing v13 actors columns and CHECK invariants', seed: 13, setup: db => downgradeActorsToV12(db), expectedFound: 13 },
    { name: 'v12 database with stray meta table', seed: 12, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 12 },
    { name: 'v12 database missing project_watch_targets table', seed: 12, setup: db => { db.exec('PRAGMA foreign_keys = OFF; DROP TABLE project_watch_targets; PRAGMA foreign_keys = ON;'); }, expectedFound: 12 },
    { name: 'v12 database missing business_task_watches table', seed: 12, setup: db => db.exec('DROP TABLE business_task_watches'), expectedFound: 12 },
    { name: 'v12 database missing project_watch_comments table', seed: 12, setup: db => db.exec('DROP TABLE project_watch_comments'), expectedFound: 12 },
    { name: 'corrupted v12 database missing plan_update in execution_events CHECK', seed: 12, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 12 },
    { name: 'read-only open of an unmigrated v12 database', seed: 12, setup: () => undefined, expectedFound: 12, readOnly: true },
    { name: 'v11 database with stray meta table', seed: 11, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 11 },
    { name: 'v11 database missing business_task_issues table', seed: 11, setup: db => db.exec('DROP TABLE business_task_issues'), expectedFound: 11 },
    { name: 'v11 database missing business_task_dependencies table', seed: 11, setup: db => db.exec('DROP TABLE business_task_dependencies'), expectedFound: 11 },
    { name: 'corrupted v11 database missing plan_update in execution_events CHECK', seed: 11, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 11 },
    { name: 'read-only open of an unmigrated v11 database', seed: 11, setup: () => undefined, expectedFound: 11, readOnly: true },
    { name: 'v10 database with stray meta table', seed: 10, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 10 },
    { name: 'v10 database missing business_task_issues table', seed: 10, setup: db => db.exec('DROP TABLE business_task_issues'), expectedFound: 10 },
    { name: 'v10 database missing business_task_dependencies table', seed: 10, setup: db => db.exec('DROP TABLE business_task_dependencies'), expectedFound: 10 },
    { name: 'corrupted v10 database missing plan_update in execution_events CHECK', seed: 10, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 10 },
    { name: 'read-only open of an unmigrated v10 database', seed: 10, setup: () => undefined, expectedFound: 10, readOnly: true },
    { name: 'v9 database with stray meta table', seed: 9, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 9 },
    { name: 'v9 database missing business_task_issues table', seed: 9, setup: db => db.exec('DROP TABLE business_task_issues'), expectedFound: 9 },
    { name: 'v9 database missing business_task_dependencies table', seed: 9, setup: db => db.exec('DROP TABLE business_task_dependencies'), expectedFound: 9 },
    { name: 'corrupted v9 database missing plan_update in execution_events CHECK', seed: 9, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 9 },
    { name: 'read-only open of an unmigrated v9 database', seed: 9, setup: () => undefined, expectedFound: 9, readOnly: true },
    { name: 'v8 database with stray meta table', seed: 8, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 8 },
    { name: 'v8 database missing required table', seed: 8, setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 8 },
    { name: 'corrupted v8 database missing plan_update in execution_events CHECK', seed: 8, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 8 },
    { name: 'read-only open of an unmigrated v8 database', seed: 8, setup: () => undefined, expectedFound: 8, readOnly: true },
    { name: 'v7 database with stray meta table', seed: 7, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 7 },
    { name: 'v7 database missing required table', seed: 7, setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 7 },
    { name: 'corrupted v7 database missing plan_update in execution_events CHECK', seed: 7, setup: db => downgradeExecutionEventsToV6(db), expectedFound: 7 },
    { name: 'read-only open of an unmigrated v7 database', seed: 7, setup: () => undefined, expectedFound: 7, readOnly: true },
    { name: 'v6 database with stray meta table', seed: 6, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 6 },
    { name: 'v6 database missing required table', seed: 6, setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 6 },
    { name: 'read-only open of an unmigrated v6 database', seed: 6, setup: () => undefined, expectedFound: 6, readOnly: true },
    { name: 'v5 database with stray meta table', seed: 5, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 5 },
    { name: 'v5 database missing required table', seed: 5, setup: db => db.exec('DROP TABLE execution_events'), expectedFound: 5 },
    { name: 'read-only open of an unmigrated v5 database', seed: 5, setup: () => undefined, expectedFound: 5, readOnly: true },
    { name: 'v4 database with stray meta table', seed: 4, setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 4 },
    { name: 'v4 database missing required table', seed: 4, setup: db => db.exec('DROP TABLE execution_events'), expectedFound: 4 },
    { name: 'read-only open of an unmigrated v4 database', seed: 4, setup: () => undefined, expectedFound: 4, readOnly: true },
  ];

  for (const scenario of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-loop-schema-mismatch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    if (scenario.seed !== 'none') {
      await createVersionedDatabase(dir, scenario.seed);
    }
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
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-ro-empty-'));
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

test('v9 relational constraints enforce actor roles, business task invariants, dependencies, outbox, and decisions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-constraints-'));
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
  assert.throws(
    () => store.db.prepare("UPDATE actors SET completion_state = 'delivered' WHERE id = ?").run(coordinator.id),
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
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
  });
  assert.equal(worker.source.kind === 'dispatch' ? worker.source.title : null, '实现任务 1');
  assert.throws(
    () => store.db.prepare("UPDATE actors SET display_title = '   ' WHERE id = ?").run(worker.id),
    /CHECK constraint failed/,
  );
  // superseded_by_actor_id requires completion_state = 'superseded'
  assert.throws(
    () => store.db.prepare("UPDATE actors SET superseded_by_actor_id = 'coord-1' WHERE id = ?").run(worker.id),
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

  // Business task FK and CHECK constraints
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
        declared_status, status_note, closure_outcome, summary, deliverables_json,
        status_updated_at, status_author_actor_id, version, created_at, updated_at
      ) VALUES (
        'bt-bad-fk', 'p1', 'missing-actor', 'Bad', '', 'manual', '{"kind":"manual","createdAt":1}',
        'open', '', NULL, '', '[]', 1, 'coord-1', 1, 1, 1
      )
    `).run(),
    /FOREIGN KEY constraint failed/,
  );
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
        declared_status, status_note, closure_outcome, summary, deliverables_json,
        status_updated_at, status_author_actor_id, version, created_at, updated_at
      ) VALUES (
        'bt-bad-closed', 'p1', 'coord-1', 'Closed without outcome', '', 'manual', '{"kind":"manual","createdAt":1}',
        'closed', '', NULL, 'Done', '[]', 1, 'coord-1', 1, 1, 1
      )
    `).run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
        declared_status, status_note, closure_outcome, summary, deliverables_json,
        status_updated_at, status_author_actor_id, version, created_at, updated_at
      ) VALUES (
        'bt-bad-waiting', 'p1', 'coord-1', 'Waiting without note', '', 'manual', '{"kind":"manual","createdAt":1}',
        'waiting', '   ', NULL, '', '[]', 1, 'coord-1', 1, 1, 1
      )
    `).run(),
    /CHECK constraint failed/,
  );

  // Self-dependency rejected by business_task_dependencies CHECK
  store.db.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
      declared_status, status_note, closure_outcome, summary, deliverables_json,
      status_updated_at, status_author_actor_id, version, created_at, updated_at
    ) VALUES (
      'bt-ok-1', 'p1', 'coord-1', 'Valid task', '', 'manual', '{"kind":"manual","createdAt":1}',
      'open', '', NULL, '', '[]', 1, 'coord-1', 1, 1, 1
    )
  `).run();
  assert.throws(
    () => store.db.prepare(`
      INSERT INTO business_task_dependencies (business_task_id, depends_on_task_id, created_at, satisfied_at)
      VALUES ('bt-ok-1', 'bt-ok-1', 1, NULL)
    `).run(),
    /CHECK constraint failed/,
  );

  // Outbox constraints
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
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-tx-'));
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
