import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { z } from 'zod';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  SchemaVersionMismatchError,
  WAITING_SUMMARY_MAX_LENGTH,
  deliverableSchema,
  normalizeLegacyDeliverable,
  uniqueDeliverables,
  type Deliverable,
  type RuntimeHeartbeat,
} from '../domain.js';

export type { RuntimeHeartbeat };

export const SCHEMA_VERSION = 13;

const V5_REQUIRED_TABLES = [
  'runtime_state',
  'diagnostic_rollups',
  'projects',
  'project_issues',
  'project_comments',
  'github_revisions',
  'actors',
  'business_tasks',
  'business_task_events',
  'project_records',
  'action_receipts',
  'actor_pending_requests',
  'actor_completions',
  'actor_thread_history',
  'retired_groups',
  'group_backfill_state',
  'durable_operations',
  'execution_migrations',
  'actor_mailbox',
  'mailbox_attachments',
  'actor_reminders',
  'interrupt_cards',
  'actor_outbox',
  'approval_actions',
  'execution_events',
] as const;

const V8_REQUIRED_TABLES = [
  ...V5_REQUIRED_TABLES,
  'project_decisions',
] as const;

const V9_REQUIRED_TABLES = [
  ...V8_REQUIRED_TABLES,
  'business_task_issues',
  'business_task_dependencies',
] as const;

export const REQUIRED_TABLES = [
  ...V9_REQUIRED_TABLES,
  'project_watch_targets',
  'business_task_watches',
  'project_watch_comments',
] as const;

const V5_REQUIRED_TABLE_SET = new Set<string>(V5_REQUIRED_TABLES);
const V8_REQUIRED_TABLE_SET = new Set<string>(V8_REQUIRED_TABLES);
const V9_REQUIRED_TABLE_SET = new Set<string>(V9_REQUIRED_TABLES);
const REQUIRED_TABLE_SET = new Set<string>(REQUIRED_TABLES);

const V5_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  actors: ['execution_node', 'thread_node'],
  actor_thread_history: ['node'],
  execution_migrations: ['from_node', 'to_node', 'previous_thread_node'],
  execution_events: ['thread_node'],
};

const V6_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...V5_REQUIRED_COLUMNS,
  project_decisions: [
    'id',
    'project_id',
    'coordinator_actor_id',
    'business_task_id',
    'request_id',
    'title',
    'summary',
    'options_json',
    'status',
    'resolution_json',
    'response_idempotency_key',
    'created_at',
    'updated_at',
  ],
};

const V8_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...V6_REQUIRED_COLUMNS,
  actors: [...V6_REQUIRED_COLUMNS.actors!, 'display_title'],
};

const V9_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...V8_REQUIRED_COLUMNS,
  actors: [
    ...V8_REQUIRED_COLUMNS.actors!,
    'superseded_by_actor_id',
    'authorization_json',
    'tool_contract_version',
  ],
  actor_completions: ['superseded_by_actor_id'],
  business_tasks: [
    'goal',
    'declared_status',
    'status_note',
    'closure_outcome',
    'summary',
    'deliverables_json',
    'status_updated_at',
    'status_author_actor_id',
  ],
  business_task_issues: ['project_id', 'business_task_id', 'issue_id', 'created_at'],
  business_task_dependencies: ['business_task_id', 'depends_on_task_id', 'created_at', 'satisfied_at'],
  business_task_events: ['declared_status', 'closure_outcome', 'summary', 'request_id', 'payload_json'],
  project_records: ['kind', 'status'],
};

const V11_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...V9_REQUIRED_COLUMNS,
  business_tasks: [
    ...V9_REQUIRED_COLUMNS.business_tasks!,
    'waiting_category',
    'waiting_summary',
  ],
};

const V12_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...V11_REQUIRED_COLUMNS,
  project_watch_targets: [
    'project_id',
    'repository',
    'repository_norm',
    'number',
    'github_node_id',
    'kind',
    'sync_status',
    'remote_state',
    'url',
    'title',
    'assignees_json',
    'labels_json',
    'updated_at',
    'merged_at',
    'content_hash',
    'revision_seq',
    'comments_hydrated',
    'comments_since',
    'last_synced_at',
    'last_error',
    'created_at',
    'updated_local_at',
  ],
  business_task_watches: [
    'project_id',
    'business_task_id',
    'repository',
    'repository_norm',
    'number',
    'created_at',
  ],
  project_watch_comments: [
    'project_id',
    'repository_norm',
    'number',
    'comment_id',
    'url',
    'author',
    'body',
    'created_at',
    'updated_at',
    'content_hash',
    'revision_seq',
    'observed_at',
  ],
};

const V13_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  ...V12_REQUIRED_COLUMNS,
  actors: [
    ...V12_REQUIRED_COLUMNS.actors!,
    'candidate_nodes_json',
    'queue_priority',
    'queued_at',
  ],
};

function actorsTableDdlV8(tableName: string): string {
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
      AND display_title IS NULL
      AND delegation_prompt IS NULL
      AND dispatched_at IS NULL
      AND dispatch_request_id IS NULL
      AND dispatched_by_actor_id IS NULL
      AND issue_id IS NULL
      AND business_task_id IS NULL
      AND predecessor_actor_id IS NULL
      AND execution_backend IS NULL
      AND execution_model IS NULL
      AND (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'))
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
}

function actorsTableDdlV9(tableName: string): string {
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
  tool_contract_version           INTEGER NOT NULL DEFAULT ${CURRENT_TOOL_CONTRACT_VERSION} CHECK (tool_contract_version >= 1),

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

function actorsTableDdlV13(tableName: string): string {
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
  candidate_nodes_json            TEXT    CHECK (candidate_nodes_json IS NULL OR length(trim(candidate_nodes_json)) > 0),
  queue_priority                  TEXT    NOT NULL DEFAULT 'normal' CHECK (queue_priority IN ('high', 'normal', 'low')),
  queued_at                       INTEGER CHECK (queued_at IS NULL OR queued_at >= 0),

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
  tool_contract_version           INTEGER NOT NULL DEFAULT ${CURRENT_TOOL_CONTRACT_VERSION} CHECK (tool_contract_version >= 1),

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
    role != 'worker'
    OR thread_id IS NULL
    OR (execution_node IS NOT NULL AND execution_node = thread_node)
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
      AND candidate_nodes_json IS NULL
      AND queue_priority = 'normal'
      AND queued_at IS NULL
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
      AND queued_at IS NOT NULL
    )
  )
) STRICT;`;
}

const ACTORS_INDEXES_DDL = `
CREATE UNIQUE INDEX idx_actors_one_coordinator_per_project
  ON actors (project_id)
  WHERE role = 'coordinator';

CREATE UNIQUE INDEX idx_actors_worker_dispatch_unique
  ON actors (project_id, dispatched_by_actor_id, dispatch_request_id)
  WHERE role = 'worker';

CREATE INDEX idx_actors_project_role
  ON actors (project_id, role, updated_at DESC);

CREATE INDEX idx_actors_business_task
  ON actors (business_task_id)
  WHERE business_task_id IS NOT NULL;

CREATE INDEX idx_actors_project_issue
  ON actors (project_id, issue_id)
  WHERE issue_id IS NOT NULL;
`;

function businessTasksTableDdlV9(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  id                      TEXT    PRIMARY KEY,
  project_id              TEXT    NOT NULL REFERENCES projects(id),
  coordinator_actor_id    TEXT    NOT NULL REFERENCES actors(id),
  title                   TEXT    NOT NULL CHECK (length(trim(title)) > 0),
  goal                    TEXT    NOT NULL DEFAULT '',
  source_kind             TEXT    NOT NULL CHECK (source_kind IN ('issue', 'user_input', 'worker_report', 'manual')),
  source_json             TEXT    NOT NULL,
  declared_status         TEXT    NOT NULL DEFAULT 'open' CHECK (declared_status IN ('open', 'waiting', 'blocked', 'closed')),
  status_note             TEXT    NOT NULL DEFAULT '',
  closure_outcome         TEXT    CHECK (closure_outcome IS NULL OR closure_outcome IN ('delivered', 'handed_off', 'not_needed', 'abandoned')),
  summary                 TEXT    NOT NULL DEFAULT '',
  deliverables_json       TEXT    NOT NULL DEFAULT '[]',
  status_updated_at       INTEGER NOT NULL,
  status_author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  CHECK (
    (declared_status = 'closed' AND closure_outcome IS NOT NULL AND length(trim(summary)) > 0)
    OR (declared_status != 'closed' AND closure_outcome IS NULL)
  ),
  CHECK (
    declared_status NOT IN ('waiting', 'blocked') OR length(trim(status_note)) > 0
  )
) STRICT;`;
}

function businessTasksTableDdlV11(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  id                      TEXT    PRIMARY KEY,
  project_id              TEXT    NOT NULL REFERENCES projects(id),
  coordinator_actor_id    TEXT    NOT NULL REFERENCES actors(id),
  title                   TEXT    NOT NULL CHECK (length(trim(title)) > 0),
  goal                    TEXT    NOT NULL DEFAULT '',
  source_kind             TEXT    NOT NULL CHECK (source_kind IN ('issue', 'user_input', 'worker_report', 'manual')),
  source_json             TEXT    NOT NULL,
  declared_status         TEXT    NOT NULL DEFAULT 'open' CHECK (declared_status IN ('open', 'waiting', 'blocked', 'closed')),
  waiting_category        TEXT    CHECK (waiting_category IS NULL OR waiting_category IN ('dependency', 'resource', 'merge_batch', 'external', 'other')),
  waiting_summary         TEXT    NOT NULL DEFAULT '' CHECK (length(waiting_summary) <= ${WAITING_SUMMARY_MAX_LENGTH}),
  status_note             TEXT    NOT NULL DEFAULT '',
  closure_outcome         TEXT    CHECK (closure_outcome IS NULL OR closure_outcome IN ('delivered', 'handed_off', 'not_needed', 'abandoned')),
  summary                 TEXT    NOT NULL DEFAULT '',
  deliverables_json       TEXT    NOT NULL DEFAULT '[]',
  status_updated_at       INTEGER NOT NULL,
  status_author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  version                 INTEGER NOT NULL CHECK (version >= 1),
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  CHECK (
    (declared_status = 'closed' AND closure_outcome IS NOT NULL AND length(trim(summary)) > 0)
    OR (declared_status != 'closed' AND closure_outcome IS NULL)
  ),
  CHECK (
    declared_status != 'blocked' OR length(trim(status_note)) > 0
  ),
  CHECK (
    (declared_status != 'waiting' AND waiting_category IS NULL AND waiting_summary = '')
    OR (
      declared_status = 'waiting'
      AND (
        (waiting_category IS NOT NULL AND length(trim(waiting_summary)) > 0)
        OR (waiting_category IS NULL AND waiting_summary = '' AND length(trim(status_note)) > 0)
      )
    )
  )
) STRICT;`;
}

const BUSINESS_TASKS_INDEXES_DDL = `
CREATE INDEX idx_business_tasks_project
  ON business_tasks (project_id, declared_status, updated_at DESC);
`;

function businessTaskIssuesTableDdl(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  business_task_id TEXT    NOT NULL REFERENCES business_tasks(id) ON DELETE CASCADE,
  issue_id         TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (business_task_id, issue_id),
  FOREIGN KEY (project_id, issue_id) REFERENCES project_issues(project_id, issue_id)
) STRICT;`;
}

const BUSINESS_TASK_ISSUES_INDEXES_DDL = `
CREATE INDEX idx_business_task_issues_issue
  ON business_task_issues (project_id, issue_id);
`;

function businessTaskDependenciesTableDdl(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  business_task_id   TEXT    NOT NULL REFERENCES business_tasks(id) ON DELETE CASCADE,
  depends_on_task_id TEXT    NOT NULL REFERENCES business_tasks(id) ON DELETE CASCADE,
  created_at         INTEGER NOT NULL,
  satisfied_at       INTEGER,
  PRIMARY KEY (business_task_id, depends_on_task_id),
  CHECK (business_task_id != depends_on_task_id)
) STRICT;`;
}

const BUSINESS_TASK_DEPENDENCIES_INDEXES_DDL = `
CREATE INDEX idx_business_task_dependencies_depends_on
  ON business_task_dependencies (depends_on_task_id, satisfied_at);
`;

function businessTaskEventsTableDdlV9(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  business_task_id TEXT    NOT NULL REFERENCES business_tasks(id),
  version          INTEGER NOT NULL CHECK (version >= 1),
  event_kind       TEXT    NOT NULL CHECK (event_kind IN ('created', 'updated', 'assigned', 'closed', 'reopened', 'dependency_resolved')),
  worker_actor_id  TEXT    REFERENCES actors(id),
  declared_status  TEXT    CHECK (declared_status IS NULL OR declared_status IN ('open', 'waiting', 'blocked', 'closed')),
  closure_outcome  TEXT    CHECK (closure_outcome IS NULL OR closure_outcome IN ('delivered', 'handed_off', 'not_needed', 'abandoned')),
  summary          TEXT,
  request_id       TEXT,
  payload_json     TEXT    NOT NULL DEFAULT '{}',
  author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  at               INTEGER NOT NULL,
  PRIMARY KEY (business_task_id, version)
) STRICT;`;
}

function projectRecordsTableDdlV9(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  version          INTEGER NOT NULL CHECK (version >= 1),
  request_id       TEXT    NOT NULL,
  author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  scope_kind       TEXT    NOT NULL CHECK (scope_kind IN ('project', 'coordinator', 'task')),
  scope_actor_id   TEXT    REFERENCES actors(id),
  record_key       TEXT    NOT NULL,
  kind             TEXT    NOT NULL DEFAULT 'note' CHECK (kind IN ('rule', 'note')),
  status           TEXT    NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  text             TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (project_id, version),
  UNIQUE (project_id, author_actor_id, request_id),
  CHECK (
    (scope_kind = 'task' AND scope_actor_id IS NOT NULL)
    OR (scope_kind IN ('project', 'coordinator') AND scope_actor_id IS NULL)
  )
) STRICT;`;
}

const PROJECT_RECORDS_INDEXES_DDL = `
CREATE INDEX idx_project_records_scope
  ON project_records (project_id, scope_kind, scope_actor_id, version);

CREATE INDEX idx_project_records_key
  ON project_records (project_id, scope_kind, scope_actor_id, record_key, version DESC);
`;

function actionReceiptsTableDdlV9(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  project_id      TEXT    NOT NULL REFERENCES projects(id),
  caller_actor_id TEXT    NOT NULL REFERENCES actors(id),
  request_id      TEXT    NOT NULL,
  tool_name       TEXT    NOT NULL CHECK (tool_name IN (
    'project_action',
    'send_agent_message',
    'send_group_message',
    'manage_reminder',
    'project_board',
    'manage_business_task',
    'manage_worker',
    'manage_decision',
    'manage_project_rule'
  )),
  action_name     TEXT,
  fingerprint     TEXT    NOT NULL,
  status          TEXT    NOT NULL CHECK (status IN ('intent', 'committed')),
  result_json     TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  PRIMARY KEY (project_id, caller_actor_id, request_id),
  CHECK (
    (status = 'intent' AND result_json IS NULL)
    OR (status = 'committed' AND result_json IS NOT NULL)
  )
) STRICT;`;
}

function actorCompletionsTableDdlV9(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  operation_id                     TEXT    PRIMARY KEY,
  actor_id                         TEXT    NOT NULL REFERENCES actors(id),
  project_id                       TEXT    NOT NULL REFERENCES projects(id),
  caller_actor_id                  TEXT    NOT NULL REFERENCES actors(id),
  request_id                       TEXT    NOT NULL,
  outcome                          TEXT    NOT NULL CHECK (outcome IN ('delivered', 'superseded', 'terminated')),
  summary                          TEXT    NOT NULL,
  delivery_references_json         TEXT    NOT NULL,
  inbox_watermark_seq              INTEGER NOT NULL CHECK (inbox_watermark_seq >= 0),
  retained_pending_input_ids_json  TEXT    NOT NULL,
  superseded_by_actor_id           TEXT    REFERENCES actors(id),
  completed_at                     INTEGER NOT NULL,
  UNIQUE (actor_id, caller_actor_id, request_id)
) STRICT;`;
}

const ACTOR_COMPLETIONS_INDEXES_DDL = `
CREATE INDEX idx_actor_completions_actor
  ON actor_completions (actor_id, completed_at ASC);
`;

function actorThreadHistoryTableDdl(tableName: string): string {
  return `CREATE TABLE ${tableName} (
  thread_id          TEXT    PRIMARY KEY,
  actor_id           TEXT    NOT NULL REFERENCES actors(id),
  backend            TEXT    NOT NULL CHECK (backend IN ('codex', 'agy')),
  node               TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(node)) > 0),
  session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
  archive_reason     TEXT    NOT NULL CHECK (archive_reason IN ('coordinator_rotation', 'execution_migration')),
  archived_at        INTEGER NOT NULL
) STRICT;`;
}

const ACTOR_THREAD_HISTORY_INDEXES_DDL = `
CREATE INDEX idx_actor_thread_history_actor
  ON actor_thread_history (actor_id, session_generation DESC);
`;

function executionMigrationsTableDdl(tableName: string): string {
  return `CREATE TABLE ${tableName} (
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
) STRICT;`;
}

const EXECUTION_MIGRATIONS_INDEXES_DDL = `
CREATE INDEX idx_execution_migrations_actor
  ON execution_migrations (actor_id, migrated_at ASC);
`;

function executionEventsTableDdl(tableName: string): string {
  return `CREATE TABLE ${tableName} (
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
) STRICT;`;
}

const EXECUTION_EVENTS_INDEXES_DDL = `
CREATE INDEX idx_execution_events_actor_seq
  ON execution_events (actor_id, seq);

CREATE INDEX idx_execution_events_thread_seq
  ON execution_events (thread_id, seq);

CREATE INDEX idx_execution_events_plan_latest
  ON execution_events (actor_id, thread_id, seq DESC)
  WHERE kind = 'plan_update';
`;

export const diagnosticRetentionLimit = 1_000;
const diagnosticReadLimit = 100;
const diagnosticMessageLimit = 8_192;

const userVersionRow = z.object({ user_version: z.number() });
const dataVersionRow = z.object({ data_version: z.number() });
const totalChangesRow = z.object({ count: z.number() });
const tableNameRow = z.object({ name: z.string() });
const columnNameRow = z.object({ name: z.string() });
const diagnosticRow = z.object({ created_at: z.number(), scope: z.string(), message: z.string() });
const runtimeStateRow = z.object({
  pid: z.number(),
  status: z.enum(['running', 'stopped']),
  poll_interval_ms: z.number(),
  started_at: z.number(),
  last_heartbeat_at: z.number(),
});

export interface DiagnosticEntry {
  created_at: number;
  scope: string;
  message: string;
}

const PROJECT_DECISIONS_DDL = `
CREATE TABLE project_decisions (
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

CREATE INDEX idx_project_decisions_project_status
  ON project_decisions (project_id, status, updated_at);

CREATE INDEX idx_project_decisions_coordinator_status
  ON project_decisions (coordinator_actor_id, status, updated_at);

CREATE INDEX idx_project_decisions_business
  ON project_decisions (business_task_id)
  WHERE business_task_id IS NOT NULL;
`;

const WATCH_TABLES_DDL = `
CREATE TABLE project_watch_targets (
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  repository       TEXT    NOT NULL,
  repository_norm  TEXT    NOT NULL,
  number           INTEGER NOT NULL CHECK (number > 0),
  github_node_id   TEXT,
  kind             TEXT    NOT NULL DEFAULT 'unknown' CHECK (kind IN ('unknown', 'issue', 'pull_request')),
  sync_status      TEXT    NOT NULL DEFAULT 'pending' CHECK (sync_status IN ('pending', 'active', 'terminal', 'error')),
  remote_state     TEXT    CHECK (remote_state IS NULL OR remote_state IN ('open', 'draft', 'merged', 'closed')),
  url              TEXT    NOT NULL,
  title            TEXT    NOT NULL DEFAULT '',
  assignees_json   TEXT    NOT NULL DEFAULT '[]',
  labels_json      TEXT    NOT NULL DEFAULT '[]',
  updated_at       TEXT,
  merged_at        TEXT,
  content_hash     TEXT,
  revision_seq     INTEGER NOT NULL DEFAULT 0 CHECK (revision_seq >= 0),
  comments_hydrated INTEGER NOT NULL DEFAULT 0 CHECK (comments_hydrated IN (0, 1)),
  comments_since   TEXT,
  last_synced_at   INTEGER,
  last_error       TEXT,
  created_at       INTEGER NOT NULL,
  updated_local_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, repository_norm, number)
) STRICT;

CREATE INDEX idx_project_watch_targets_sync
  ON project_watch_targets (project_id, sync_status, last_synced_at);

CREATE TABLE business_task_watches (
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  business_task_id TEXT    NOT NULL REFERENCES business_tasks(id) ON DELETE CASCADE,
  repository       TEXT    NOT NULL,
  repository_norm  TEXT    NOT NULL,
  number           INTEGER NOT NULL CHECK (number > 0),
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (business_task_id, repository_norm, number),
  FOREIGN KEY (project_id, repository_norm, number)
    REFERENCES project_watch_targets(project_id, repository_norm, number)
) STRICT;

CREATE INDEX idx_business_task_watches_target
  ON business_task_watches (project_id, repository_norm, number);

CREATE TABLE project_watch_comments (
  project_id      TEXT    NOT NULL REFERENCES projects(id),
  repository_norm TEXT    NOT NULL,
  number          INTEGER NOT NULL CHECK (number > 0),
  comment_id      TEXT    NOT NULL,
  url             TEXT    NOT NULL,
  author          TEXT    NOT NULL,
  body            TEXT    NOT NULL,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL,
  content_hash    TEXT    NOT NULL,
  revision_seq    INTEGER NOT NULL DEFAULT 1 CHECK (revision_seq >= 1),
  observed_at     INTEGER NOT NULL,
  PRIMARY KEY (project_id, comment_id),
  FOREIGN KEY (project_id, repository_norm, number)
    REFERENCES project_watch_targets(project_id, repository_norm, number) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_project_watch_comments_target
  ON project_watch_comments (project_id, repository_norm, number, created_at);
`;

const V9_SCHEMA_DDL = `
CREATE TABLE runtime_state (
  singleton          INTEGER PRIMARY KEY CHECK (singleton = 1),
  pid                INTEGER NOT NULL CHECK (pid > 0),
  status             TEXT    NOT NULL CHECK (status IN ('running', 'stopped')),
  poll_interval_ms   INTEGER NOT NULL CHECK (poll_interval_ms > 0),
  started_at         INTEGER NOT NULL,
  last_heartbeat_at  INTEGER NOT NULL
) STRICT;

CREATE TABLE diagnostic_rollups (
  scope            TEXT    NOT NULL,
  fingerprint      TEXT    NOT NULL,
  first_created_at INTEGER NOT NULL,
  last_created_at  INTEGER NOT NULL,
  count            INTEGER NOT NULL CHECK (count >= 1),
  message          TEXT    NOT NULL,
  PRIMARY KEY (scope, fingerprint)
) STRICT;

CREATE INDEX idx_diagnostic_rollups_recent
  ON diagnostic_rollups (last_created_at DESC);

CREATE TABLE projects (
  id                  TEXT    PRIMARY KEY,
  name                TEXT    NOT NULL,
  canonical_directory TEXT    NOT NULL UNIQUE,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
) STRICT;

CREATE TABLE project_issues (
  project_id      TEXT    NOT NULL REFERENCES projects(id),
  issue_id        TEXT    NOT NULL,
  repository      TEXT    NOT NULL,
  repository_norm TEXT    NOT NULL,
  number          INTEGER NOT NULL CHECK (number > 0),
  url             TEXT    NOT NULL,
  title           TEXT    NOT NULL,
  body            TEXT    NOT NULL,
  state           TEXT    NOT NULL CHECK (state IN ('open', 'closed')),
  assignees_json  TEXT    NOT NULL,
  labels_json     TEXT    NOT NULL,
  native_type     TEXT,
  updated_at      TEXT    NOT NULL,
  is_pull_request INTEGER NOT NULL CHECK (is_pull_request IN (0, 1)),
  match_status    TEXT    NOT NULL CHECK (match_status IN ('tracked', 'filtered')),
  match_reason    TEXT    NOT NULL,
  content_hash    TEXT    NOT NULL,
  revision_seq    INTEGER NOT NULL DEFAULT 0 CHECK (revision_seq >= 0),
  first_seen_at   INTEGER NOT NULL,
  last_seen_at    INTEGER NOT NULL,
  PRIMARY KEY (project_id, issue_id),
  UNIQUE (project_id, repository_norm, number)
) STRICT;

CREATE INDEX idx_project_issues_tracked
  ON project_issues (project_id, match_status, last_seen_at DESC);

CREATE TABLE project_comments (
  project_id   TEXT    NOT NULL,
  comment_id   TEXT    NOT NULL,
  issue_id     TEXT    NOT NULL,
  url          TEXT    NOT NULL,
  author       TEXT    NOT NULL,
  body         TEXT    NOT NULL,
  created_at   TEXT    NOT NULL,
  updated_at   TEXT    NOT NULL,
  content_hash TEXT    NOT NULL,
  revision_seq INTEGER NOT NULL DEFAULT 0 CHECK (revision_seq >= 0),
  observed_at  INTEGER NOT NULL,
  PRIMARY KEY (project_id, comment_id),
  FOREIGN KEY (project_id, issue_id) REFERENCES project_issues(project_id, issue_id)
) STRICT;

CREATE INDEX idx_project_comments_issue
  ON project_comments (project_id, issue_id, created_at);

CREATE TABLE github_revisions (
  event_id      TEXT    PRIMARY KEY,
  project_id    TEXT    NOT NULL REFERENCES projects(id),
  object_kind   TEXT    NOT NULL CHECK (object_kind IN ('issue', 'comment')),
  object_id     TEXT    NOT NULL,
  revision_seq  INTEGER NOT NULL CHECK (revision_seq > 0),
  content_hash  TEXT    NOT NULL,
  snapshot_json TEXT    NOT NULL,
  observed_at   INTEGER NOT NULL,
  UNIQUE (project_id, object_kind, object_id, revision_seq)
) STRICT;

CREATE INDEX idx_github_revisions_object
  ON github_revisions (project_id, object_kind, object_id, revision_seq DESC);

${businessTasksTableDdlV11('business_tasks')}
${BUSINESS_TASKS_INDEXES_DDL}

${businessTaskIssuesTableDdl('business_task_issues')}
${BUSINESS_TASK_ISSUES_INDEXES_DDL}

${businessTaskDependenciesTableDdl('business_task_dependencies')}
${BUSINESS_TASK_DEPENDENCIES_INDEXES_DDL}

${actorsTableDdlV13('actors')}
${ACTORS_INDEXES_DDL}

${businessTaskEventsTableDdlV9('business_task_events')}

${projectRecordsTableDdlV9('project_records')}
${PROJECT_RECORDS_INDEXES_DDL}

${actionReceiptsTableDdlV9('action_receipts')}

CREATE TABLE actor_pending_requests (
  actor_id         TEXT    NOT NULL REFERENCES actors(id),
  connection_epoch TEXT    NOT NULL,
  request_id       TEXT    NOT NULL,
  thread_id        TEXT    NOT NULL,
  turn_id          TEXT    NOT NULL,
  kind             TEXT    NOT NULL CHECK (kind IN ('question', 'approval', 'permissions', 'unsupported')),
  prompt           TEXT    NOT NULL,
  method           TEXT    NOT NULL,
  payload_json     TEXT    NOT NULL,
  is_blocking      INTEGER NOT NULL DEFAULT 1 CHECK (is_blocking IN (0, 1)),
  observed_at      INTEGER NOT NULL,
  PRIMARY KEY (actor_id, connection_epoch, request_id)
) STRICT;

${actorCompletionsTableDdlV9('actor_completions')}
${ACTOR_COMPLETIONS_INDEXES_DDL}

${actorThreadHistoryTableDdl('actor_thread_history')}
${ACTOR_THREAD_HISTORY_INDEXES_DDL}

CREATE TABLE retired_groups (
  actor_id   TEXT    NOT NULL REFERENCES actors(id),
  generation INTEGER NOT NULL CHECK (generation >= 0),
  chat_id    TEXT    NOT NULL,
  retired_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, generation)
) STRICT;

CREATE INDEX idx_retired_groups_chat
  ON retired_groups (chat_id);

CREATE TABLE group_backfill_state (
  actor_id           TEXT    PRIMARY KEY REFERENCES actors(id),
  cursor_ms          INTEGER NOT NULL,
  failure_episode_id TEXT,
  failure_started_at INTEGER,
  failure_count      INTEGER NOT NULL DEFAULT 0 CHECK (failure_count >= 0),
  recovered_count    INTEGER NOT NULL DEFAULT 0 CHECK (recovered_count >= 0)
) STRICT;

CREATE TABLE durable_operations (
  id         TEXT    PRIMARY KEY,
  actor_id   TEXT    NOT NULL REFERENCES actors(id),
  kind       TEXT    NOT NULL,
  status     TEXT    NOT NULL CHECK (status IN ('attempting', 'confirmed', 'uncertain')),
  result     TEXT,
  error      TEXT,
  started_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

${executionMigrationsTableDdl('execution_migrations')}
${EXECUTION_MIGRATIONS_INDEXES_DDL}

CREATE TABLE actor_mailbox (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT    NOT NULL UNIQUE,
  actor_id              TEXT    NOT NULL REFERENCES actors(id),
  provenance_kind       TEXT    NOT NULL CHECK (provenance_kind IN ('user', 'agent_message', 'agent', 'github_issue', 'github_comment', 'reminder', 'recovery')),
  sender_id             TEXT    NOT NULL,
  source_chat_id        TEXT,
  chat_type             TEXT    NOT NULL DEFAULT 'group' CHECK (chat_type IN ('group', 'p2p')),
  from_actor_id         TEXT    REFERENCES actors(id),
  text                  TEXT    NOT NULL,
  reply_to_json         TEXT,
  provenance_json       TEXT    NOT NULL,
  associated_request_id TEXT,
  status                TEXT    NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'uncertain', 'held', 'dropped')),
  error                 TEXT,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_actor_mailbox_actor_seq
  ON actor_mailbox (actor_id, seq);

CREATE INDEX idx_actor_mailbox_actor_status_seq
  ON actor_mailbox (actor_id, status, seq);

CREATE INDEX idx_actor_mailbox_from_actor
  ON actor_mailbox (from_actor_id, seq)
  WHERE from_actor_id IS NOT NULL;

CREATE TABLE mailbox_attachments (
  mailbox_item_id TEXT    NOT NULL REFERENCES actor_mailbox(id) ON DELETE CASCADE,
  ordinal         INTEGER NOT NULL CHECK (ordinal >= 0),
  attachment_key  TEXT    NOT NULL,
  name            TEXT    NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('image', 'file')),
  local_path      TEXT,
  size_bytes      INTEGER CHECK (size_bytes IS NULL OR size_bytes > 0),
  sha256          TEXT,
  downloaded_at   INTEGER,
  PRIMARY KEY (mailbox_item_id, ordinal),
  CHECK (
    (local_path IS NULL AND size_bytes IS NULL AND sha256 IS NULL AND downloaded_at IS NULL)
    OR (local_path IS NOT NULL AND size_bytes IS NOT NULL AND sha256 IS NOT NULL AND downloaded_at IS NOT NULL)
  )
) STRICT;

CREATE INDEX idx_mailbox_attachments_key
  ON mailbox_attachments (mailbox_item_id, attachment_key);

CREATE TABLE actor_reminders (
  id           TEXT    PRIMARY KEY,
  project_id   TEXT    NOT NULL REFERENCES projects(id),
  actor_id     TEXT    NOT NULL REFERENCES actors(id),
  request_id   TEXT    NOT NULL,
  due_at       INTEGER NOT NULL,
  text         TEXT    NOT NULL,
  status       TEXT    NOT NULL CHECK (status IN ('scheduled', 'fired', 'cancelled')),
  created_at   INTEGER NOT NULL,
  fired_at     INTEGER,
  cancelled_at INTEGER,
  UNIQUE (project_id, actor_id, request_id),
  CHECK (
    (status = 'scheduled' AND fired_at IS NULL AND cancelled_at IS NULL)
    OR (status = 'fired' AND fired_at IS NOT NULL AND cancelled_at IS NULL)
    OR (status = 'cancelled' AND cancelled_at IS NOT NULL AND fired_at IS NULL)
  )
) STRICT;

CREATE INDEX idx_actor_reminders_due
  ON actor_reminders (status, due_at, id);

CREATE INDEX idx_actor_reminders_owner
  ON actor_reminders (project_id, actor_id, due_at, id);

CREATE TABLE interrupt_cards (
  id               TEXT    PRIMARY KEY,
  actor_id         TEXT    NOT NULL REFERENCES actors(id),
  request_id       TEXT    NOT NULL,
  connection_epoch TEXT    NOT NULL,
  group_generation INTEGER NOT NULL CHECK (group_generation >= 0),
  thread_id        TEXT    NOT NULL,
  turn_id          TEXT    NOT NULL,
  chat_id          TEXT    NOT NULL,
  owner_id         TEXT    NOT NULL,
  request_json     TEXT    NOT NULL,
  card_id          TEXT,
  message_id       TEXT,
  sequence         INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  uuid             TEXT,
  status           TEXT    NOT NULL CHECK (status IN ('queued', 'pending', 'processing', 'confirmed', 'rejected', 'expired', 'failed', 'uncertain', 'closed')),
  expires_at       INTEGER NOT NULL,
  fingerprint      TEXT    NOT NULL,
  receipt          TEXT,
  last_attempt_at  INTEGER,
  updated_at       INTEGER NOT NULL,
  UNIQUE (actor_id, connection_epoch, request_id, group_generation)
) STRICT;

CREATE INDEX idx_interrupt_cards_request
  ON interrupt_cards (request_id, updated_at DESC);

CREATE TABLE actor_outbox (
  seq                     INTEGER PRIMARY KEY AUTOINCREMENT,
  id                      TEXT    NOT NULL UNIQUE,
  actor_id                TEXT    NOT NULL REFERENCES actors(id),
  kind                    TEXT    NOT NULL CHECK (kind IN ('system_notice', 'explicit_group', 'worker_body', 'worker_working', 'worker_ended', 'approval_card')),
  text                    TEXT    NOT NULL,
  status                  TEXT    NOT NULL CHECK (status IN ('pending', 'sending', 'sent', 'uncertain', 'dropped')),
  error                   TEXT,
  target_chat_id          TEXT,
  target_group_generation INTEGER CHECK (target_group_generation IS NULL OR target_group_generation >= 0),
  project_id              TEXT    REFERENCES projects(id),
  request_id              TEXT,
  feishu_message_id       TEXT,
  worker_turn_key         TEXT,
  interrupt_card_id       TEXT    REFERENCES interrupt_cards(id),
  created_at              INTEGER NOT NULL,
  updated_at              INTEGER NOT NULL,
  CHECK (target_group_generation IS NULL OR target_chat_id IS NOT NULL),
  CHECK (
    (kind = 'approval_card' AND interrupt_card_id IS NOT NULL)
    OR (kind != 'approval_card' AND interrupt_card_id IS NULL)
  ),
  CHECK (
    (kind = 'explicit_group' AND project_id IS NOT NULL AND request_id IS NOT NULL AND target_chat_id IS NOT NULL AND target_group_generation IS NOT NULL)
    OR (kind != 'explicit_group' AND project_id IS NULL AND request_id IS NULL AND feishu_message_id IS NULL)
  ),
  CHECK (
    (kind IN ('worker_body', 'worker_working', 'worker_ended') AND worker_turn_key IS NOT NULL)
    OR (kind NOT IN ('worker_body', 'worker_working', 'worker_ended') AND worker_turn_key IS NULL)
  )
) STRICT;

CREATE INDEX idx_actor_outbox_actor_status_seq
  ON actor_outbox (actor_id, status, seq);

CREATE INDEX idx_actor_outbox_worker_turn
  ON actor_outbox (worker_turn_key, target_chat_id, kind, status)
  WHERE worker_turn_key IS NOT NULL;

CREATE UNIQUE INDEX idx_actor_outbox_worker_ended_unique
  ON actor_outbox (actor_id, worker_turn_key)
  WHERE kind = 'worker_ended';

CREATE TABLE approval_actions (
  id               TEXT    PRIMARY KEY,
  actor_id         TEXT    NOT NULL REFERENCES actors(id),
  thread_id        TEXT    NOT NULL,
  turn_id          TEXT    NOT NULL,
  request_id       TEXT    NOT NULL,
  connection_epoch TEXT    NOT NULL,
  decision         TEXT    NOT NULL CHECK (decision IN ('approve', 'reject')),
  chat_id          TEXT    NOT NULL,
  sender_id        TEXT    NOT NULL,
  card_id          TEXT,
  message_id       TEXT,
  status           TEXT    NOT NULL CHECK (status IN ('pending', 'processing', 'confirmed', 'rejected', 'uncertain')),
  error            TEXT,
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL,
  UNIQUE (actor_id, connection_epoch, request_id)
) STRICT;

CREATE INDEX idx_approval_actions_actor_status
  ON approval_actions (actor_id, status, created_at);

${executionEventsTableDdl('execution_events')}
${EXECUTION_EVENTS_INDEXES_DDL}
${PROJECT_DECISIONS_DDL}
${WATCH_TABLES_DDL}`;

function migrateV4ToV5(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(actorsTableDdlV8('actors__v5'));
      db.exec(`
        INSERT INTO actors__v5 (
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
          execution_backend, execution_model, execution_effort,
          CASE WHEN role = 'worker' THEN 'local' ELSE NULL END,
          chat_id, group_generation, thread_id, thread_backend,
          CASE WHEN thread_id IS NOT NULL THEN 'local' ELSE NULL END,
          turn_id, last_handled_turn_id,
          session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
          delivered_instructions_hash, last_final_summary, completion_state,
          recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
          recovery_last_continuation_seq, created_at, updated_at
        FROM actors;
        DROP TABLE actors;
        ALTER TABLE actors__v5 RENAME TO actors;
      `);
      db.exec(ACTORS_INDEXES_DDL);

      db.exec(actorThreadHistoryTableDdl('actor_thread_history__v5'));
      db.exec(`
        INSERT INTO actor_thread_history__v5 (
          thread_id, actor_id, backend, node, session_generation, archive_reason, archived_at
        )
        SELECT thread_id, actor_id, backend, 'local', session_generation, archive_reason, archived_at
        FROM actor_thread_history;
        DROP TABLE actor_thread_history;
        ALTER TABLE actor_thread_history__v5 RENAME TO actor_thread_history;
      `);
      db.exec(ACTOR_THREAD_HISTORY_INDEXES_DDL);

      db.exec(executionMigrationsTableDdl('execution_migrations__v5'));
      db.exec(`
        INSERT INTO execution_migrations__v5 (
          id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
          from_backend, from_model, from_effort, from_node,
          to_backend, to_model, to_effort, to_node,
          previous_thread_id, previous_thread_backend, previous_thread_node,
          new_generation, migrated_at
        )
        SELECT
          id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
          from_backend, from_model, from_effort,
          CASE WHEN from_backend IS NOT NULL THEN 'local' ELSE NULL END,
          to_backend, to_model, to_effort, 'local',
          previous_thread_id, previous_thread_backend,
          CASE WHEN previous_thread_id IS NOT NULL THEN 'local' ELSE NULL END,
          new_generation, migrated_at
        FROM execution_migrations;
        DROP TABLE execution_migrations;
        ALTER TABLE execution_migrations__v5 RENAME TO execution_migrations;
      `);
      db.exec(EXECUTION_MIGRATIONS_INDEXES_DDL);

      db.exec(executionEventsTableDdl('execution_events__v5'));
      db.exec(`
        INSERT INTO execution_events__v5 (
          actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
          kind, label, text, is_final_answer, created_at
        )
        SELECT
          actor_id, thread_id, thread_backend, 'local', turn_id, item_id, event_key, seq,
          kind, label, text, is_final_answer, created_at
        FROM execution_events;
        DROP TABLE execution_events;
        ALTER TABLE execution_events__v5 RENAME TO execution_events;
      `);
      db.exec(EXECUTION_EVENTS_INDEXES_DDL);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`v4 to v5 migration violated foreign key integrity (${fkViolations.length} issues)`);
      }
      db.exec('PRAGMA user_version = 5');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  }
}

function migrateV5ToV6(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(PROJECT_DECISIONS_DDL);
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`v5 to v6 migration violated foreign key integrity (${fkViolations.length} issues)`);
    }
    db.exec('PRAGMA user_version = 6');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function migrateV6ToV7(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TABLE IF EXISTS execution_events__v7;');
      db.exec(executionEventsTableDdl('execution_events__v7'));
      db.exec(`
        INSERT INTO execution_events__v7 (
          actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
          kind, label, text, is_final_answer, created_at
        )
        SELECT
          actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq,
          kind, label, text, is_final_answer, created_at
        FROM execution_events;
        DROP TABLE execution_events;
        ALTER TABLE execution_events__v7 RENAME TO execution_events;
      `);
      db.exec(EXECUTION_EVENTS_INDEXES_DDL);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`v6 to v7 migration violated foreign key integrity (${fkViolations.length} issues)`);
      }
      db.exec('PRAGMA user_version = 7');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  }
}

function migrateV7ToV8(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DROP TABLE IF EXISTS actors__v8;');
      db.exec(actorsTableDdlV8('actors__v8'));
      db.exec(`
        INSERT INTO actors__v8 (
          id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
          coordinator_prompt, display_title, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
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
          coordinator_prompt, NULL, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
          issue_id, business_task_id, predecessor_actor_id,
          execution_backend, execution_model, execution_effort, execution_node,
          chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
          session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
          delivered_instructions_hash, last_final_summary, completion_state,
          recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
          recovery_last_continuation_seq, created_at, updated_at
        FROM actors;
        DROP TABLE actors;
        ALTER TABLE actors__v8 RENAME TO actors;
      `);
      db.exec(ACTORS_INDEXES_DDL);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`v7 to v8 migration violated foreign key integrity (${fkViolations.length} issues)`);
      }
      db.exec('PRAGMA user_version = 8');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  }
}

const LEGACY_TOOL_CONTRACT_VERSION = 1;
const MIGRATION_RULE_KEY_PATTERN = /^(?:rule|policy|pin):/i;
const MIGRATION_RULE_CONTAINS_POLICY_PATTERN = /policy/i;
const MIGRATION_LEDGER_ARCHIVE_PATTERN = /^batch-|ledger|queue/i;

const v8BusinessSourceKindSchema = z.enum(['issue', 'manual', 'received-goal', 'coordinator-goal']);
type V8BusinessSourceKind = z.infer<typeof v8BusinessSourceKindSchema>;

function migrateBusinessTaskSourceV8ToV9(
  rawSourceKind: string,
  sourceJson: string,
  createdAt: number,
): { sourceKind: 'issue' | 'user_input' | 'worker_report' | 'manual'; sourceJson: string; goal: string; issueId: string | null } {
  const sourceKind: V8BusinessSourceKind = v8BusinessSourceKindSchema.parse(rawSourceKind);
  const parsed = JSON.parse(sourceJson) as Record<string, unknown>;
  switch (sourceKind) {
    case 'issue': {
      const issueId = typeof parsed.issueId === 'string' && parsed.issueId.trim().length > 0 ? parsed.issueId : null;
      return { sourceKind: 'issue', sourceJson, goal: '', issueId };
    }
    case 'manual': {
      const migrated: Record<string, unknown> = {
        kind: 'user_input',
        messageId: parsed.messageId,
        chatId: parsed.chatId,
        senderId: parsed.senderId,
        text: typeof parsed.text === 'string' ? parsed.text.slice(0, 131_072) : '',
        ...(parsed.attachments !== undefined ? { attachments: parsed.attachments } : {}),
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : createdAt,
      };
      return { sourceKind: 'user_input', sourceJson: JSON.stringify(migrated), goal: '', issueId: null };
    }
    case 'received-goal': {
      const migrated = {
        kind: 'worker_report',
        coordinatorTaskId: parsed.coordinatorTaskId,
        inputId: parsed.inputId,
        fromTaskId: parsed.fromTaskId,
        text: typeof parsed.text === 'string' ? parsed.text : '',
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : createdAt,
      };
      return { sourceKind: 'worker_report', sourceJson: JSON.stringify(migrated), goal: '', issueId: null };
    }
    case 'coordinator-goal': {
      const goal = typeof parsed.text === 'string' ? parsed.text.slice(0, 131_072) : '';
      const migrated = {
        kind: 'manual',
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : createdAt,
      };
      return { sourceKind: 'manual', sourceJson: JSON.stringify(migrated), goal, issueId: null };
    }
    default: {
      const exhaustive: never = sourceKind;
      return exhaustive;
    }
  }
}

function migrateBusinessTasksTableV8ToV9(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS business_tasks__v9;');
  db.exec(businessTasksTableDdlV9('business_tasks__v9'));

  const oldTasks = db.prepare(`
    SELECT
      id, project_id, coordinator_actor_id, title, source_kind, source_json,
      lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
      version, created_at, updated_at
    FROM business_tasks
    ORDER BY created_at ASC, rowid ASC
  `).all() as Array<{
    id: string;
    project_id: string;
    coordinator_actor_id: string;
    title: string;
    source_kind: string;
    source_json: string;
    lifecycle_kind: 'active' | 'historical';
    lifecycle_outcome: 'delivered' | 'terminated' | null;
    lifecycle_summary: string;
    lifecycle_at: number;
    lifecycle_author_actor_id: string;
    version: number;
    created_at: number;
    updated_at: number;
  }>;

  const insertTaskV9 = db.prepare(`
    INSERT INTO business_tasks__v9 (
      id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
      declared_status, status_note, closure_outcome, summary, deliverables_json,
      status_updated_at, status_author_actor_id, version, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, '[]', ?, ?, ?, ?, ?)
  `);

  const issueLinks: Array<{ projectId: string; businessTaskId: string; issueId: string; createdAt: number }> = [];

  for (const row of oldTasks) {
    const converted = migrateBusinessTaskSourceV8ToV9(row.source_kind, row.source_json, row.created_at);
    const title = row.title.trim().slice(0, 200) || '未命名任务';
    const isClosed = row.lifecycle_kind === 'historical';
    const declaredStatus = isClosed ? 'closed' : 'open';
    const closureOutcome = isClosed
      ? (row.lifecycle_outcome === 'delivered' ? 'delivered' : 'abandoned')
      : null;
    const rawSummary = row.lifecycle_summary ?? '';
    const summary = isClosed
      ? (rawSummary.trim().length > 0 ? rawSummary.slice(0, 16_384) : '历史归档')
      : (rawSummary.trim() === 'Registered by coordinator' ? '' : rawSummary.slice(0, 16_384));

    insertTaskV9.run(
      row.id,
      row.project_id,
      row.coordinator_actor_id,
      title,
      converted.goal,
      converted.sourceKind,
      converted.sourceJson,
      declaredStatus,
      closureOutcome,
      summary,
      row.lifecycle_at,
      row.lifecycle_author_actor_id,
      row.version,
      row.created_at,
      row.updated_at,
    );

    if (converted.issueId !== null) {
      issueLinks.push({
        projectId: row.project_id,
        businessTaskId: row.id,
        issueId: converted.issueId,
        createdAt: row.created_at,
      });
    }
  }

  db.exec(`
    DROP TABLE business_tasks;
    ALTER TABLE business_tasks__v9 RENAME TO business_tasks;
  `);
  db.exec(BUSINESS_TASKS_INDEXES_DDL);

  db.exec('DROP TABLE IF EXISTS business_task_issues;');
  db.exec(businessTaskIssuesTableDdl('business_task_issues'));
  db.exec(BUSINESS_TASK_ISSUES_INDEXES_DDL);

  const hasProjectIssue = db.prepare('SELECT 1 FROM project_issues WHERE project_id = ? AND issue_id = ? LIMIT 1');
  const insertTaskIssue = db.prepare(`
    INSERT OR IGNORE INTO business_task_issues (project_id, business_task_id, issue_id, created_at)
    VALUES (?, ?, ?, ?)
  `);
  for (const link of issueLinks) {
    if (hasProjectIssue.get(link.projectId, link.issueId) !== undefined) {
      insertTaskIssue.run(link.projectId, link.businessTaskId, link.issueId, link.createdAt);
    }
  }

  db.exec('DROP TABLE IF EXISTS business_task_dependencies;');
  db.exec(businessTaskDependenciesTableDdl('business_task_dependencies'));
  db.exec(BUSINESS_TASK_DEPENDENCIES_INDEXES_DDL);
}

function migrateBusinessTaskEventsV8ToV9(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS business_task_events__v9;');
  db.exec(businessTaskEventsTableDdlV9('business_task_events__v9'));
  db.exec(`
    INSERT INTO business_task_events__v9 (
      business_task_id, version, event_kind, worker_actor_id,
      declared_status, closure_outcome, summary, request_id, payload_json,
      author_actor_id, at
    )
    SELECT
      business_task_id,
      version,
      CASE
        WHEN event_kind = 'created' THEN 'created'
        WHEN event_kind = 'assigned' THEN 'assigned'
        WHEN event_kind = 'lifecycle' AND lifecycle_kind = 'historical' THEN 'closed'
        ELSE 'reopened'
      END,
      worker_actor_id,
      CASE
        WHEN event_kind = 'created' THEN 'open'
        WHEN event_kind = 'assigned' THEN NULL
        WHEN event_kind = 'lifecycle' AND lifecycle_kind = 'historical' THEN 'closed'
        ELSE 'open'
      END,
      CASE
        WHEN event_kind = 'lifecycle' AND lifecycle_kind = 'historical' THEN
          CASE WHEN lifecycle_outcome = 'delivered' THEN 'delivered' ELSE 'abandoned' END
        ELSE NULL
      END,
      CASE
        WHEN event_kind = 'lifecycle' THEN lifecycle_summary
        ELSE NULL
      END,
      NULL,
      '{}',
      author_actor_id,
      at
    FROM business_task_events;
    DROP TABLE business_task_events;
    ALTER TABLE business_task_events__v9 RENAME TO business_task_events;
  `);
}

function migrateActorsAndCompletionsV8ToV9(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS actors__v9;');
  db.exec(actorsTableDdlV9('actors__v9'));
  db.exec(`
    INSERT INTO actors__v9 (
      id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
      coordinator_prompt, display_title, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      issue_id, business_task_id, predecessor_actor_id, superseded_by_actor_id, authorization_json,
      execution_backend, execution_model, execution_effort, execution_node,
      chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
      session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
      delivered_instructions_hash, last_final_summary, tool_contract_version, completion_state,
      recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
      recovery_last_continuation_seq, created_at, updated_at
    )
    SELECT
      id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
      coordinator_prompt, display_title, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      issue_id, business_task_id, predecessor_actor_id, NULL, NULL,
      execution_backend, execution_model, execution_effort, execution_node,
      chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
      session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
      delivered_instructions_hash, last_final_summary,
      CASE WHEN thread_id IS NOT NULL THEN ${LEGACY_TOOL_CONTRACT_VERSION} ELSE ${CURRENT_TOOL_CONTRACT_VERSION} END,
      CASE WHEN completion_state = 'open' THEN 'active' ELSE completion_state END,
      recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
      recovery_last_continuation_seq, created_at, updated_at
    FROM actors;
    DROP TABLE actors;
    ALTER TABLE actors__v9 RENAME TO actors;
  `);
  db.exec(ACTORS_INDEXES_DDL);

  db.exec('DROP TABLE IF EXISTS actor_completions__v9;');
  db.exec(actorCompletionsTableDdlV9('actor_completions__v9'));
  db.exec(`
    INSERT INTO actor_completions__v9 (
      operation_id, actor_id, project_id, caller_actor_id, request_id,
      outcome, summary, delivery_references_json, inbox_watermark_seq,
      retained_pending_input_ids_json, superseded_by_actor_id, completed_at
    )
    SELECT
      operation_id, actor_id, project_id, caller_actor_id, request_id,
      outcome, summary, delivery_references_json, inbox_watermark_seq,
      retained_pending_input_ids_json, NULL, completed_at
    FROM actor_completions;
    DROP TABLE actor_completions;
    ALTER TABLE actor_completions__v9 RENAME TO actor_completions;
  `);
  db.exec(ACTOR_COMPLETIONS_INDEXES_DDL);
}

function repairTornWorkersUnderClosedTasksV9(db: DatabaseSync): void {
  const tornWorkers = db.prepare(`
    SELECT
      a.id AS actor_id,
      a.project_id AS project_id,
      bt.coordinator_actor_id AS coordinator_actor_id,
      bt.status_updated_at AS closed_at
    FROM actors a
    JOIN business_tasks bt ON bt.id = a.business_task_id
    WHERE a.role = 'worker'
      AND a.completion_state = 'active'
      AND bt.declared_status = 'closed'
  `).all() as Array<{
    actor_id: string;
    project_id: string;
    coordinator_actor_id: string;
    closed_at: number;
  }>;

  const latestCompletionStmt = db.prepare(
    'SELECT outcome, superseded_by_actor_id FROM actor_completions WHERE actor_id = ? ORDER BY completed_at DESC, rowid DESC LIMIT 1',
  );
  const restoreWorkerStateStmt = db.prepare(
    'UPDATE actors SET completion_state = ?, superseded_by_actor_id = ? WHERE id = ?',
  );
  const insertSyntheticCompletionStmt = db.prepare(`
    INSERT INTO actor_completions (
      operation_id, actor_id, project_id, caller_actor_id, request_id,
      outcome, summary, delivery_references_json, inbox_watermark_seq,
      retained_pending_input_ids_json, superseded_by_actor_id, completed_at
    ) VALUES (?, ?, ?, ?, ?, 'terminated', '随已归档业务任务迁移补齐收口', '[]', 0, '[]', NULL, ?)
  `);

  for (const worker of tornWorkers) {
    const latest = latestCompletionStmt.get(worker.actor_id) as
      | { outcome: 'delivered' | 'superseded' | 'terminated'; superseded_by_actor_id: string | null }
      | undefined;
    if (latest) {
      restoreWorkerStateStmt.run(
        latest.outcome,
        latest.outcome === 'superseded' ? latest.superseded_by_actor_id : null,
        worker.actor_id,
      );
    } else {
      const opId = `migration-v9:${worker.actor_id}`;
      restoreWorkerStateStmt.run('terminated', null, worker.actor_id);
      insertSyntheticCompletionStmt.run(
        opId,
        worker.actor_id,
        worker.project_id,
        worker.coordinator_actor_id,
        opId,
        worker.closed_at,
      );
    }
  }
}

function rotateIdleCoordinatorsForV9Contract(db: DatabaseSync, now: number): void {
  const coordinatorsWithLegacyThread = db.prepare(`
    SELECT id, thread_id, thread_backend, thread_node, lifecycle_status, execution_status, session_generation
    FROM actors
    WHERE role = 'coordinator' AND thread_id IS NOT NULL
  `).all() as Array<{
    id: string;
    thread_id: string;
    thread_backend: 'codex' | 'agy';
    thread_node: string;
    lifecycle_status: string;
    execution_status: string;
    session_generation: number;
  }>;

  const hasPendingReqStmt = db.prepare('SELECT 1 FROM actor_pending_requests WHERE actor_id = ? LIMIT 1');
  const hasBusyApprovalStmt = db.prepare(
    "SELECT 1 FROM approval_actions WHERE actor_id = ? AND status IN ('pending', 'processing', 'uncertain') LIMIT 1",
  );
  const hasBusyMailboxStmt = db.prepare(
    "SELECT 1 FROM actor_mailbox WHERE actor_id = ? AND status IN ('delivering', 'uncertain') LIMIT 1",
  );
  const archiveThreadStmt = db.prepare(`
    INSERT OR IGNORE INTO actor_thread_history (
      thread_id, actor_id, backend, node, session_generation, archive_reason, archived_at
    ) VALUES (?, ?, ?, ?, ?, 'coordinator_rotation', ?)
  `);
  const rotateCoordinatorStmt = db.prepare(`
    UPDATE actors SET
      thread_id = NULL,
      thread_backend = NULL,
      thread_node = NULL,
      turn_id = NULL,
      last_handled_turn_id = NULL,
      delivered_instructions_hash = NULL,
      session_generation = ?,
      last_rotated_generation = ?,
      session_turn_count = 0,
      last_counted_turn_id = NULL,
      execution_status = 'completed',
      tool_contract_version = ${CURRENT_TOOL_CONTRACT_VERSION},
      updated_at = ?
    WHERE id = ?
  `);

  const canRotateImmediately = (coordinator: typeof coordinatorsWithLegacyThread[number]): boolean =>
    coordinator.lifecycle_status !== 'running'
    && coordinator.execution_status !== 'running'
    && hasPendingReqStmt.get(coordinator.id) === undefined
    && hasBusyApprovalStmt.get(coordinator.id) === undefined
    && hasBusyMailboxStmt.get(coordinator.id) === undefined;

  for (const coordinator of coordinatorsWithLegacyThread) {
    if (!canRotateImmediately(coordinator)) {
      continue;
    }
    const nextGen = coordinator.session_generation + 1;
    archiveThreadStmt.run(
      coordinator.thread_id,
      coordinator.id,
      coordinator.thread_backend,
      coordinator.thread_node,
      coordinator.session_generation,
      now,
    );
    rotateCoordinatorStmt.run(nextGen, nextGen, now, coordinator.id);
  }
}

function migrateProjectRecordsV8ToV9(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS project_records__v9;');
  db.exec(projectRecordsTableDdlV9('project_records__v9'));
  db.exec(`
    INSERT INTO project_records__v9 (
      project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id,
      record_key, kind, status, text, created_at
    )
    SELECT
      project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id,
      record_key, 'note', 'active', text, created_at
    FROM project_records;
  `);

  const recordGroups = db.prepare(`
    SELECT project_id, scope_kind, scope_actor_id, record_key, MAX(version) AS max_version
    FROM project_records__v9
    GROUP BY project_id, scope_kind, scope_actor_id, record_key
  `).all() as Array<{
    project_id: string;
    scope_kind: 'project' | 'coordinator' | 'task';
    scope_actor_id: string | null;
    record_key: string;
    max_version: number;
  }>;

  const markGroupAsRuleStmt = db.prepare(`
    UPDATE project_records__v9
    SET kind = 'rule'
    WHERE project_id = ?
      AND scope_kind = ?
      AND scope_actor_id IS ?
      AND record_key = ?
  `);
  const archiveLatestLedgerStmt = db.prepare(`
    UPDATE project_records__v9
    SET status = 'archived'
    WHERE project_id = ?
      AND version = ?
  `);

  for (const group of recordGroups) {
    const isRule = MIGRATION_RULE_KEY_PATTERN.test(group.record_key)
      || MIGRATION_RULE_CONTAINS_POLICY_PATTERN.test(group.record_key);
    if (isRule) {
      markGroupAsRuleStmt.run(group.project_id, group.scope_kind, group.scope_actor_id, group.record_key);
    } else if (MIGRATION_LEDGER_ARCHIVE_PATTERN.test(group.record_key)) {
      archiveLatestLedgerStmt.run(group.project_id, group.max_version);
    }
  }

  db.exec(`
    DROP TABLE project_records;
    ALTER TABLE project_records__v9 RENAME TO project_records;
  `);
  db.exec(PROJECT_RECORDS_INDEXES_DDL);
}

function migrateActionReceiptsV8ToV9(db: DatabaseSync): void {
  db.exec('DROP TABLE IF EXISTS action_receipts__v9;');
  db.exec(actionReceiptsTableDdlV9('action_receipts__v9'));
  db.exec(`
    INSERT INTO action_receipts__v9 (
      project_id, caller_actor_id, request_id, tool_name, action_name,
      fingerprint, status, result_json, created_at, updated_at
    )
    SELECT
      project_id, caller_actor_id, request_id, tool_name, action_name,
      fingerprint, status, result_json, created_at, updated_at
    FROM action_receipts;
    DROP TABLE action_receipts;
    ALTER TABLE action_receipts__v9 RENAME TO action_receipts;
  `);
}

function migrateV8ToV9(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      migrateBusinessTasksTableV8ToV9(db);
      migrateBusinessTaskEventsV8ToV9(db);
      migrateActorsAndCompletionsV8ToV9(db);
      repairTornWorkersUnderClosedTasksV9(db);
      rotateIdleCoordinatorsForV9Contract(db, now);
      migrateProjectRecordsV8ToV9(db);
      migrateActionReceiptsV8ToV9(db);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`v8 to v9 migration violated foreign key integrity (${fkViolations.length} issues)`);
      }
      db.exec('PRAGMA user_version = 9');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  }
}

function normalizeDeliverableJsonArray(rawJson: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return '[]';
  }
  if (!Array.isArray(parsed)) return '[]';
  const normalized: Deliverable[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string') {
      if (entry.trim().length > 0) {
        normalized.push(normalizeLegacyDeliverable(entry));
      }
      continue;
    }
    const check = deliverableSchema.safeParse(entry);
    if (check.success) {
      normalized.push(check.data);
    }
  }
  return JSON.stringify(uniqueDeliverables(normalized));
}

function migrateV9ToV10(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const taskRows = db.prepare('SELECT id, deliverables_json FROM business_tasks').all() as Array<{
      id: string;
      deliverables_json: string;
    }>;
    const updateTask = db.prepare('UPDATE business_tasks SET deliverables_json = ? WHERE id = ?');
    for (const row of taskRows) {
      const nextJson = normalizeDeliverableJsonArray(row.deliverables_json);
      if (nextJson !== row.deliverables_json) {
        updateTask.run(nextJson, row.id);
      }
    }

    const compRows = db.prepare('SELECT operation_id, delivery_references_json FROM actor_completions').all() as Array<{
      operation_id: string;
      delivery_references_json: string;
    }>;
    const updateComp = db.prepare('UPDATE actor_completions SET delivery_references_json = ? WHERE operation_id = ?');
    for (const row of compRows) {
      const nextJson = normalizeDeliverableJsonArray(row.delivery_references_json);
      if (nextJson !== row.delivery_references_json) {
        updateComp.run(nextJson, row.operation_id);
      }
    }

    rotateIdleCoordinatorsForV9Contract(db, Date.now());
    db.exec('PRAGMA user_version = 10');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function migrateV10ToV11(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      db.exec('DROP TABLE IF EXISTS business_tasks__v11;');
      db.exec(businessTasksTableDdlV11('business_tasks__v11'));
      db.exec(`
        INSERT INTO business_tasks__v11 (
          id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
          declared_status, waiting_category, waiting_summary, status_note, closure_outcome,
          summary, deliverables_json, status_updated_at, status_author_actor_id,
          version, created_at, updated_at
        )
        SELECT
          id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
          declared_status, NULL, '', status_note, closure_outcome,
          summary, deliverables_json, status_updated_at, status_author_actor_id,
          version, created_at, updated_at
        FROM business_tasks;
        DROP TABLE business_tasks;
        ALTER TABLE business_tasks__v11 RENAME TO business_tasks;
      `);
      db.exec(BUSINESS_TASKS_INDEXES_DDL);

      rotateIdleCoordinatorsForV9Contract(db, now);
      db.prepare(`
        UPDATE actors
        SET tool_contract_version = ${CURRENT_TOOL_CONTRACT_VERSION}, updated_at = ?
        WHERE role = 'coordinator'
          AND thread_id IS NULL
          AND tool_contract_version < ${CURRENT_TOOL_CONTRACT_VERSION}
      `).run(now);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`v10 to v11 migration violated foreign key integrity (${fkViolations.length} issues)`);
      }
      db.exec('PRAGMA user_version = 11');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  }
}

function migrateV11ToV12(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const now = Date.now();
    db.exec(WATCH_TABLES_DDL);

    rotateIdleCoordinatorsForV9Contract(db, now);
    db.prepare(`
      UPDATE actors
      SET tool_contract_version = ${CURRENT_TOOL_CONTRACT_VERSION}, updated_at = ?
      WHERE role = 'coordinator'
        AND thread_id IS NULL
        AND tool_contract_version < ${CURRENT_TOOL_CONTRACT_VERSION}
    `).run(now);

    const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`v11 to v12 migration violated foreign key integrity (${fkViolations.length} issues)`);
    }
    db.exec('PRAGMA user_version = 12');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

function migrateV12ToV13(db: DatabaseSync): void {
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE');
    try {
      const now = Date.now();
      db.exec('DROP TABLE IF EXISTS actors__v13;');
      db.exec(actorsTableDdlV13('actors__v13'));
      db.exec(`
        INSERT INTO actors__v13 (
          id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
          coordinator_prompt, display_title, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
          issue_id, business_task_id, predecessor_actor_id, superseded_by_actor_id, authorization_json,
          execution_backend, execution_model, execution_effort, execution_node,
          candidate_nodes_json, queue_priority, queued_at,
          chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
          session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
          delivered_instructions_hash, last_final_summary, tool_contract_version, completion_state,
          recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
          recovery_last_continuation_seq, created_at, updated_at
        )
        SELECT
          id, project_id, source_id, role, context_directory, skill_path, lifecycle_status, execution_status, reason,
          coordinator_prompt, display_title, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
          issue_id, business_task_id, predecessor_actor_id, superseded_by_actor_id, authorization_json,
          execution_backend, execution_model, execution_effort,
          CASE WHEN role = 'worker' AND thread_id IS NOT NULL THEN thread_node ELSE execution_node END,
          NULL,
          'normal',
          CASE WHEN role = 'worker' THEN MAX(0, dispatched_at) ELSE NULL END,
          chat_id, group_generation, thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
          session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
          delivered_instructions_hash, last_final_summary, tool_contract_version, completion_state,
          recovery_attempts, recovery_next_attempt_at, recovery_last_error, recovery_interrupted_turn_id,
          recovery_last_continuation_seq, created_at, updated_at
        FROM actors;
        DROP TABLE actors;
        ALTER TABLE actors__v13 RENAME TO actors;
      `);
      db.exec(ACTORS_INDEXES_DDL);

      rotateIdleCoordinatorsForV9Contract(db, now);
      db.prepare(`
        UPDATE actors
        SET tool_contract_version = ${CURRENT_TOOL_CONTRACT_VERSION}, updated_at = ?
        WHERE role = 'coordinator'
          AND thread_id IS NULL
          AND tool_contract_version < ${CURRENT_TOOL_CONTRACT_VERSION}
      `).run(now);

      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error(`v12 to v13 migration violated foreign key integrity (${fkViolations.length} issues)`);
      }
      db.exec('PRAGMA user_version = 13');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  } finally {
    try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
  }
}

export class ControlPlaneDatabase {
  private readonly db: DatabaseSync | null;
  private readonly lock: DatabaseSync | null;
  readonly readOnly: boolean;
  private readonly statements = new Map<string, StatementSync>();
  private readonly rollbackListeners = new Set<() => void>();
  private transactionDepth = 0;
  private savepointSeq = 0;
  private heartbeatRowChanges = 0;
  private lastBusinessMutationVersion = 0;
  private closed = false;

  constructor(readonly dataDir: string, options: { readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly ?? false;
    const dbPath = join(dataDir, 'tasks.sqlite');
    if (this.readOnly && !existsSync(dbPath)) {
      this.lock = null;
      this.db = null;
      return;
    }
    if (!this.readOnly) {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }
    this.lock = this.readOnly ? null : new DatabaseSync(join(dataDir, 'owner.sqlite'));
    if (this.lock) {
      try {
        this.lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
      } catch {
        this.lock.close();
        throw new Error('已有 Agent Loop 进程使用此数据目录');
      }
    }
    let opened: DatabaseSync | null = null;
    try {
      opened = new DatabaseSync(dbPath, { readOnly: this.readOnly });
      if (!this.readOnly) {
        opened.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
      } else {
        opened.exec('PRAGMA busy_timeout=5000;');
      }
      this.initializeOrVerifySchema(opened);
      this.db = opened;
    } catch (error) {
      try { opened?.close(); } catch {}
      this.releaseLock();
      throw error;
    }
  }

  private releaseLock(): void {
    if (!this.lock) return;
    try { this.lock.exec('ROLLBACK'); } catch {}
    try { this.lock.close(); } catch {}
  }

  private assertV8TableConstraints(db: DatabaseSync, version: number): void {
    const eventsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='execution_events'").get() as { sql?: unknown } | undefined;
    if (typeof eventsTable?.sql !== 'string' || !eventsTable.sql.includes("'plan_update'")) {
      throw new SchemaVersionMismatchError(
        `Corrupted or incompatible v${version} database schema in ${this.dataDir} (execution_events CHECK constraint missing 'plan_update'). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
    const actorsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get() as { sql?: unknown } | undefined;
    if (typeof actorsTable?.sql !== 'string' || /AND\s+execution_effort\s+IS\s+NULL\b/i.test(actorsTable.sql)) {
      throw new SchemaVersionMismatchError(
        `Corrupted or incompatible v${version} database schema in ${this.dataDir} (actors CHECK constraint forbids coordinator execution_effort). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private assertV11TableConstraints(db: DatabaseSync, version: number): void {
    const actorsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get() as { sql?: unknown } | undefined;
    if (typeof actorsTable?.sql !== 'string' || !actorsTable.sql.includes("'superseded'")) {
      throw new SchemaVersionMismatchError(
        `Corrupted or incompatible v${version} database schema in ${this.dataDir} (actors CHECK constraint missing 'superseded'). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
    const receiptsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='action_receipts'").get() as { sql?: unknown } | undefined;
    if (typeof receiptsTable?.sql !== 'string' || !receiptsTable.sql.includes("'manage_business_task'")) {
      throw new SchemaVersionMismatchError(
        `Corrupted or incompatible v${version} database schema in ${this.dataDir} (action_receipts CHECK constraint missing v9 tool names). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
    const businessTasksTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='business_tasks'").get() as { sql?: unknown } | undefined;
    if (typeof businessTasksTable?.sql !== 'string' || !businessTasksTable.sql.includes("'merge_batch'")) {
      throw new SchemaVersionMismatchError(
        `Corrupted or incompatible v${version} database schema in ${this.dataDir} (business_tasks CHECK constraint missing v11 waiting_category). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private initializeOrVerifySchema(db: DatabaseSync): void {
    const version = userVersionRow.parse(db.prepare('PRAGMA user_version').get()).user_version;
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map(row => tableNameRow.parse(row).name);

    if (version === 0 && tables.length === 0) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} is uninitialized (found user_version=0, expected ${SCHEMA_VERSION}).`,
          0,
          SCHEMA_VERSION,
        );
      }
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(V9_SCHEMA_DDL);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      return;
    }

    if (version === SCHEMA_VERSION) {
      this.assertRequiredTables(tables, version, REQUIRED_TABLES, REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V13_REQUIRED_COLUMNS);
      this.assertV8TableConstraints(db, version);
      this.assertV11TableConstraints(db, version);
      const actorsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get() as { sql?: unknown } | undefined;
      if (
        typeof actorsTable?.sql !== 'string'
        || !actorsTable.sql.includes('execution_node = thread_node')
        || !actorsTable.sql.includes('queue_priority')
      ) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v${version} database schema in ${this.dataDir} (actors CHECK constraint missing v13 placement/queue invariants). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      return;
    }

    if (version === 12) {
      this.assertRequiredTables(tables, version, REQUIRED_TABLES, REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V12_REQUIRED_COLUMNS);
      this.assertV8TableConstraints(db, version);
      this.assertV11TableConstraints(db, version);
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v12; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      migrateV12ToV13(db);
      return;
    }

    if (version === 11) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v11; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V9_REQUIRED_TABLES, V9_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V11_REQUIRED_COLUMNS);
      this.assertV8TableConstraints(db, version);
      this.assertV11TableConstraints(db, version);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 10) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v10; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V9_REQUIRED_TABLES, V9_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V9_REQUIRED_COLUMNS);
      this.assertV8TableConstraints(db, version);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 9) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v9; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V9_REQUIRED_TABLES, V9_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V9_REQUIRED_COLUMNS);
      this.assertV8TableConstraints(db, version);
      migrateV9ToV10(db);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 8) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v8; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V8_REQUIRED_TABLES, V8_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V8_REQUIRED_COLUMNS);
      this.assertV8TableConstraints(db, version);
      migrateV8ToV9(db);
      migrateV9ToV10(db);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 7) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v7; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V8_REQUIRED_TABLES, V8_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V6_REQUIRED_COLUMNS);
      const eventsTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='execution_events'").get() as { sql?: unknown } | undefined;
      if (typeof eventsTable?.sql !== 'string' || !eventsTable.sql.includes("'plan_update'")) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v${version} database schema in ${this.dataDir} (execution_events CHECK constraint missing 'plan_update'). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      migrateV7ToV8(db);
      migrateV8ToV9(db);
      migrateV9ToV10(db);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 6) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v6; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V8_REQUIRED_TABLES, V8_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V6_REQUIRED_COLUMNS);
      migrateV6ToV7(db);
      migrateV7ToV8(db);
      migrateV8ToV9(db);
      migrateV9ToV10(db);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 5) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v5; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V5_REQUIRED_TABLES, V5_REQUIRED_TABLE_SET);
      this.assertRequiredColumns(db, version, V5_REQUIRED_COLUMNS);
      migrateV5ToV6(db);
      migrateV6ToV7(db);
      migrateV7ToV8(db);
      migrateV8ToV9(db);
      migrateV9ToV10(db);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    if (version === 4) {
      if (this.readOnly) {
        throw new SchemaVersionMismatchError(
          `Database at ${this.dataDir} uses schema v4; start Agent Loop read-write once to upgrade it to v${SCHEMA_VERSION}.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.assertRequiredTables(tables, version, V5_REQUIRED_TABLES, V5_REQUIRED_TABLE_SET);
      migrateV4ToV5(db);
      migrateV5ToV6(db);
      migrateV6ToV7(db);
      migrateV7ToV8(db);
      migrateV8ToV9(db);
      migrateV9ToV10(db);
      migrateV10ToV11(db);
      migrateV11ToV12(db);
      migrateV12ToV13(db);
      return;
    }

    throw new SchemaVersionMismatchError(
      `Unsupported database schema in ${this.dataDir} (found user_version=${version}, expected ${SCHEMA_VERSION}). Only v4, v5, v6, v7, v8, v9, v10, v11, and v12 databases upgrade automatically. Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
      version,
      SCHEMA_VERSION,
    );
  }

  private assertRequiredTables(
    tables: readonly string[],
    version: number,
    expectedTables: readonly string[],
    expectedTableSet: ReadonlySet<string>,
  ): void {
    const missing = expectedTables.filter(name => !tables.includes(name));
    const extra = tables.filter(name => !expectedTableSet.has(name));
    if (missing.length === 0 && extra.length === 0) return;
    throw new SchemaVersionMismatchError(
      `Corrupted or incompatible v${version} database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
      version,
      SCHEMA_VERSION,
    );
  }

  private assertRequiredColumns(
    db: DatabaseSync,
    version: number,
    expectedColumns: Readonly<Record<string, readonly string[]>>,
  ): void {
    const missing: string[] = [];
    for (const [table, requiredColumns] of Object.entries(expectedColumns)) {
      const present = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => columnNameRow.parse(row).name));
      for (const column of requiredColumns) {
        if (!present.has(column)) missing.push(`${table}.${column}`);
      }
    }
    if (missing.length === 0) return;
    throw new SchemaVersionMismatchError(
      `Corrupted or incompatible v${version} database schema in ${this.dataDir} (missing columns: ${missing.join(', ')}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
      version,
      SCHEMA_VERSION,
    );
  }

  isAvailable(): boolean {
    return this.db !== null && !this.closed;
  }

  private requireDb(): DatabaseSync {
    if (!this.db || this.closed) {
      throw new Error(`Database is unavailable at ${this.dataDir}`);
    }
    return this.db;
  }

  prepare(sql: string): StatementSync {
    const db = this.requireDb();
    const cached = this.statements.get(sql);
    if (cached) return cached;
    const statement = db.prepare(sql);
    if (this.statements.size >= 256) this.statements.clear();
    this.statements.set(sql, statement);
    return statement;
  }

  onRollback(listener: () => void): () => void {
    this.rollbackListeners.add(listener);
    return () => this.rollbackListeners.delete(listener);
  }

  private notifyRollback(): void {
    for (const listener of this.rollbackListeners) {
      listener();
    }
  }

  transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    if (this.transactionDepth > 0) {
      const sp = `sp_${++this.savepointSeq}`;
      db.exec(`SAVEPOINT ${sp}`);
      this.transactionDepth++;
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        this.transactionDepth--;
        return result;
      } catch (error) {
        this.transactionDepth--;
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          db.exec(`RELEASE SAVEPOINT ${sp}`);
        } finally {
          this.notifyRollback();
        }
        throw error;
      }
    }
    db.exec('BEGIN IMMEDIATE');
    this.transactionDepth = 1;
    try {
      const result = fn();
      db.exec('COMMIT');
      this.transactionDepth = 0;
      return result;
    } catch (error) {
      this.transactionDepth = 0;
      try {
        db.exec('ROLLBACK');
      } finally {
        this.notifyRollback();
      }
      throw error;
    }
  }

  dataVersion(): number {
    if (!this.db || this.closed) return 0;
    return dataVersionRow.parse(this.prepare('PRAGMA data_version').get()).data_version;
  }

  private totalChanges(): number {
    if (!this.db || this.closed) return 0;
    return totalChangesRow.parse(this.prepare('SELECT total_changes() AS count').get()).count;
  }

  businessMutationVersion(): number {
    if (!this.db || this.closed) return this.lastBusinessMutationVersion;
    this.lastBusinessMutationVersion = this.totalChanges() - this.heartbeatRowChanges;
    return this.lastBusinessMutationVersion;
  }

  saveHeartbeat(status: 'running' | 'stopped', intervalMs: number): void {
    const before = this.totalChanges();
    try {
      const now = Date.now();
      this.prepare(`
        INSERT INTO runtime_state (singleton, pid, status, poll_interval_ms, started_at, last_heartbeat_at)
        VALUES (1, ?, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET
          pid = excluded.pid,
          status = excluded.status,
          poll_interval_ms = excluded.poll_interval_ms,
          last_heartbeat_at = excluded.last_heartbeat_at
      `).run(process.pid, status, intervalMs, now, now);
    } finally {
      const after = this.totalChanges();
      this.heartbeatRowChanges += Math.max(0, after - before);
    }
  }

  heartbeat(): RuntimeHeartbeat | null {
    if (!this.isAvailable()) return null;
    const row = this.prepare('SELECT pid, status, poll_interval_ms, started_at, last_heartbeat_at FROM runtime_state WHERE singleton = 1').get();
    if (!row) return null;
    const parsed = runtimeStateRow.parse(row);
    return {
      pid: parsed.pid,
      status: parsed.status,
      intervalMs: parsed.poll_interval_ms,
      startedAt: parsed.started_at,
      lastSeenAt: parsed.last_heartbeat_at,
    };
  }

  recordDiagnostic(scope: string, message: string): void {
    const createdAt = Date.now();
    const bounded = message.length <= diagnosticMessageLimit ? message : message.slice(0, diagnosticMessageLimit) + '\n…';
    const fingerprint = createHash('sha256').update(`${scope}\u0000${bounded}`).digest('hex');
    this.prepare(`
      INSERT INTO diagnostic_rollups (scope, fingerprint, first_created_at, last_created_at, count, message)
      VALUES (?, ?, ?, ?, 1, ?)
      ON CONFLICT(scope, fingerprint) DO UPDATE SET
        last_created_at = excluded.last_created_at,
        count = diagnostic_rollups.count + 1,
        message = excluded.message
    `).run(scope, fingerprint, createdAt, createdAt, bounded);
    this.prepare(`
      DELETE FROM diagnostic_rollups
      WHERE rowid NOT IN (SELECT rowid FROM diagnostic_rollups ORDER BY last_created_at DESC LIMIT ?)
    `).run(diagnosticRetentionLimit);
  }

  diagnostics(): DiagnosticEntry[] {
    if (!this.isAvailable()) return [];
    return this.prepare('SELECT last_created_at AS created_at, scope, message FROM diagnostic_rollups ORDER BY last_created_at DESC LIMIT ?')
      .all(diagnosticReadLimit)
      .map(row => diagnosticRow.parse(row));
  }

  close(): void {
    if (this.db && !this.closed) {
      try {
        this.lastBusinessMutationVersion = this.totalChanges() - this.heartbeatRowChanges;
      } catch {}
      this.closed = true;
    }
    this.statements.clear();
    this.db?.close();
    this.releaseLock();
  }
}
