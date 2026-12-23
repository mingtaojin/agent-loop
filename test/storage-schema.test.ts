import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SchemaVersionMismatchError, projectConfigSchema, type PendingRequest } from '../src/domain.js';
import { ControlPlaneStore, REQUIRED_V4_TABLES, REQUIRED_V5_TABLES, REQUIRED_V6_TABLES, REQUIRED_V7_TABLES, REQUIRED_V8_TABLES, REQUIRED_V9_TABLES, REQUIRED_V10_TABLES, REQUIRED_V11_TABLES, REQUIRED_V12_TABLES, SCHEMA_VERSION, V4_SCHEMA_DDL, V5_SCHEMA_DDL, V6_SCHEMA_DDL, V7_SCHEMA_DDL, V8_SCHEMA_DDL, V9_SCHEMA_DDL, V10_SCHEMA_DDL, V11_SCHEMA_DDL } from '../src/storage/index.js';
import { createPlanUpdateEvent } from '../src/execution-events.js';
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

test('fresh v12 database creates exact 28 STRICT tables with user_version=12, node columns, record slot columns, display_title, access_mode, dispatch_context_json, and plan_update support', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v12-schema-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const versionRow = store.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, SCHEMA_VERSION);
  assert.equal(SCHEMA_VERSION, 12);
  assert.equal(store.db.dbSchemaVersion, 12);

  const tables = (store.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string; sql: string }>);
  assert.deepEqual(
    tables.map(row => row.name),
    [...REQUIRED_V12_TABLES].sort(),
  );
  assert.equal(tables.length, 28);
  for (const row of tables) {
    assert.match(row.sql, /\)\s*STRICT\s*$/i, `table ${row.name} must be STRICT`);
  }
  assert.equal(tables.some(row => ['meta', 'tasks', 'diagnostics'].includes(row.name)), false);

  const columns = (table: string) => (store.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(row => row.name);
  const decisionColumns = columns('decision_interrupts');
  assert.ok(decisionColumns.includes('escalation_reason'));
  assert.ok(decisionColumns.includes('brief_json'));
  const bizColumns = columns('business_tasks');
  assert.ok(bizColumns.includes('delivery_state'));
  assert.ok(bizColumns.includes('delivery_state_at'));
  const completionColumns = columns('actor_completions');
  assert.ok(completionColumns.includes('delivery_ready'));
  assert.ok(columns('actors').includes('execution_node') && columns('actors').includes('thread_node'));
  assert.ok(columns('actors').includes('display_title'));
  assert.ok(columns('actors').includes('access_mode') && columns('actors').includes('dispatch_context_json'));
  assert.ok(columns('actor_thread_history').includes('node'));
  for (const col of ['from_node', 'to_node', 'previous_thread_node']) {
    assert.ok(columns('execution_migrations').includes(col));
  }
  assert.ok(columns('execution_events').includes('thread_node'));
  assert.ok(columns('project_records').includes('pinned') && columns('project_records').includes('archived'));
  const planIdx = store.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_execution_events_plan_latest'").get();
  assert.ok(planIdx);
});

test('v4 database upgrades cleanly and idempotently to v7 while preserving rows and supporting read-only v4', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-to-v6-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V4_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 4;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p-upgrade', 'UpgradeProj', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('coord-up', 'p-upgrade', 'project:p-upgrade', 'coordinator', ?, NULL, 'pending', 'unbound', 'Coordinate upgrade.', 100, 100)
  `).run(join(dir, 'ctx'));
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    ) VALUES (
      'bt-v4', 'p-upgrade', 'coord-up', 'Legacy v4 task', 'coordinator-goal', '["coordinator-goal","coord-up","1"]',
      '{"kind":"coordinator-goal","coordinatorTaskId":"coord-up","version":1,"key":"g1","text":"Legacy v4 task","createdAt":100}',
      'active', NULL, 'Active', 100, 'coord-up', 1, 100, 100
    )
  `).run();
  raw.prepare(`
    INSERT INTO business_task_events (
      business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
    ) VALUES ('bt-v4', 1, 'created', NULL, NULL, NULL, NULL, 'coord-up', 100)
  `).run();
  raw.close();

  // Read-only open on v4 tolerates missing v5/v6 tables and missing trust columns cleanly.
  const roStore = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(roStore.isAvailable(), true);
  assert.equal(roStore.db.dbSchemaVersion, 4);
  assert.equal(roStore.projects.project('p-upgrade')?.name, 'UpgradeProj');
  const roTasks = roStore.projects.listBusinessTasks('p-upgrade');
  assert.equal(roTasks.length, 1);
  assert.equal(roTasks[0]?.trustLevel, 'supervised');
  assert.equal(roTasks[0]?.trustSource, 'project_default');
  assert.equal(roTasks[0]?.trustUpdatedAt, null);
  assert.equal(roStore.statusSurfaces.get('p-upgrade'), null);
  assert.deepEqual(roStore.statusSurfaces.list(), []);
  assert.deepEqual(roStore.decisions.listOpen('p-upgrade'), []);
  assert.equal(roStore.decisions.hasOpenDecision('bt-v4'), false);
  roStore.close();

  // Writable open upgrades v4 -> v12 seamlessly and preserves existing data.
  const upgraded = new ControlPlaneStore(dir);
  const versionRow = upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, 12);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  const tables = (upgraded.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>);
  assert.deepEqual(tables.map(r => r.name), [...REQUIRED_V12_TABLES].sort());
  assert.equal(upgraded.projects.project('p-upgrade')?.coordinatorTaskId, 'coord-up');
  assert.equal(upgraded.projects.listBusinessTasks('p-upgrade')[0]?.trustLevel, 'supervised');
  assert.equal(upgraded.projects.listBusinessTasks('p-upgrade')[0]?.deliveryState, 'none');
  upgraded.close();

  // Re-opening upgraded v12 store is idempotent.
  const reopened = new ControlPlaneStore(dir);
  assert.equal(reopened.projects.project('p-upgrade')?.name, 'UpgradeProj');
  assert.equal(reopened.db.dbSchemaVersion, 12);
  reopened.close();
});

test('v6 database upgrades cleanly to v7 while preserving legacy decisions and supporting read-only v6', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v6-to-v7-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V6_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 6;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p6', 'Proj6', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('coord-6', 'p6', 'project:p6', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p6.', 100, 100)
  `).run(join(dir, 'ctx'));
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    ) VALUES (
      'bt-v6', 'p6', 'coord-6', 'Legacy v6 task', 'coordinator-goal', '["coordinator-goal","coord-6","1"]',
      '{"kind":"coordinator-goal","coordinatorTaskId":"coord-6","version":1,"key":"g1","text":"Legacy v6 task","createdAt":100}',
      'active', NULL, 'Active', 100, 'coord-6', 1, 100, 100
    )
  `).run();
  raw.prepare(`
    INSERT INTO decision_interrupts (
      id, project_id, business_task_id, coordinator_id, kind, review_stage,
      title, summary, recommendation, options_json, artifacts_json,
      request_id, version, status, created_at, updated_at
    ) VALUES (
      'dec-v6-1', 'p6', 'bt-v6', 'coord-6', 'review', 'plan',
      'Legacy v6 plan', 'Old summary text', 'Proceed', '[]', '[]',
      'req-v6-1', 1, 'open', 200, 200
    )
  `).run();
  raw.close();

  // Read-only open on v6 tolerates missing v7 columns and returns escalationReason=null, brief=null.
  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.db.dbSchemaVersion, 6);
  const roDec = ro.decisions.getById('dec-v6-1');
  assert.ok(roDec);
  assert.equal(roDec.escalationReason, null);
  assert.equal(roDec.brief, null);
  assert.equal(ro.decisions.listOpen('p6').length, 1);
  ro.close();

  // Writable open upgrades v6 -> v12 and supports reading old rows + writing structured brief rows.
  const upgraded = new ControlPlaneStore(dir);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  const versionRow = upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(versionRow.user_version, 12);
  const migratedOld = upgraded.decisions.getById('dec-v6-1');
  assert.ok(migratedOld);
  assert.equal(migratedOld.escalationReason, null);
  assert.equal(migratedOld.brief, null);

  const structured = upgraded.decisions.createDecision({
    projectId: 'p6',
    businessTaskId: 'bt-v6' as never,
    coordinatorId: 'coord-6',
    kind: 'review',
    reviewStage: 'merge',
    title: 'Structured v7 merge',
    brief: { headline: 'All checks passed cleanly.' },
    recommendation: 'Merge now.',
    escalationReason: 'API contract review',
    requestId: 'req-v7-2',
    replaceExisting: true,
    now: 300,
  });
  assert.equal(structured.decision.summary, 'All checks passed cleanly.');
  assert.equal(structured.decision.escalationReason, 'API contract review');
  assert.equal(structured.decision.brief?.headline, 'All checks passed cleanly.');
  upgraded.close();
});

test('v7 database upgrades via chained v7 -> v8 -> v9 migration preserving rows, defaulting delivery fields, and backfilling node columns to local', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v7-to-v9-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V7_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 7;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p7', 'Proj7', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, thread_id, thread_backend, created_at, updated_at
    ) VALUES ('coord-7', 'p7', 'project:p7', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p7.', 'thr-coord-7', 'agy', 100, 100)
  `).run(join(dir, 'ctx'));
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    ) VALUES (
      'bt-v7', 'p7', 'coord-7', 'Legacy v7 task', 'coordinator-goal', '["coordinator-goal","coord-7","1"]',
      '{"kind":"coordinator-goal","coordinatorTaskId":"coord-7","version":1,"key":"g1","text":"Legacy v7 task","createdAt":100}',
      'active', NULL, 'Active', 100, 'coord-7', 1, 100, 100
    )
  `).run();
  raw.prepare(`
    INSERT INTO business_task_events (
      business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
    ) VALUES ('bt-v7', 1, 'created', NULL, NULL, NULL, NULL, 'coord-7', 100)
  `).run();
  raw.prepare(`
    INSERT INTO decision_interrupts (
      id, project_id, business_task_id, coordinator_id, kind, review_stage,
      title, summary, recommendation, options_json, artifacts_json,
      escalation_reason, brief_json,
      request_id, version, status, created_at, updated_at
    ) VALUES (
      'dec-v7-1', 'p7', 'bt-v7', 'coord-7', 'review', 'plan',
      'V7 plan', 'Plan summary', 'Proceed', '[]', '[]',
      'Check scope', '{"headline":"Plan summary"}',
      'req-dec-v7', 1, 'open', 150, 150
    )
  `).run();
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      business_task_id, execution_backend, execution_model, execution_effort, thread_id, thread_backend, completion_state, created_at, updated_at
    ) VALUES (
      'w-v7', 'p7', 'dispatch:w7', 'worker', ?, NULL,
      'idle', 'completed', 'Investigate', 100, 'req-w7', 'coord-7',
      'bt-v7', 'agy', 'gemini-4-neon', 'high', 'thr-w7', 'agy', 'delivered', 100, 200
    )
  `).run(join(dir, 'ctx-w7'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, reason, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      business_task_id, execution_backend, execution_model, execution_effort, session_generation, created_at, updated_at
    ) VALUES (
      'w-v7-paused', 'p7', 'dispatch:w7-paused', 'worker', ?, NULL,
      'paused', 'unbound', 'Migrated', 'Paused task', 110, 'req-w7-paused', 'coord-7',
      'bt-v7', 'agy', 'claude-opus-5-5', 'high', 1, 110, 210
    )
  `).run(join(dir, 'ctx-w7-paused'));
  raw.prepare(`
    INSERT INTO actor_completions (
      operation_id, actor_id, project_id, caller_actor_id, request_id,
      outcome, summary, delivery_references_json, inbox_watermark_seq, retained_pending_input_ids_json, completed_at
    ) VALUES ('op-v7', 'w-v7', 'p7', 'coord-7', 'req-c7', 'delivered', 'Investigation only', '[]', 0, '[]', 200)
  `).run();
  raw.prepare(`
    INSERT INTO actor_thread_history (thread_id, actor_id, backend, session_generation, archive_reason, archived_at)
    VALUES ('thr-old-v7', 'w-v7-paused', 'codex', 0, 'execution_migration', 190)
  `).run();
  raw.prepare(`
    INSERT INTO execution_migrations (
      id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
      from_backend, from_model, from_effort, to_backend, to_model, to_effort,
      previous_thread_id, previous_thread_backend, new_generation, migrated_at
    ) VALUES (
      'migration:w-v7-paused:mig-7', 'w-v7-paused', 'mig-7', 'fp-7', 'operator:cli', NULL, 0,
      'codex', 'gpt-6.1-sol', 'high', 'agy', 'claude-opus-5-5', 'high',
      'thr-old-v7', 'codex', 1, 190
    )
  `).run();
  raw.prepare(`
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, turn_id, item_id, event_key, seq, kind, label, text, is_final_answer, created_at
    ) VALUES ('w-v7', 'thr-w7', 'agy', 'turn-1', 'item-1', 'ev-v7', 1, 'agent_message', 'Agent', 'V7 finished', 1, 200)
  `).run();
  raw.close();

  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.db.dbSchemaVersion, 7);
  assert.equal(ro.projects.listBusinessTasks('p7')[0]?.deliveryState, 'none');
  const roComp = ro.actors.readCompletion('w-v7');
  assert.equal(roComp.lifecycle.kind, 'completed');
  if (roComp.lifecycle.kind === 'completed') assert.equal(roComp.lifecycle.deliveryReady, false);
  assert.equal(ro.actors.task('coord-7').threadNode, 'local');
  assert.equal(ro.actors.task('w-v7').threadNode, 'local');
  assert.equal(ro.actors.task('w-v7-paused').threadNode, null);
  assert.deepEqual(ro.actors.resolveThreadRoute('thr-w7'), { backend: 'agy', node: 'local' });
  assert.deepEqual(ro.actors.resolveThreadRoute('thr-old-v7'), { backend: 'codex', node: 'local' });
  ro.close();

  const upgraded = new ControlPlaneStore(dir);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 12);
  assert.equal(upgraded.projects.listBusinessTasks('p7')[0]?.deliveryState, 'none');
  assert.equal(upgraded.decisions.getById('dec-v7-1')?.escalationReason, 'Check scope');
  const upComp = upgraded.actors.readCompletion('w-v7');
  assert.equal(upComp.lifecycle.kind, 'completed');
  if (upComp.lifecycle.kind === 'completed') assert.equal(upComp.lifecycle.deliveryReady, false);
  assert.deepEqual(
    (upgraded.db.prepare('SELECT id, execution_node, thread_node FROM actors ORDER BY id').all() as Array<Record<string, unknown>>).map(r => ({ ...r })),
    [
      { id: 'coord-7', execution_node: null, thread_node: 'local' },
      { id: 'w-v7', execution_node: 'local', thread_node: 'local' },
      { id: 'w-v7-paused', execution_node: 'local', thread_node: null },
    ],
  );
  assert.deepEqual(
    { ...(upgraded.db.prepare('SELECT node FROM actor_thread_history WHERE thread_id = ?').get('thr-old-v7') as Record<string, unknown>) },
    { node: 'local' },
  );
  assert.deepEqual(
    { ...(upgraded.db.prepare('SELECT from_node, to_node, previous_thread_node FROM execution_migrations WHERE actor_id = ?').get('w-v7-paused') as Record<string, unknown>) },
    { from_node: 'local', to_node: 'local', previous_thread_node: 'local' },
  );
  assert.deepEqual(
    { ...(upgraded.db.prepare('SELECT thread_node FROM execution_events WHERE actor_id = ?').get('w-v7') as Record<string, unknown>) },
    { thread_node: 'local' },
  );
  assert.deepEqual(upgraded.actors.readExecutionEvents('w-v7').map(e => e.text), ['V7 finished']);
  assert.equal(upgraded.actors.findMigration('w-v7-paused', 'mig-7')?.previousThreadNode, 'local');
  upgraded.close();
});

test('v8 database upgrades cleanly to v9 preserving v6/v7/v8 rows, backfilling node columns to local, supporting read-only v8, and enforcing v9 constraints', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v8-to-v9-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V8_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 8;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p8', 'Proj8', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO project_status_surfaces (
      project_id, chat_id, group_generation, card_id, message_id, card_created_at, card_expires_at,
      sequence, last_digest, last_urgency_tier, last_synced_at, state, updated_at
    ) VALUES ('p8', 'chat-p8', 0, 'card-surf-1', 'msg-surf-1', 100, 999999, 1, 'fp-s1', 'active', 120, 'active', 120)
  `).run();
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, thread_id, thread_backend, created_at, updated_at
    ) VALUES ('coord-8', 'p8', 'project:p8', 'coordinator', ?, NULL, 'running', 'running', 'Coordinate p8.', 'thr-coord-8', 'agy', 100, 100)
  `).run(join(dir, 'ctx-coord'));
  raw.prepare(`
    INSERT INTO business_tasks (
      id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at, trust_level, trust_source, trust_updated_at, delivery_state, delivery_state_at
    ) VALUES (
      'bt-v8', 'p8', 'coord-8', 'V8 queued task', 'coordinator-goal', '["coordinator-goal","coord-8","1"]',
      '{"kind":"coordinator-goal","coordinatorTaskId":"coord-8","version":1,"key":"g1","text":"V8 queued task","createdAt":100}',
      'active', NULL, 'Active', 100, 'coord-8', 1, 100, 100, 'auto', 'manual_override', 105, 'queued', 180
    )
  `).run();
  raw.prepare(`
    INSERT INTO decision_interrupts (
      id, project_id, business_task_id, coordinator_id, kind, review_stage,
      title, summary, recommendation, options_json, artifacts_json,
      escalation_reason, brief_json,
      request_id, version, status, created_at, updated_at
    ) VALUES (
      'dec-v8-1', 'p8', 'bt-v8', 'coord-8', 'review', 'merge',
      'V8 merge', 'Ready to merge', 'Approve', '[]', '[]',
      'Final gate', '{"headline":"Ready to merge"}',
      'req-dec-v8', 1, 'open', 160, 160
    )
  `).run();
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      business_task_id, execution_backend, execution_model, execution_effort, thread_id, thread_backend, completion_state, created_at, updated_at
    ) VALUES (
      'w-v8', 'p8', 'dispatch:w8', 'worker', ?, NULL,
      'idle', 'completed', 'Ship feature', 100, 'req-w8', 'coord-8',
      'bt-v8', 'agy', 'gemini-4-neon', 'high', 'thr-w8', 'agy', 'delivered', 100, 200
    )
  `).run(join(dir, 'ctx-w8'));
  raw.prepare(`
    INSERT INTO actor_completions (
      operation_id, actor_id, project_id, caller_actor_id, request_id,
      outcome, delivery_ready, summary, delivery_references_json, inbox_watermark_seq, retained_pending_input_ids_json, completed_at
    ) VALUES ('op-v8', 'w-v8', 'p8', 'coord-8', 'req-c8', 'delivered', 1, 'Ready for merge', '[]', 0, '[]', 200)
  `).run();
  raw.prepare(`
    INSERT INTO actor_thread_history (thread_id, actor_id, backend, session_generation, archive_reason, archived_at)
    VALUES ('thr-old-v8', 'w-v8', 'codex', 0, 'execution_migration', 150)
  `).run();
  raw.prepare(`
    INSERT INTO execution_migrations (
      id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
      from_backend, from_model, from_effort, to_backend, to_model, to_effort,
      previous_thread_id, previous_thread_backend, new_generation, migrated_at
    ) VALUES (
      'migration:w-v8:mig-8', 'w-v8', 'mig-8', 'fp-8', 'operator:cli', 'Upgrade backend', 0,
      'codex', 'gpt-6.1-sol', 'high', 'agy', 'gemini-4-neon', 'high',
      'thr-old-v8', 'codex', 1, 150
    )
  `).run();
  raw.prepare(`
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, turn_id, item_id, event_key, seq, kind, label, text, is_final_answer, created_at
    ) VALUES ('w-v8', 'thr-w8', 'agy', 't1', 'i1', 'ev-v8', 1, 'agent_message', 'Agent', 'V8 delivered', 1, 200)
  `).run();
  raw.close();

  // Read-only open on v8 works without mutating user_version and falls back node fields to local.
  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.db.dbSchemaVersion, 8);
  assert.equal(ro.statusSurfaces.get('p8')?.messageId, 'msg-surf-1');
  assert.equal(ro.decisions.getById('dec-v8-1')?.brief?.headline, 'Ready to merge');
  const roBiz = ro.projects.listBusinessTasks('p8')[0];
  assert.equal(roBiz?.trustLevel, 'auto');
  assert.equal(roBiz?.deliveryState, 'queued');
  const roComp = ro.actors.readCompletion('w-v8');
  assert.equal(roComp.lifecycle.kind, 'completed');
  if (roComp.lifecycle.kind === 'completed') assert.equal(roComp.lifecycle.deliveryReady, true);
  assert.equal(ro.actors.task('w-v8').threadNode, 'local');
  assert.deepEqual(ro.actors.resolveThreadRoute('thr-w8'), { backend: 'agy', node: 'local' });
  ro.close();

  // Writable open upgrades v8 -> v12, preserves all rows, and enforces v9/v10/v11/v12 CHECK constraints.
  const upgraded = new ControlPlaneStore(dir);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 12);
  assert.equal(upgraded.statusSurfaces.get('p8')?.messageId, 'msg-surf-1');
  assert.equal(upgraded.decisions.getById('dec-v8-1')?.brief?.headline, 'Ready to merge');
  assert.equal(upgraded.projects.listBusinessTasks('p8')[0]?.deliveryState, 'queued');
  const upComp = upgraded.actors.readCompletion('w-v8');
  assert.equal(upComp.lifecycle.kind, 'completed');
  if (upComp.lifecycle.kind === 'completed') assert.equal(upComp.lifecycle.deliveryReady, true);
  assert.deepEqual(
    (upgraded.db.prepare('SELECT id, execution_node, thread_node FROM actors ORDER BY id').all() as Array<Record<string, unknown>>).map(r => ({ ...r })),
    [
      { id: 'coord-8', execution_node: null, thread_node: 'local' },
      { id: 'w-v8', execution_node: 'local', thread_node: 'local' },
    ],
  );
  assert.deepEqual(upgraded.actors.resolveThreadRoute('thr-old-v8'), { backend: 'codex', node: 'local' });
  assert.equal(upgraded.actors.findMigration('w-v8', 'mig-8')?.previousThreadNode, 'local');

  // Verify v9 CHECK constraints on upgraded database.
  assert.throws(() => upgraded.db.prepare("UPDATE actors SET execution_node = 'mac-ydk' WHERE id = 'coord-8'").run(), /CHECK constraint failed/);
  assert.throws(() => upgraded.db.prepare("UPDATE actors SET execution_node = NULL WHERE id = 'w-v8'").run(), /CHECK constraint failed/);
  assert.throws(() => upgraded.db.prepare("UPDATE actors SET thread_node = NULL WHERE id = 'w-v8'").run(), /CHECK constraint failed/);
  assert.throws(() => upgraded.db.prepare("UPDATE actors SET thread_node = '   ' WHERE id = 'w-v8'").run(), /CHECK constraint failed/);

  // Remote node worker can be persisted and resolved after upgrade.
  const remoteWorker = upgraded.actors.createWorker({
    id: 'w-mac', projectId: 'p8', sourceId: 'dispatch:w-mac', prompt: 'Run on mac-ydk',
    dispatchedAt: 210, dispatchRequestId: 'req-w-mac', dispatchedByActorId: 'coord-8',
    contextDirectory: join(dir, 'ctx-w-mac'), skillPath: null,
    execution: { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' },
  });
  upgraded.actors.saveTask({ ...remoteWorker, threadId: 'thr-mac', threadBackend: 'agy', threadNode: 'mac-ydk', status: 'idle', executionStatus: 'idle', updatedAt: 220 });
  assert.deepEqual(upgraded.actors.resolveThreadRoute('thr-mac'), { backend: 'agy', node: 'mac-ydk' });
  upgraded.close();

  const reopened = new ControlPlaneStore(dir);
  assert.equal(reopened.db.dbSchemaVersion, 12);
  assert.equal(reopened.actors.task('w-mac').threadNode, 'mac-ydk');
  assert.deepEqual(reopened.actors.task('w-mac').workerExecution?.profile, { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' });
  reopened.close();
});

test('v9 database upgrades cleanly to v10 preserving legacy records, supporting read-only v9, and persisting pinned/archived slots', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v9-to-v10-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V9_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 9;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p9', 'Proj9', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('coord-9', 'p9', 'project:p9', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p9.', 100, 100)
  `).run(join(dir, 'ctx-coord'));
  raw.prepare(`
    INSERT INTO project_records (
      project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id, record_key, text, created_at
    ) VALUES ('p9', 1, 'req-r1', 'coord-9', 'project', NULL, 'legacy-rule', 'Legacy unpinned rule.', 150)
  `).run();
  raw.close();

  // Read-only open on v9 works without mutating user_version.
  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.db.dbSchemaVersion, 9);
  const roProject = ro.projects.project('p9');
  assert.equal(roProject?.records.length, 1);
  assert.equal(roProject?.records[0]?.key, 'legacy-rule');
  assert.equal(roProject?.records[0]?.pinned, undefined);
  assert.equal(roProject?.records[0]?.archived, undefined);
  ro.close();

  // Writable open upgrades v9 -> v12 and preserves existing records while enabling pinned/archived writes.
  const upgraded = new ControlPlaneStore(dir);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 12);
  upgraded.projects.record('p9', {
    requestId: 'req-r2',
    authorTaskId: 'coord-9',
    key: 'iron-rule',
    text: 'Always use PR to main.',
    expectedVersion: 1,
    scope: { kind: 'project' },
    pinned: true,
  });
  upgraded.projects.record('p9', {
    requestId: 'req-r3',
    authorTaskId: 'coord-9',
    key: 'legacy-rule',
    text: 'Superseded by iron-rule.',
    expectedVersion: 2,
    scope: { kind: 'project' },
    archived: true,
  });
  const after = upgraded.projects.project('p9')!;
  assert.equal(after.records.length, 3);
  assert.equal(after.records[1]?.pinned, true);
  assert.equal(after.records[2]?.archived, true);
  upgraded.close();
});

test('v10 database upgrades cleanly to v11 preserving remote node columns, supporting read-only v10, and enabling display_title, coordinator effort override, and plan_update', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v10-to-v11-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V10_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 10;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p10', 'Proj10', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, thread_id, thread_backend, thread_node, created_at, updated_at
    ) VALUES ('coord-10', 'p10', 'project:p10', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p10.', 'thr-coord-10', 'agy', 'local', 100, 100)
  `).run(join(dir, 'ctx-coord'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      execution_backend, execution_model, execution_effort, execution_node, thread_id, thread_backend, thread_node, created_at, updated_at
    ) VALUES (
      'w-10-remote', 'p10', 'dispatch:w10', 'worker', ?, NULL,
      'running', 'running', 'Verify remote node build', 100, 'req-w10', 'coord-10',
      'agy', 'gemini-4-neon', 'high', 'mac-ydk', 'thr-w10', 'agy', 'mac-ydk', 100, 200
    )
  `).run(join(dir, 'ctx-w10'));
  raw.prepare(`
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq, kind, label, text, is_final_answer, created_at
    ) VALUES ('w-10-remote', 'thr-w10', 'agy', 'mac-ydk', 'turn-1', 'item-1', 'ev-v10', 1, 'agent_message', 'Agent', 'Remote v10 message', 1, 200)
  `).run();
  raw.close();

  // Read-only open on v10 works without mutating user_version.
  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.db.dbSchemaVersion, 10);
  const roWorker = ro.actors.task('w-10-remote');
  assert.equal(roWorker.threadNode, 'mac-ydk');
  assert.equal(roWorker.workerExecution?.profile.node, 'mac-ydk');
  assert.equal(ro.actors.coordinatorReasoningEffort('coord-10'), null);
  assert.equal(ro.actors.latestPlanEvent('w-10-remote', 'thr-w10'), null);
  ro.close();

  // Writable open upgrades v10 -> v12 atomically, preserving remote node columns and unlocking v11/v12 capabilities.
  const upgraded = new ControlPlaneStore(dir);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 12);
  const migratedWorker = upgraded.actors.task('w-10-remote');
  assert.equal(migratedWorker.threadNode, 'mac-ydk');
  assert.equal(migratedWorker.workerExecution?.profile.node, 'mac-ydk');
  assert.deepEqual(upgraded.actors.readExecutionEvents('w-10-remote').map(e => e.text), ['Remote v10 message']);

  // Coordinator execution_effort override is now permitted while keeping execution_backend/model/node NULL.
  upgraded.actors.updateReasoningEffort('coord-10', 'low', 300);
  assert.equal(upgraded.actors.coordinatorReasoningEffort('coord-10'), 'low');
  assert.throws(
    () => upgraded.db.prepare("UPDATE actors SET execution_backend = 'agy' WHERE id = 'coord-10'").run(),
    /CHECK constraint failed/,
  );

  // Worker display_title and plan_update execution_events work.
  const titled = upgraded.actors.createWorker({
    id: 'w-11-titled',
    projectId: 'p10',
    sourceId: 'dispatch:w11',
    prompt: 'Detailed instructions for fixing regression',
    displayTitle: '修复回归测试',
    dispatchedAt: 310,
    dispatchRequestId: 'req-w11',
    dispatchedByActorId: 'coord-10',
    contextDirectory: join(dir, 'ctx-w11'),
    skillPath: null,
    execution: { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' },
  });
  assert.equal(titled.source.kind, 'dispatch');
  if (titled.source.kind === 'dispatch') {
    assert.equal(titled.source.title, '修复回归测试');
  }
  const planEv = createPlanUpdateEvent({
    threadId: 'thr-w10',
    turnId: 'turn-1',
    steps: [
      { title: 'Step 1', status: 'completed' },
      { title: 'Step 2', status: 'in_progress' },
    ],
    createdAt: 250,
  });
  assert.ok(planEv);
  upgraded.actors.recordExecutionEvent('w-10-remote', { backend: 'agy', node: 'mac-ydk' }, planEv);
  assert.ok(upgraded.actors.latestPlanEvent('w-10-remote', 'thr-w10'));
  assert.equal(upgraded.actors.latestExecutionEvent('w-10-remote', 'thr-w10')?.kind, 'agent_message');
  upgraded.close();
});

test('v11 database upgrades cleanly to v12 backfilling worker access_mode, supporting read-only v11, and persisting dispatchContext manifest', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v11-to-v12-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V11_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 11;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p11', 'Proj11', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, created_at, updated_at
    ) VALUES ('coord-11', 'p11', 'project:p11', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate p11.', 100, 100)
  `).run(join(dir, 'ctx-coord'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, delegation_prompt, display_title, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      execution_backend, execution_model, execution_effort, execution_node, created_at, updated_at
    ) VALUES (
      'w-11-legacy', 'p11', 'dispatch:w11', 'worker', ?, NULL,
      'idle', 'idle', 'Investigate legacy', '旧版任务', 100, 'req-w11', 'coord-11',
      'agy', 'gemini-4-neon', 'high', 'local', 100, 200
    )
  `).run(join(dir, 'ctx-w11'));
  raw.close();

  // Read-only open on v11 works without mutating user_version and defaults worker accessMode.
  const ro = new ControlPlaneStore(dir, { readOnly: true });
  assert.equal(ro.db.dbSchemaVersion, 11);
  const roWorker = ro.actors.task('w-11-legacy');
  assert.equal(roWorker.accessMode, 'read-write');
  assert.equal(roWorker.dispatchContext, null);
  assert.ok(ro.overviewFingerprint().key.length > 0);
  ro.close();

  // Writable open upgrades v11 -> v12 atomically.
  const upgraded = new ControlPlaneStore(dir);
  assert.equal(upgraded.db.dbSchemaVersion, 12);
  assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 12);
  const migratedWorker = upgraded.actors.task('w-11-legacy');
  assert.equal(migratedWorker.accessMode, 'read-write');
  assert.equal(migratedWorker.dispatchContext, null);
  assert.equal(upgraded.actors.task('coord-11').accessMode, undefined);

  // Coordinator cannot hold access_mode or dispatch_context_json.
  assert.throws(
    () => upgraded.db.prepare("UPDATE actors SET access_mode = 'read-only' WHERE id = 'coord-11'").run(),
    /CHECK constraint failed/,
  );

  // New v12 worker persists read-only accessMode and dispatchContext manifest.
  const roWorkerCreated = upgraded.actors.createWorker({
    id: 'w-12-ro',
    projectId: 'p11',
    sourceId: 'dispatch:w12',
    prompt: 'Audit architecture',
    displayTitle: '只读审计',
    dispatchedAt: 320,
    dispatchRequestId: 'req-w12',
    dispatchedByActorId: 'coord-11',
    contextDirectory: join(dir, 'ctx-w12'),
    skillPath: null,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
    accessMode: 'read-only',
    dispatchContext: {
      assembledAt: 320,
      accessMode: 'read-only',
      hasStructuredBrief: true,
      workerPromptPath: '/repo/worker.md',
      issue: null,
      manualSourceIncluded: false,
      forwardedImageCount: 0,
      overrideKeys: ['override:audit-only'],
      predecessor: null,
      artifactPaths: ['docs/spec.md'],
      recordPolicy: { workerRecordLimit: 8, workerPinnedRecordLimit: 4, recordTextLimit: 4_000 },
    },
  });
  assert.equal(roWorkerCreated.accessMode, 'read-only');
  assert.equal(roWorkerCreated.dispatchContext?.hasStructuredBrief, true);
  assert.deepEqual(roWorkerCreated.dispatchContext?.overrideKeys, ['override:audit-only']);
  upgraded.close();
});

test('incompatible schema versions, stray meta table, missing tables, or partial v6/v7/v8/v9/v10/v11/v12 fail fast and release owner lock', async t => {
  const cases: Array<{ name: string; seedMode: 'empty' | 'v4' | 'v5' | 'v6' | 'v7' | 'v8' | 'v9' | 'v10' | 'v11' | 'v12'; setup: (db: DatabaseSync) => void; expectedFound: number }> = [
    {
      name: 'old user_version=3 database',
      seedMode: 'empty',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
        db.exec('PRAGMA user_version = 3');
      },
      expectedFound: 3,
    },
    {
      name: 'v4 database with stray meta table',
      seedMode: 'v4',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 4,
    },
    {
      name: 'v4 database missing required table',
      seedMode: 'v4',
      setup: db => {
        db.exec('DROP TABLE execution_events');
      },
      expectedFound: 4,
    },
    {
      name: 'v5 database with stray meta table',
      seedMode: 'v5',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 5,
    },
    {
      name: 'v5 database missing required table',
      seedMode: 'v5',
      setup: db => {
        db.exec('DROP TABLE execution_events');
      },
      expectedFound: 5,
    },
    {
      name: 'v6 database with stray meta table',
      seedMode: 'v6',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 6,
    },
    {
      name: 'v6 database missing required table',
      seedMode: 'v6',
      setup: db => {
        db.exec('DROP TABLE decision_deliveries');
      },
      expectedFound: 6,
    },
    {
      name: 'v6 database with partially migrated business_tasks missing trust_level',
      seedMode: 'v5',
      setup: db => {
        db.exec(`
          CREATE TABLE decision_interrupts (id TEXT PRIMARY KEY) STRICT;
          CREATE TABLE decision_deliveries (decision_id TEXT PRIMARY KEY) STRICT;
          PRAGMA user_version = 6;
        `);
      },
      expectedFound: 6,
    },
    {
      name: 'v7 database with stray meta table',
      seedMode: 'v7',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 7,
    },
    {
      name: 'v7 database missing required table',
      seedMode: 'v7',
      setup: db => {
        db.exec('DROP TABLE decision_deliveries');
      },
      expectedFound: 7,
    },
    {
      name: 'v7 database with partially migrated decision_interrupts missing brief_json',
      seedMode: 'v6',
      setup: db => {
        db.exec(`
          ALTER TABLE decision_interrupts ADD COLUMN escalation_reason TEXT;
          PRAGMA user_version = 7;
        `);
      },
      expectedFound: 7,
    },
    {
      name: 'v7 database with v6 decision_interrupts missing escalation_reason and brief_json',
      seedMode: 'v6',
      setup: db => {
        db.exec('PRAGMA user_version = 7;');
      },
      expectedFound: 7,
    },
    {
      name: 'v8 database with stray meta table',
      seedMode: 'v8',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 8,
    },
    {
      name: 'v8 database with partially migrated v7 schema missing delivery columns',
      seedMode: 'v7',
      setup: db => {
        db.exec('PRAGMA user_version = 8;');
      },
      expectedFound: 8,
    },
    {
      name: 'v9 database with stray meta table',
      seedMode: 'v9',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 9,
    },
    {
      name: 'v9 database with partially migrated v8 schema missing node columns',
      seedMode: 'v8',
      setup: db => {
        db.exec('PRAGMA user_version = 9;');
      },
      expectedFound: 9,
    },
    {
      name: 'v10 database with stray meta table',
      seedMode: 'v10',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 10,
    },
    {
      name: 'v10 database with partially migrated v9 schema missing record slot columns',
      seedMode: 'v9',
      setup: db => {
        db.exec('PRAGMA user_version = 10;');
      },
      expectedFound: 10,
    },
    {
      name: 'v11 database with stray meta table',
      seedMode: 'v11',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 11,
    },
    {
      name: 'v11 database with partially migrated v10 schema missing display_title and plan_update constraint',
      seedMode: 'v10',
      setup: db => {
        db.exec('PRAGMA user_version = 11;');
      },
      expectedFound: 11,
    },
    {
      name: 'v12 database with stray meta table',
      seedMode: 'v12',
      setup: db => {
        db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      },
      expectedFound: 12,
    },
    {
      name: 'v12 database with partially migrated v11 schema missing access_mode and dispatch_context_json',
      seedMode: 'v11',
      setup: db => {
        db.exec('PRAGMA user_version = 12;');
      },
      expectedFound: 12,
    },
  ];

  for (const scenario of cases) {
    const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v12-mismatch-'));
    t.after(() => rm(dir, { recursive: true, force: true }));

    if (scenario.seedMode === 'v12') {
      const seed = new ControlPlaneStore(dir);
      seed.close();
    } else if (scenario.seedMode === 'v11') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V11_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 11');
      init.close();
    } else if (scenario.seedMode === 'v10') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V10_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 10');
      init.close();
    } else if (scenario.seedMode === 'v9') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V9_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 9');
      init.close();
    } else if (scenario.seedMode === 'v8') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V8_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 8');
      init.close();
    } else if (scenario.seedMode === 'v7') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V7_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 7');
      init.close();
    } else if (scenario.seedMode === 'v6') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V6_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 6');
      init.close();
    } else if (scenario.seedMode === 'v5') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V5_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 5');
      init.close();
    } else if (scenario.seedMode === 'v4') {
      const init = new DatabaseSync(join(dir, 'tasks.sqlite'));
      init.exec(V4_SCHEMA_DDL);
      init.exec('PRAGMA user_version = 4');
      init.close();
    }
    const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
    scenario.setup(raw);
    raw.close();

    assert.throws(
      () => new ControlPlaneStore(dir),
      error => error instanceof SchemaVersionMismatchError
        && error.foundVersion === scenario.expectedFound
        && error.expectedVersion === SCHEMA_VERSION,
      scenario.name,
    );

    const ownerCheck = new DatabaseSync(join(dir, 'owner.sqlite'));
    ownerCheck.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK;');
    ownerCheck.close();
  }
});

test('read-only open tolerates missing database directory and returns empty results', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-ro-empty-'));
  const store = new ControlPlaneStore(dir, { readOnly: true });
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  assert.equal(store.isAvailable(), false);
  assert.equal(store.db.dbSchemaVersion, 0);
  assert.equal(store.dataVersion(), 0);
  assert.equal(store.heartbeat(), null);
  assert.deepEqual(store.diagnostics(), []);
  assert.deepEqual(store.actors.tasks(), []);
  assert.equal(store.projects.project('missing'), null);
  assert.deepEqual(store.decisions.listOpen(), []);
  assert.equal(store.decisions.getById('dec-missing'), null);
});

test('v4 relational constraints enforce actor roles, pairing, outbox invariants, business task FKs, and interrupt card uniqueness', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-constraints-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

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
});

test('transaction rollback reverts SQLite rows and in-memory threadId-to-actorId index together', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v4-tx-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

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

test('SQLite tuning pragmas, idempotent performance indexes, and batch tasks hydration prevent temp-sort disk spills', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-sqlite-perf-'));
  const store = new ControlPlaneStore(dir);
  let reopened: ControlPlaneStore | undefined;
  let ro: ControlPlaneStore | undefined;
  t.after(async () => {
    ro?.close();
    reopened?.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  const rwCache = store.db.prepare('PRAGMA cache_size').get() as { cache_size: number };
  const rwTemp = store.db.prepare('PRAGMA temp_store').get() as { temp_store: number };
  const rwSync = store.db.prepare('PRAGMA synchronous').get() as { synchronous: number };
  assert.equal(rwCache.cache_size, -65536);
  assert.equal(rwTemp.temp_store, 2);
  assert.equal(rwSync.synchronous, 1);

  store.projects.ensureProjectRow(projectConfigSchema.parse({ id: 'p-perf', name: 'Perf', directory: join(dir, 'repo'), repositories: [] }));
  const coord = store.actors.createCoordinator({
    id: 'coord-perf',
    projectId: 'p-perf',
    sourceId: 'project:p-perf',
    prompt: 'Coordinate.',
    contextDirectory: join(dir, 'ctx'),
    skillPath: null,
    createdAt: 100,
  });
  const worker1 = store.actors.createWorker({
    id: 'w-perf-1',
    projectId: 'p-perf',
    sourceId: 'w-perf-1:src',
    prompt: 'Worker 1',
    dispatchedAt: 200,
    dispatchRequestId: 'req-w1',
    dispatchedByActorId: coord.id,
    contextDirectory: join(dir, 'ctx'),
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 200,
  });
  const worker2 = store.actors.createWorker({
    id: 'w-perf-2',
    projectId: 'p-perf',
    sourceId: 'w-perf-2:src',
    prompt: 'Worker 2',
    dispatchedAt: 150,
    dispatchRequestId: 'req-w2',
    dispatchedByActorId: coord.id,
    contextDirectory: join(dir, 'ctx'),
    skillPath: null,
    execution: testExecution.worker,
    createdAt: 150,
  });
  store.actors.replacePendingRequests(worker1.id, [pendingRequest({ id: 'req-a' }), pendingRequest({ id: 'req-b' })]);
  store.db.prepare(`
    INSERT INTO execution_migrations (
      id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
      from_backend, from_model, from_effort, from_node,
      to_backend, to_model, to_effort, to_node,
      previous_thread_id, previous_thread_backend, previous_thread_node, new_generation, migrated_at
    ) VALUES (
      'mig-1', ?, 'req-mig-1', 'fp-1', 'owner', 'switch', 0,
      'codex', 'gpt-5', 'medium', 'local',
      'agy', 'gemini-4-neon', 'high', 'local',
      'old-thread', 'codex', 'local', 2, 300
    )
  `).run(worker2.id);

  // Batch tasks() must preserve created_at ASC ordering and match single task() hydration exactly.
  const allTasks = store.actors.tasks();
  assert.deepEqual(allTasks.map(task => task.id), [coord.id, worker2.id, worker1.id]);
  for (const task of allTasks) {
    assert.deepEqual(task, store.actors.task(task.id));
  }

  // Query plans must avoid TEMP B-TREE sorts and use covering index for membership scans.
  const planLines = (sql: string) =>
    (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(row => row.detail).join(' | ');
  const tasksPlan = planLines('SELECT * FROM actors ORDER BY created_at ASC, rowid ASC');
  assert.match(tasksPlan, /idx_actors_created_at/);
  assert.doesNotMatch(tasksPlan, /TEMP B-TREE/i);

  const membershipsPlan = planLines('SELECT id, project_id, role, issue_id FROM actors');
  assert.match(membershipsPlan, /COVERING INDEX idx_actors_membership_cover/i);

  const projectMembersPlan = planLines("SELECT id, role, issue_id FROM actors WHERE project_id = 'p-perf' ORDER BY created_at ASC, rowid ASC");
  assert.match(projectMembersPlan, /COVERING INDEX idx_actors_membership_cover/i);

  const trackedIssuesPlan = planLines("SELECT issue_id, repository, number, title, url FROM project_issues WHERE project_id = 'p-perf' AND match_status = 'tracked' ORDER BY first_seen_at ASC, rowid ASC");
  assert.match(trackedIssuesPlan, /idx_project_issues_tracked_order/);
  assert.doesNotMatch(trackedIssuesPlan, /TEMP B-TREE/i);

  // Drop performance indexes to simulate an existing v12 database and verify re-open recreates them idempotently.
  store.db.prepare('DROP INDEX idx_actors_created_at').run();
  store.db.prepare('DROP INDEX idx_actors_membership_cover').run();
  store.db.prepare('DROP INDEX idx_project_issues_tracked_order').run();
  store.close();

  reopened = new ControlPlaneStore(dir);
  for (const indexName of ['idx_actors_created_at', 'idx_actors_membership_cover', 'idx_project_issues_tracked_order']) {
    const found = reopened.db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name=?").get(indexName);
    assert.ok(found, `expected index ${indexName} to be recreated on existing v12 DB`);
  }

  ro = new ControlPlaneStore(dir, { readOnly: true });
  const roCache = ro.db.prepare('PRAGMA cache_size').get() as { cache_size: number };
  const roTemp = ro.db.prepare('PRAGMA temp_store').get() as { temp_store: number };
  assert.equal(roCache.cache_size, -32768);
  assert.equal(roTemp.temp_store, 2);
});
