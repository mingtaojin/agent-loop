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

test('fresh v6 database creates exact 26 STRICT tables with user_version=6, node columns and project_decisions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-schema-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  const versionRow = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, 6);
  assert.equal(SCHEMA_VERSION, 6);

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
  assert.ok(columns('actors').includes('execution_node') && columns('actors').includes('thread_node'));
  assert.ok(columns('actor_thread_history').includes('node'));
  for (const column of ['from_node', 'to_node', 'previous_thread_node']) assert.ok(columns('execution_migrations').includes(column));
  assert.ok(columns('execution_events').includes('thread_node'));
  for (const column of ['id', 'project_id', 'coordinator_actor_id', 'business_task_id', 'request_id', 'title', 'summary', 'options_json', 'status', 'resolution_json', 'response_idempotency_key', 'created_at', 'updated_at']) {
    assert.ok(columns('project_decisions').includes(column), `project_decisions missing ${column}`);
  }
});

test('incompatible schema versions, stray meta table, or missing tables fail fast and release owner lock', async t => {
  const cases: Array<{ name: string; seed: 'none' | 'v4' | 'v5' | 'v6'; setup: (db: DatabaseSync) => void; expectedFound: number; readOnly?: boolean }> = [
    {
      name: 'old user_version=3 database',
      seed: 'none',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.exec('PRAGMA user_version = 3');
      },
      expectedFound: 3,
    },
    { name: 'v6 database with stray meta table', seed: 'v6', setup: db => db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)'), expectedFound: 6 },
    { name: 'v6 database missing required table', seed: 'v6', setup: db => db.exec('DROP TABLE project_decisions'), expectedFound: 6 },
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

    if (scenario.seed === 'v6') new ControlPlaneStore(dir).close();
    if (scenario.seed === 'v5') {
      new ControlPlaneStore(dir).close();
      const downgrade = new DatabaseSync(join(dir, 'tasks.sqlite'));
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
    () => store.db.prepare("UPDATE actors SET delegation_prompt = 'nope' WHERE id = ?").run(coordinator.id),
    /CHECK constraint failed/,
  );

  const worker = store.actors.createWorker({
    id: 'worker-1',
    projectId: 'p1',
    sourceId: 'worker:p1:1',
    prompt: 'Implement task 1.',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'req-w1',
    dispatchedByActorId: coordinator.id,
    contextDirectory: join(dir, 'ctx-worker-1'),
    skillPath: null,
    execution: testExecution.worker,
  });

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
