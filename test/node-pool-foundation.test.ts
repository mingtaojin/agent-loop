import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { applyReloadableConfig, configSchema } from '../src/config.js';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  SchemaVersionMismatchError,
  doesWorkerOccupyNodeSlot,
  isNativeWaitRequestKind,
  isWorkerAwaitingNativeInput,
  isWorkerSuspendedOnNativeInput,
  projectConfigSchema,
  resolveProjectNodePool,
  type PendingRequest,
} from '../src/domain.js';
import {
  InvalidExecutionProfileError,
  boundWorkerNode,
  boundWorkerProfile,
  boundWorkerRoute,
  configuredPhysicalNodes,
  resolvePhysicalNodeSlotLimit,
  sameWorkerCapabilityProfile,
  validateWorkerCapabilityProfile,
  workerCapabilityAllowlist,
  workerCapabilityFromProfile,
  workerCapabilityProfileSchema,
  workerEffectiveSlotPrioritySchema,
  workerExecutionIdentitySchema,
  workerNodePoolSchema,
  workerPlacementSchema,
  workerSlotPriorityRank,
} from '../src/execution.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';

function makePendingRequest(kind: PendingRequest['kind'], id = `req-${kind}`): PendingRequest {
  return {
    id,
    threadId: 'thr-1',
    turnId: 'turn-1',
    connectionEpoch: 'ep-1',
    kind,
    prompt: `Pending ${kind}`,
    method: `method/${kind}`,
    payload: {},
    isBlocking: true,
  };
}

function createV12ActorsTableDdl(tableName: string): string {
  return `CREATE TABLE ${tableName} (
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
}

function createRealV12Database(dir: string, seed?: (db: DatabaseSync) => void): void {
  const initial = new ControlPlaneStore(dir);
  initial.close();
  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  try {
    raw.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
    raw.exec(createV12ActorsTableDdl('actors__v12'));
    raw.exec(`
      DROP TABLE actors;
      ALTER TABLE actors__v12 RENAME TO actors;
      CREATE UNIQUE INDEX idx_actors_one_coordinator_per_project ON actors (project_id) WHERE role = 'coordinator';
      CREATE UNIQUE INDEX idx_actors_worker_dispatch_unique ON actors (project_id, dispatched_by_actor_id, dispatch_request_id) WHERE role = 'worker';
      CREATE INDEX idx_actors_project_role ON actors (project_id, role, updated_at DESC);
      CREATE INDEX idx_actors_business_task ON actors (business_task_id) WHERE business_task_id IS NOT NULL;
      CREATE INDEX idx_actors_project_issue ON actors (project_id, issue_id) WHERE issue_id IS NOT NULL;
    `);
    raw.exec('PRAGMA user_version = 12; COMMIT; PRAGMA foreign_keys = ON;');
    if (seed) {
      raw.exec('BEGIN IMMEDIATE;');
      seed(raw);
      raw.exec('COMMIT;');
    }
  } finally {
    raw.close();
  }
}

function columnsByTable(db: { prepare(sql: string): { all(): unknown[] } }): Record<string, string[]> {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(r => r.name);
  return Object.fromEntries(tables.map(table => [
    table,
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(c => c.name).sort(),
  ]));
}

function indexesByName(db: { prepare(sql: string): { all(): unknown[] } }): string[] {
  return (db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
    .map(r => r.name);
}

test('worker capability profiles, placement union, priority ranking, and bound helpers behave cleanly', () => {
  const cap = workerCapabilityProfileSchema.parse({
    backend: ' agy ',
    model: ' gemini-4-neon ',
    reasoningEffort: 'high',
  });
  assert.deepEqual(cap, { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' });

  assert.equal(
    workerCapabilityProfileSchema.safeParse({ backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' }).success,
    false,
  );

  assert.equal(
    sameWorkerCapabilityProfile(
      workerCapabilityFromProfile({ backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' }),
      workerCapabilityFromProfile({ backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' }),
    ),
    true,
  );

  const deduped = workerCapabilityAllowlist({
    worker: [
      { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
      { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
      { backend: 'agy', node: 'neo', model: 'claude-opus-5-5', reasoningEffort: 'high' },
    ],
  });
  assert.deepEqual(deduped, [
    { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'xhigh' },
    { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'high' },
  ]);

  assert.doesNotThrow(() => validateWorkerCapabilityProfile('worker', { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'high' }));
  assert.throws(
    () => validateWorkerCapabilityProfile('worker', { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'xhigh' }),
    InvalidExecutionProfileError,
  );
  assert.throws(
    () => validateWorkerCapabilityProfile('worker', { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'default' }),
    InvalidExecutionProfileError,
  );
  assert.throws(
    () => validateWorkerCapabilityProfile('worker', { backend: 'unknown', model: 'm', reasoningEffort: 'high' }),
    /Unsupported execution backend/,
  );

  assert.deepEqual(workerNodePoolSchema.parse(['neo', 'local']), ['neo', 'local']);
  assert.equal(workerNodePoolSchema.safeParse([]).success, false);
  assert.equal(workerNodePoolSchema.safeParse(['neo', 'neo']).success, false);
  assert.equal(workerNodePoolSchema.safeParse(['UPPER']).success, false);

  const ordered = workerEffectiveSlotPrioritySchema.options.map(p => [p, workerSlotPriorityRank(p)] as const);
  assert.deepEqual(ordered, [
    ['user_followup', 0],
    ['high', 1],
    ['normal', 2],
    ['low', 3],
  ]);

  assert.equal(workerPlacementSchema.safeParse({ kind: 'unbound', candidateNodes: null }).success, true);
  assert.equal(workerPlacementSchema.safeParse({ kind: 'unbound', candidateNodes: ['neo', 'local'] }).success, true);
  assert.equal(workerPlacementSchema.safeParse({ kind: 'bound', node: 'neo' }).success, true);
  assert.equal(workerPlacementSchema.safeParse({ kind: 'bound', node: 'neo', candidateNodes: null }).success, false);

  const unboundIdentity = workerExecutionIdentitySchema.parse({
    capability: cap,
    placement: { kind: 'unbound', candidateNodes: ['neo', 'local'] },
    queuedAt: 1_000,
    source: { kind: 'dispatch', coordinatorTaskId: 'coord-1', requestId: 'req-1' },
  });
  assert.equal(unboundIdentity.queuePriority, 'normal');
  assert.equal(boundWorkerProfile(unboundIdentity), null);
  assert.equal(boundWorkerNode(unboundIdentity), null);
  assert.equal(boundWorkerRoute(unboundIdentity), null);

  const boundLocal = workerExecutionIdentitySchema.parse({
    capability: cap,
    placement: { kind: 'bound', node: 'local' },
    queuePriority: 'high',
    queuedAt: 1_000,
    source: { kind: 'dispatch', coordinatorTaskId: 'coord-1', requestId: 'req-2' },
  });
  assert.deepEqual(boundWorkerProfile(boundLocal), { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.equal(boundWorkerNode(boundLocal), 'local');
  assert.deepEqual(boundWorkerRoute(boundLocal), { backend: 'agy', node: 'local' });

  const boundRemote = workerExecutionIdentitySchema.parse({
    capability: cap,
    placement: { kind: 'bound', node: 'neo' },
    queuePriority: 'low',
    queuedAt: 1_000,
    source: { kind: 'dispatch', coordinatorTaskId: 'coord-1', requestId: 'req-3' },
  });
  assert.deepEqual(boundWorkerProfile(boundRemote), { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' });
  assert.equal(boundWorkerNode(boundRemote), 'neo');
  assert.deepEqual(boundWorkerRoute(boundRemote), { backend: 'agy', node: 'neo' });
});

test('resolvePhysicalNodeSlotLimit, configuredPhysicalNodes, project nodePool validation, and hot-reload', () => {
  const nodes = {
    zeta: { transport: 'ssh' as const, sshTarget: 'zeta', sshArgs: [], projectDirectories: {} },
    neo: { transport: 'ssh' as const, sshTarget: 'neo', sshArgs: [], projectDirectories: {}, maxConcurrentWorkers: 4 },
  };

  assert.deepEqual(configuredPhysicalNodes({}), ['local']);
  assert.deepEqual(configuredPhysicalNodes({ nodes }), ['local', 'neo', 'zeta']);

  assert.equal(resolvePhysicalNodeSlotLimit({ nodes, maxConcurrentWorkers: { local: 2, neo: 9, zeta: 3 } }, 'neo'), 4);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes, maxConcurrentWorkers: { local: 2, neo: 9, zeta: 3 } }, 'zeta'), 3);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes, maxConcurrentWorkers: { local: 2, neo: 9, zeta: 3 } }, 'local'), 2);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes, maxConcurrentWorkers: 5 }, 'neo'), 4);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes, maxConcurrentWorkers: 5 }, 'zeta'), 5);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes, maxConcurrentWorkers: 5 }, 'local'), 5);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes }, 'neo'), 4);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes }, 'zeta'), null);
  assert.equal(resolvePhysicalNodeSlotLimit({ nodes }, 'local'), null);
  assert.equal(resolvePhysicalNodeSlotLimit({ maxConcurrentWorkers: { 'agy@neo': 1 } }, 'neo'), null);

  const defaultProj = projectConfigSchema.parse({ id: 'p-default', name: 'Default', directory: '/tmp/p1', repositories: [] });
  assert.deepEqual(resolveProjectNodePool(defaultProj), ['local']);
  const pooledProj = projectConfigSchema.parse({
    id: 'p-pooled',
    name: 'Pooled',
    directory: '/tmp/p2',
    repositories: [],
    nodePool: ['neo', 'local'],
  });
  assert.deepEqual(resolveProjectNodePool(pooledProj), ['neo', 'local']);

  const validConfig = configSchema.parse({
    feishu: { userOpenId: 'owner' },
    projects: [
      { id: 'opentest', name: 'OpenTest', directory: '/tmp/opentest', repositories: [], nodePool: ['neo', 'local'] },
      { id: 'agent-loop', name: 'Agent Loop', directory: '/tmp/agent-loop', repositories: [], nodePool: ['local'] },
    ],
    execution: {
      coordinator: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      worker: [
        { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      nodes: {
        neo: { transport: 'ssh', sshTarget: 'neo', maxConcurrentWorkers: 3 },
      },
      backends: { agy: { mcpPublicHost: '192.168.1.10' } },
    },
  });
  assert.deepEqual(validConfig.projects[0]?.nodePool, ['neo', 'local']);
  assert.deepEqual(validConfig.projects[1]?.nodePool, ['local']);

  const undeclaredResult = configSchema.safeParse({
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'p1', name: 'P1', directory: '/tmp/p1', repositories: [], nodePool: ['ghost', 'local'] }],
    execution: {
      coordinator: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      worker: [{ backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' }],
    },
  });
  assert.equal(undeclaredResult.success, false);
  assert.match(undeclaredResult.error.issues[0]!.message, /undeclared execution node "ghost"/);

  const noAgyResult = configSchema.safeParse({
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'p1', name: 'P1', directory: '/tmp/p1', repositories: [], nodePool: ['neo', 'local'] }],
    execution: {
      coordinator: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      worker: [{ backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' }],
      nodes: { neo: { transport: 'ssh', sshTarget: 'neo' } },
      backends: { agy: { mcpPublicHost: '192.168.1.10' } },
    },
  });
  assert.equal(noAgyResult.success, false);
  assert.match(noAgyResult.error.issues[0]!.message, /backend "agy"/);

  const target = structuredClone(validConfig);
  const nextReordered = configSchema.parse({
    feishu: { userOpenId: 'owner' },
    projects: [
      { id: 'opentest', name: 'OpenTest', directory: '/tmp/opentest', repositories: [], nodePool: ['local', 'neo'] },
      { id: 'agent-loop', name: 'Agent Loop', directory: '/tmp/agent-loop', repositories: [] },
    ],
    execution: {
      coordinator: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
      worker: [
        { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      nodes: {
        neo: { transport: 'ssh', sshTarget: 'neo', maxConcurrentWorkers: 4 },
      },
      backends: { agy: { mcpPublicHost: '192.168.1.10' } },
    },
  });
  applyReloadableConfig(target, nextReordered);
  assert.deepEqual(target.projects[0]?.nodePool, ['local', 'neo']);
  assert.equal('nodePool' in target.projects[1]!, false);
  assert.deepEqual(resolveProjectNodePool(target.projects[1]!), ['local']);
});

test('slot occupancy and native-wait suspension truth functions cover all runtime states and request kinds', () => {
  assert.equal(isNativeWaitRequestKind('approval'), true);
  assert.equal(isNativeWaitRequestKind('permissions'), true);
  assert.equal(isNativeWaitRequestKind('question'), true);
  assert.equal(isNativeWaitRequestKind('unsupported'), false);

  const cases: Array<{
    name: string;
    status: 'pending' | 'running' | 'idle' | 'paused' | 'failed';
    executionStatus: 'unbound' | 'idle' | 'running' | 'completed' | 'interrupted' | 'failed' | 'unknown';
    requests: PendingRequest[];
    awaiting: boolean;
    occupies: boolean;
    suspended: boolean;
  }> = [
    { name: 'running with no requests', status: 'running', executionStatus: 'running', requests: [], awaiting: false, occupies: true, suspended: false },
    { name: 'running awaiting approval', status: 'running', executionStatus: 'running', requests: [makePendingRequest('approval')], awaiting: true, occupies: false, suspended: true },
    { name: 'running awaiting permissions', status: 'running', executionStatus: 'running', requests: [makePendingRequest('permissions')], awaiting: true, occupies: false, suspended: true },
    { name: 'running awaiting question', status: 'running', executionStatus: 'running', requests: [makePendingRequest('question')], awaiting: true, occupies: false, suspended: true },
    { name: 'running with only unsupported request', status: 'running', executionStatus: 'running', requests: [makePendingRequest('unsupported')], awaiting: false, occupies: true, suspended: false },
    { name: 'running with unsupported + question', status: 'running', executionStatus: 'running', requests: [makePendingRequest('unsupported'), makePendingRequest('question')], awaiting: true, occupies: false, suspended: true },
    { name: 'idle completed', status: 'idle', executionStatus: 'completed', requests: [], awaiting: false, occupies: false, suspended: false },
    { name: 'paused with approval request', status: 'paused', executionStatus: 'running', requests: [makePendingRequest('approval')], awaiting: true, occupies: false, suspended: false },
    { name: 'failed with no requests', status: 'failed', executionStatus: 'failed', requests: [], awaiting: false, occupies: false, suspended: false },
    { name: 'pending unbound', status: 'pending', executionStatus: 'unbound', requests: [], awaiting: false, occupies: false, suspended: false },
  ];

  for (const c of cases) {
    assert.equal(isWorkerAwaitingNativeInput(c), c.awaiting, `${c.name}: awaiting`);
    assert.equal(doesWorkerOccupyNodeSlot(c), c.occupies, `${c.name}: occupies`);
    assert.equal(isWorkerSuspendedOnNativeInput(c), c.suspended, `${c.name}: suspended`);
  }
});

test('schema v12 -> v13 migration preserves watch tables and legacy bound workers, enforces DB invariants, and rolls back cleanly on error', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v12-to-v13-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  createRealV12Database(dir, db => {
    db.exec(`
      INSERT INTO projects (id, name, canonical_directory, created_at, updated_at)
        VALUES ('p1', 'P1', '/work/p1', 100, 100);
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        coordinator_prompt, thread_id, thread_backend, thread_node, session_generation,
        tool_contract_version, created_at, updated_at
      ) VALUES (
        'coord', 'p1', 'project:p1', 'coordinator', '/data/coord', 'idle', 'idle',
        'Coordinate p1', 'thr-coord', 'codex', 'local', 1, 5, 100, 100
      );
      INSERT INTO business_tasks (
        id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
        declared_status, waiting_category, waiting_summary, status_note, closure_outcome,
        summary, deliverables_json, status_updated_at, status_author_actor_id,
        version, created_at, updated_at
      ) VALUES (
        'bt-watch-1', 'p1', 'coord', 'Wait on upstream PR', 'Resume after merge', 'manual', '{"kind":"manual","createdAt":200}',
        'waiting', 'external', '等上游 PR #42 合入', '', NULL,
        '本地改动已完成', '[]', 200, 'coord', 1, 200, 200
      );
      INSERT INTO project_watch_targets (
        project_id, repository, repository_norm, number, github_node_id, kind, sync_status, remote_state,
        url, title, assignees_json, labels_json, updated_at, merged_at, content_hash, revision_seq,
        comments_hydrated, comments_since, last_synced_at, last_error, created_at, updated_local_at
      ) VALUES (
        'p1', 'upstream/lib', 'upstream/lib', 42, 'PR_kwDO42', 'pull_request', 'active', 'open',
        'https://github.com/upstream/lib/pull/42', 'Upstream fix #42', '["alice"]', '["bug"]',
        '2026-12-28T10:00:00Z', NULL, 'hash-42', 1, 1, '2026-12-28T10:00:00Z', 300, NULL, 200, 300
      );
      INSERT INTO business_task_watches (
        project_id, business_task_id, repository, repository_norm, number, created_at
      ) VALUES (
        'p1', 'bt-watch-1', 'upstream/lib', 'upstream/lib', 42, 200
      );
      INSERT INTO project_watch_comments (
        project_id, repository_norm, number, comment_id, url, author, body,
        created_at, updated_at, content_hash, revision_seq, observed_at
      ) VALUES (
        'p1', 'upstream/lib', 42, 'wc-1', 'https://github.com/upstream/lib/pull/42#issuecomment-1',
        'bob', 'Looks good to merge', '2026-12-28T10:05:00Z', '2026-12-28T10:05:00Z', 'chash-1', 1, 310
      );
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        execution_backend, execution_model, execution_effort, execution_node,
        thread_id, thread_backend, thread_node, created_at, updated_at
      ) VALUES (
        'worker-local-running', 'p1', 'dispatch:local', 'worker', '/data/w-local', 'running', 'running',
        'Work on local', 500, 'req-local', 'coord',
        'codex', 'gpt-6.1-sol', 'high', 'local',
        'thr-w-local', 'codex', 'local', 500, 500
      );
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, lifecycle_status, execution_status,
        delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        execution_backend, execution_model, execution_effort, execution_node,
        created_at, updated_at
      ) VALUES (
        'worker-neo-pending', 'p1', 'dispatch:neo', 'worker', '/data/w-neo', 'pending', 'unbound',
        'Work on neo', 900, 'req-neo', 'coord',
        'agy', 'gemini-4-neon', 'high', 'neo',
        900, 900
      );
    `);
  });

  assert.throws(
    () => new ControlPlaneStore(dir, { readOnly: true }),
    error => error instanceof SchemaVersionMismatchError
      && error.foundVersion === 12
      && error.expectedVersion === SCHEMA_VERSION,
  );

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());
  assert.equal((store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 13);
  assert.equal(SCHEMA_VERSION, 13);
  assert.equal(CURRENT_TOOL_CONTRACT_VERSION, 6);

  const migratedWatchTask = store.projects.findBusinessTask('bt-watch-1');
  assert.ok(migratedWatchTask);
  assert.equal(migratedWatchTask.watches.length, 1);
  assert.equal(migratedWatchTask.watches[0]?.ref, 'upstream/lib#42');
  assert.equal(migratedWatchTask.watches[0]?.kind, 'pull_request');
  assert.equal(migratedWatchTask.watches[0]?.remoteState, 'open');
  assert.equal(migratedWatchTask.watches[0]?.title, 'Upstream fix #42');
  const migratedWatchComments = store.projects.listWatchComments('p1', 'upstream/lib', 42, 10);
  assert.equal(migratedWatchComments.length, 1);
  assert.equal(migratedWatchComments[0]?.body, 'Looks good to merge');

  const wLocal = store.actors.task('worker-local-running');
  assert.deepEqual(wLocal.workerExecution?.placement, { kind: 'bound', node: 'local' });
  assert.equal(wLocal.workerExecution?.queuePriority, 'normal');
  assert.equal(wLocal.workerExecution?.queuedAt, 500);
  assert.deepEqual(boundWorkerProfile(wLocal.workerExecution!), { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' });

  const wNeo = store.actors.task('worker-neo-pending');
  assert.deepEqual(wNeo.workerExecution?.placement, { kind: 'bound', node: 'neo' });
  assert.equal(wNeo.workerExecution?.queuePriority, 'normal');
  assert.equal(wNeo.workerExecution?.queuedAt, 900);
  assert.deepEqual(boundWorkerProfile(wNeo.workerExecution!), { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' });

  const rawCoord = store.db.prepare(
    "SELECT execution_node, candidate_nodes_json, queue_priority, queued_at, thread_id, thread_node, tool_contract_version FROM actors WHERE id = 'coord'",
  ).get() as Record<string, unknown>;
  assert.deepEqual({ ...rawCoord }, {
    execution_node: null,
    candidate_nodes_json: null,
    queue_priority: 'normal',
    queued_at: null,
    thread_id: null,
    thread_node: null,
    tool_contract_version: CURRENT_TOOL_CONTRACT_VERSION,
  });
  assert.deepEqual(store.actors.archivedThread('thr-coord')?.node, 'local');

  const unbound = store.actors.createWorker({
    id: 'worker-unbound',
    projectId: 'p1',
    sourceId: 'dispatch:unbound',
    prompt: 'Pool scheduled task',
    dispatchedAt: 1_200,
    dispatchRequestId: 'req-unbound',
    dispatchedByActorId: 'coord',
    contextDirectory: '/data/w-unbound',
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'unbound', candidateNodes: ['neo', 'local'] },
    queuePriority: 'high',
    queuedAt: 1_250,
    createdAt: 1_200,
  });
  assert.deepEqual(unbound.workerExecution?.placement, { kind: 'unbound', candidateNodes: ['neo', 'local'] });
  assert.equal(unbound.workerExecution?.queuePriority, 'high');
  assert.equal(unbound.workerExecution?.queuedAt, 1_250);
  assert.equal(boundWorkerProfile(unbound.workerExecution!), null);
  assert.equal(
    (store.db.prepare("SELECT execution_node FROM actors WHERE id = 'worker-unbound'").get() as { execution_node: string | null }).execution_node,
    null,
  );

  assert.throws(
    () => store.db.prepare("UPDATE actors SET thread_id = 'thr-bad', thread_backend = 'agy', thread_node = 'neo' WHERE id = 'worker-unbound'").run(),
    /CHECK constraint failed/,
    'worker cannot hold a thread while execution_node is NULL',
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET thread_id = 'thr-mismatch', thread_backend = 'agy', thread_node = 'local' WHERE id = 'worker-neo-pending'").run(),
    /CHECK constraint failed/,
    'worker thread_node must match bound execution_node',
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET execution_node = NULL WHERE id = 'worker-local-running'").run(),
    /CHECK constraint failed/,
    'worker with thread cannot clear execution_node',
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET queue_priority = 'high' WHERE id = 'coord'").run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET queued_at = 100 WHERE id = 'coord'").run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET candidate_nodes_json = '[\"local\"]' WHERE id = 'coord'").run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET queued_at = NULL WHERE id = 'worker-unbound'").run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET queued_at = -1 WHERE id = 'worker-unbound'").run(),
    /CHECK constraint failed/,
  );
  assert.throws(
    () => store.db.prepare("UPDATE actors SET queue_priority = 'urgent' WHERE id = 'worker-unbound'").run(),
    /CHECK constraint failed/,
  );

  const freshDir = await mkdtemp(join(tmpdir(), 'agent-loop-v13-fresh-'));
  t.after(() => rm(freshDir, { recursive: true, force: true }));
  const fresh = new ControlPlaneStore(freshDir);
  t.after(() => fresh.close());
  assert.deepEqual(columnsByTable(store.db), columnsByTable(fresh.db));
  assert.deepEqual(indexesByName(store.db), indexesByName(fresh.db));

  const brokenDir = await mkdtemp(join(tmpdir(), 'agent-loop-v12-abort-'));
  t.after(() => rm(brokenDir, { recursive: true, force: true }));
  createRealV12Database(brokenDir);
  const corrupt = new DatabaseSync(join(brokenDir, 'tasks.sqlite'));
  corrupt.exec(`
    PRAGMA foreign_keys = OFF;
    INSERT INTO execution_events (
      actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
      kind, label, text, is_final_answer, created_at
    ) VALUES ('missing-actor', 'thr-orphan', 'agy', 'local', 't1', 'i1', 'k1', 1, 'error', 'err', 'orphan', 0, 1);
  `);
  corrupt.close();
  assert.throws(() => new ControlPlaneStore(brokenDir), /foreign key integrity/);
  const checkRaw = new DatabaseSync(join(brokenDir, 'tasks.sqlite'));
  assert.equal((checkRaw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 12);
  checkRaw.exec("DELETE FROM execution_events WHERE actor_id = 'missing-actor'");
  checkRaw.close();
  const recovered = new ControlPlaneStore(brokenDir);
  t.after(() => recovered.close());
  assert.equal((recovered.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 13);
});

test('ActorRepository atomic primitives: bind, unbind, updateQueuedWorker, resetWorkerQueuedAt, and physical-node occupancy', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-actor-primitives-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  store.projects.ensureProjectRow({ id: 'proj-a', name: 'Project A', directory: join(dir, 'a'), repositories: [], instructions: '' });
  store.projects.ensureProjectRow({ id: 'proj-b', name: 'Project B', directory: join(dir, 'b'), repositories: [], instructions: '' });
  const coordA = store.actors.createCoordinator({
    id: 'coord-a', projectId: 'proj-a', sourceId: 'project:proj-a', prompt: 'Coordinate A',
    contextDirectory: join(dir, 'ctx-coord-a'), skillPath: null, createdAt: 100,
  });
  const coordB = store.actors.createCoordinator({
    id: 'coord-b', projectId: 'proj-b', sourceId: 'project:proj-b', prompt: 'Coordinate B',
    contextDirectory: join(dir, 'ctx-coord-b'), skillPath: null, createdAt: 100,
  });

  const queued = store.actors.createWorker({
    id: 'w-queued',
    projectId: 'proj-a',
    sourceId: 'dispatch:w-queued',
    prompt: 'Original brief',
    dispatchedAt: 1_000,
    dispatchRequestId: 'req-queued',
    dispatchedByActorId: coordA.id,
    contextDirectory: join(dir, 'ctx-wq'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'unbound', candidateNodes: ['neo', 'local'] },
    queuePriority: 'normal',
    queuedAt: 1_000,
    createdAt: 1_000,
  });
  store.mailbox.receive(queued.id, {
    id: `project:${queued.id}:initial`,
    chatId: '',
    senderId: 'runtime:project',
    chatType: 'group',
    text: 'Original brief',
    attachments: [],
    createdAt: 1_000,
  }, 'source', { kind: 'agent', projectId: 'proj-a', taskId: coordA.id, eventId: 'req-queued', category: 'delegation' });

  const updated1 = store.actors.updateQueuedWorker(queued.id, {
    priority: 'high',
    candidateNodes: ['neo'],
    prompt: 'Updated brief while queued',
    hold: true,
  }, 2_000);
  assert.equal(updated1.status, 'paused');
  assert.equal(updated1.reason, '协调者已暂挂排队中的执行者');
  assert.equal(updated1.source.kind === 'dispatch' ? updated1.source.prompt : null, 'Updated brief while queued');
  assert.deepEqual(updated1.workerExecution?.placement, { kind: 'unbound', candidateNodes: ['neo'] });
  assert.equal(updated1.workerExecution?.queuePriority, 'high');
  assert.equal(updated1.workerExecution?.queuedAt, 1_000);
  const initialMailAfterHold = store.mailbox.input(queued.id, `project:${queued.id}:initial`);
  assert.equal(initialMailAfterHold?.status, 'held');
  assert.equal(initialMailAfterHold?.message.text, 'Updated brief while queued');

  const updatedWhileHeld = store.actors.updateQueuedWorker(queued.id, {
    prompt: 'Revised brief while held',
    candidateNodes: null,
  }, 2_500);
  assert.deepEqual(updatedWhileHeld.workerExecution?.placement, { kind: 'unbound', candidateNodes: null });
  assert.equal(store.mailbox.input(queued.id, `project:${queued.id}:initial`)?.message.text, 'Revised brief while held');

  const resumed = store.actors.updateQueuedWorker(queued.id, { hold: false, candidateNodes: ['neo', 'local'] }, 3_000);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.reason, null);
  assert.equal(resumed.workerExecution?.queuedAt, 3_000);
  assert.deepEqual(resumed.workerExecution?.placement, { kind: 'unbound', candidateNodes: ['neo', 'local'] });
  assert.equal(store.mailbox.input(queued.id, `project:${queued.id}:initial`)?.status, 'pending');

  const unholdAgain = store.actors.updateQueuedWorker(queued.id, { hold: false }, 3_500);
  assert.equal(unholdAgain.workerExecution?.queuedAt, 3_000);

  assert.throws(() => store.actors.updateQueuedWorker(queued.id, { priority: 'low', prompt: '   ' }, 3_600));
  assert.throws(() => store.actors.updateQueuedWorker(queued.id, { priority: 'low', candidateNodes: ['neo', 'neo'] }, 3_600));
  assert.equal(store.actors.task(queued.id).workerExecution?.queuePriority, 'high');

  const staleSnapshot = structuredClone(store.actors.task(queued.id));
  store.actors.updateQueuedWorker(queued.id, { priority: 'low' }, 3_700);
  staleSnapshot.reason = '排队等待节点槽位（neo：1/1）';
  staleSnapshot.updatedAt = 3_750;
  store.actors.saveTask(staleSnapshot);
  const afterStaleSave = store.actors.task(queued.id);
  assert.equal(afterStaleSave.reason, '排队等待节点槽位（neo：1/1）');
  assert.equal(afterStaleSave.workerExecution?.queuePriority, 'low');

  store.actors.resetWorkerQueuedAt(queued.id, 4_200);
  assert.equal(store.actors.task(queued.id).workerExecution?.queuedAt, 4_200);
  assert.doesNotThrow(() => store.actors.resetWorkerQueuedAt(coordA.id, 4_200));

  const bound = store.actors.bindWorkerNode(queued.id, 'neo', 5_000);
  assert.deepEqual(bound.workerExecution?.placement, { kind: 'bound', node: 'neo' });
  assert.throws(() => store.actors.bindWorkerNode(queued.id, 'local', 5_100), /already bound/);
  assert.throws(() => store.actors.bindWorkerNode(coordA.id, 'local', 5_100), /non-worker/);
  assert.throws(() => store.actors.updateQueuedWorker(queued.id, { priority: 'high' }, 5_100), /already bound/);

  const unboundAgain = store.actors.unbindWorkerNode(queued.id, 5_200);
  assert.deepEqual(unboundAgain.workerExecution?.placement, { kind: 'unbound', candidateNodes: ['neo', 'local'] });
  assert.deepEqual(store.actors.unbindWorkerNode(queued.id, 5_250).workerExecution?.placement, {
    kind: 'unbound',
    candidateNodes: ['neo', 'local'],
  });

  const rebound = store.actors.bindWorkerNode(queued.id, 'neo', 5_300);
  store.actors.saveTask({
    ...rebound,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-queued-neo',
    threadBackend: 'agy',
    threadNode: 'neo',
    turnId: 'turn-1',
    updatedAt: 5_400,
  });
  assert.throws(() => store.actors.unbindWorkerNode(queued.id, 5_500), /already exists/);
  assert.deepEqual(store.actors.task(queued.id).workerExecution?.placement, { kind: 'bound', node: 'neo' });

  const completedUnbound = store.actors.createWorker({
    id: 'w-done-unbound',
    projectId: 'proj-a',
    sourceId: 'dispatch:w-done-unbound',
    prompt: 'Cancelled before bind',
    dispatchedAt: 6_000,
    dispatchRequestId: 'req-done-unbound',
    dispatchedByActorId: coordA.id,
    contextDirectory: join(dir, 'ctx-wdone'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'unbound', candidateNodes: null },
  });
  store.actors.recordCompletion({
    taskId: completedUnbound.id,
    callerId: coordA.id,
    projectId: 'proj-a',
    requestId: 'finish-unbound',
    outcome: 'terminated',
    summary: 'Terminated while queued',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 6_100,
  });
  assert.throws(() => store.actors.updateQueuedWorker(completedUnbound.id, { priority: 'high' }, 6_200), /finished worker/);
  assert.throws(() => store.actors.updateQueuedWorker(coordA.id, { priority: 'high' }, 6_200), /Only queued workers/);

  const wLocalActive = store.actors.createWorker({
    id: 'w-local-active',
    projectId: 'proj-a',
    sourceId: 'dispatch:local-active',
    prompt: 'Running codex on local',
    dispatchedAt: 7_000,
    dispatchRequestId: 'req-la',
    dispatchedByActorId: coordA.id,
    contextDirectory: join(dir, 'ctx-la'),
    skillPath: null,
    capability: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
    createdAt: 7_000,
  });
  store.actors.saveTask({
    ...wLocalActive,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-la',
    threadBackend: 'codex',
    threadNode: 'local',
    turnId: 'turn-la',
    updatedAt: 7_001,
  });

  const wLocalUnsupported = store.actors.createWorker({
    id: 'w-local-unsupported',
    projectId: 'proj-b',
    sourceId: 'dispatch:local-unsupported',
    prompt: 'Running with unsupported request still occupies slot',
    dispatchedAt: 7_010,
    dispatchRequestId: 'req-lu',
    dispatchedByActorId: coordB.id,
    contextDirectory: join(dir, 'ctx-lu'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
    createdAt: 7_010,
  });
  store.actors.saveTask({
    ...wLocalUnsupported,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-lu',
    threadBackend: 'agy',
    threadNode: 'local',
    turnId: 'turn-lu',
    requests: [makePendingRequest('unsupported', 'req-unsup')],
    updatedAt: 7_011,
  });

  const wLocalApproval = store.actors.createWorker({
    id: 'w-local-approval',
    projectId: 'proj-b',
    sourceId: 'dispatch:local-approval',
    prompt: 'Running but awaiting approval',
    dispatchedAt: 7_020,
    dispatchRequestId: 'req-lap',
    dispatchedByActorId: coordB.id,
    contextDirectory: join(dir, 'ctx-lap'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
    createdAt: 7_020,
  });
  store.actors.saveTask({
    ...wLocalApproval,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-lap',
    threadBackend: 'agy',
    threadNode: 'local',
    turnId: 'turn-lap',
    requests: [makePendingRequest('approval', 'req-app')],
    updatedAt: 7_021,
  });

  const wNeoQuestion = store.actors.createWorker({
    id: 'w-neo-question',
    projectId: 'proj-a',
    sourceId: 'dispatch:neo-question',
    prompt: 'Running on neo awaiting question',
    dispatchedAt: 7_030,
    dispatchRequestId: 'req-nq',
    dispatchedByActorId: coordA.id,
    contextDirectory: join(dir, 'ctx-nq'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'neo' },
    createdAt: 7_030,
  });
  store.actors.saveTask({
    ...wNeoQuestion,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-nq',
    threadBackend: 'agy',
    threadNode: 'neo',
    turnId: 'turn-nq',
    requests: [makePendingRequest('question', 'req-q')],
    updatedAt: 7_031,
  });

  const wNeoPermissions = store.actors.createWorker({
    id: 'w-neo-permissions',
    projectId: 'proj-b',
    sourceId: 'dispatch:neo-permissions',
    prompt: 'Running on neo awaiting permissions',
    dispatchedAt: 7_040,
    dispatchRequestId: 'req-np',
    dispatchedByActorId: coordB.id,
    contextDirectory: join(dir, 'ctx-np'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'neo' },
    createdAt: 7_040,
  });
  store.actors.saveTask({
    ...wNeoPermissions,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-np',
    threadBackend: 'agy',
    threadNode: 'neo',
    turnId: 'turn-np',
    requests: [makePendingRequest('permissions', 'req-perm')],
    updatedAt: 7_041,
  });

  const wBoundNoThread = store.actors.createWorker({
    id: 'w-neo-starting',
    projectId: 'proj-b',
    sourceId: 'dispatch:neo-starting',
    prompt: 'Bound to neo, starting',
    dispatchedAt: 7_050,
    dispatchRequestId: 'req-ns',
    dispatchedByActorId: coordB.id,
    contextDirectory: join(dir, 'ctx-ns'),
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'neo' },
    createdAt: 7_050,
  });
  store.actors.saveTask({
    ...wBoundNoThread,
    status: 'running',
    executionStatus: 'running',
    updatedAt: 7_051,
  });

  store.actors.saveTask({
    ...coordA,
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-coord-a',
    threadBackend: 'codex',
    threadNode: 'local',
    turnId: 'turn-c',
    updatedAt: 7_060,
  });

  const occupancy = store.actors.workerSlotPhysicalNodesAndRunning();
  assert.deepEqual(occupancy.runningWorkers, [
    { id: 'w-queued', projectId: 'proj-a', node: 'neo' },
    { id: 'w-local-active', projectId: 'proj-a', node: 'local' },
    { id: 'w-local-unsupported', projectId: 'proj-b', node: 'local' },
    { id: 'w-neo-starting', projectId: 'proj-b', node: 'neo' },
  ]);
  assert.deepEqual(occupancy.suspendedWorkers, [
    { id: 'w-local-approval', projectId: 'proj-b', node: 'local' },
    { id: 'w-neo-question', projectId: 'proj-a', node: 'neo' },
    { id: 'w-neo-permissions', projectId: 'proj-b', node: 'neo' },
  ]);
});
