import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { z } from 'zod';
import { SchemaVersionMismatchError } from '../domain.js';
import { sanitizeSecretText } from '../security.js';

export const SCHEMA_VERSION = 12;

export const REQUIRED_V4_TABLES = [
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

export const REQUIRED_V5_TABLES = [
  ...REQUIRED_V4_TABLES,
  'project_status_surfaces',
] as const;

export const REQUIRED_V6_TABLES = [
  ...REQUIRED_V5_TABLES,
  'decision_interrupts',
  'decision_deliveries',
] as const;

export const REQUIRED_V7_TABLES = REQUIRED_V6_TABLES;
export const REQUIRED_V8_TABLES = REQUIRED_V7_TABLES;
export const REQUIRED_V9_TABLES = REQUIRED_V8_TABLES;
export const REQUIRED_V10_TABLES = REQUIRED_V9_TABLES;
export const REQUIRED_V11_TABLES = REQUIRED_V10_TABLES;
export const REQUIRED_V12_TABLES = REQUIRED_V11_TABLES;

const REQUIRED_V4_TABLE_SET = new Set<string>(REQUIRED_V4_TABLES);
const REQUIRED_V5_TABLE_SET = new Set<string>(REQUIRED_V5_TABLES);
const REQUIRED_V6_TABLE_SET = new Set<string>(REQUIRED_V6_TABLES);
const REQUIRED_V7_TABLE_SET = new Set<string>(REQUIRED_V7_TABLES);
const REQUIRED_V8_TABLE_SET = new Set<string>(REQUIRED_V8_TABLES);
const REQUIRED_V9_TABLE_SET = new Set<string>(REQUIRED_V9_TABLES);
const REQUIRED_V10_TABLE_SET = new Set<string>(REQUIRED_V10_TABLES);
const REQUIRED_V11_TABLE_SET = new Set<string>(REQUIRED_V11_TABLES);
const REQUIRED_V12_TABLE_SET = new Set<string>(REQUIRED_V12_TABLES);
const REQUIRED_V6_BUSINESS_TASK_COLUMNS = ['trust_level', 'trust_source', 'trust_updated_at'] as const;
const REQUIRED_V7_DECISION_COLUMNS = ['escalation_reason', 'brief_json'] as const;
const REQUIRED_V8_BUSINESS_TASK_COLUMNS = ['delivery_state', 'delivery_state_at'] as const;
const REQUIRED_V8_ACTOR_COMPLETION_COLUMNS = ['delivery_ready'] as const;
const REQUIRED_V9_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  actors: ['execution_node', 'thread_node'],
  actor_thread_history: ['node'],
  execution_migrations: ['from_node', 'to_node', 'previous_thread_node'],
  execution_events: ['thread_node'],
};
const REQUIRED_V10_RECORD_COLUMNS = ['pinned', 'archived'] as const;
const REQUIRED_V11_ACTOR_COLUMNS = ['display_title'] as const;
const REQUIRED_V12_ACTOR_COLUMNS = ['access_mode', 'dispatch_context_json'] as const;

export const diagnosticRetentionLimit = 1_000;
const diagnosticReadLimit = 100;
const diagnosticMessageLimit = 8_192;

const userVersionRow = z.object({ user_version: z.number() });
const dataVersionRow = z.object({ data_version: z.number() });
const tableNameRow = z.object({ name: z.string() });
const tableInfoRow = z.object({ name: z.string() });
const tableSqlRow = z.object({ sql: z.string().nullable() });
const seqRow = z.object({ seq: z.number() });
const diagnosticRow = z.object({ created_at: z.number(), scope: z.string(), message: z.string() });
const runtimeStateRow = z.object({
  pid: z.number(),
  status: z.enum(['running', 'stopped']),
  poll_interval_ms: z.number(),
  started_at: z.number(),
  last_heartbeat_at: z.number(),
});

export interface RuntimeHeartbeat {
  pid: number;
  status: 'running' | 'stopped';
  intervalMs: number;
  startedAt: number;
  lastSeenAt: number;
}

export interface DiagnosticEntry {
  created_at: number;
  scope: string;
  message: string;
}

const V4_CORE_PREFIX_DDL = `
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

CREATE INDEX idx_project_issues_tracked_order
  ON project_issues (project_id, match_status, first_seen_at ASC);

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
`;

function businessTasksDdl(includeTrustColumns: boolean, includeDeliveryColumns = false): string {
  const trustColumns = includeTrustColumns
    ? `,
  trust_level                TEXT    NOT NULL DEFAULT 'supervised' CHECK (trust_level IN ('auto', 'supervised', 'manual')),
  trust_source               TEXT    NOT NULL DEFAULT 'project_default' CHECK (trust_source IN ('project_default', 'manual_override')),
  trust_updated_at           INTEGER`
    : '';
  const deliveryColumns = includeDeliveryColumns
    ? `,
  delivery_state             TEXT    NOT NULL DEFAULT 'none' CHECK (delivery_state IN ('none', 'queued', 'dispatched')),
  delivery_state_at          INTEGER`
    : '';
  const deliveryCheck = includeDeliveryColumns
    ? `,
  CHECK (lifecycle_kind = 'active' OR delivery_state = 'none')`
    : '';
  return `
CREATE TABLE business_tasks (
  id                         TEXT    PRIMARY KEY,
  project_id                 TEXT    NOT NULL REFERENCES projects(id),
  coordinator_actor_id       TEXT    NOT NULL REFERENCES actors(id),
  title                      TEXT    NOT NULL,
  source_kind                TEXT    NOT NULL CHECK (source_kind IN ('issue', 'manual', 'received-goal', 'coordinator-goal')),
  source_identity            TEXT    NOT NULL,
  source_json                TEXT    NOT NULL,
  lifecycle_kind             TEXT    NOT NULL CHECK (lifecycle_kind IN ('active', 'historical')),
  lifecycle_outcome          TEXT    CHECK (lifecycle_outcome IS NULL OR lifecycle_outcome IN ('delivered', 'terminated')),
  lifecycle_summary          TEXT    NOT NULL,
  lifecycle_at               INTEGER NOT NULL,
  lifecycle_author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  version                    INTEGER NOT NULL CHECK (version >= 1),
  created_at                 INTEGER NOT NULL,
  updated_at                 INTEGER NOT NULL${trustColumns}${deliveryColumns},
  UNIQUE (project_id, source_identity),
  CHECK (
    (lifecycle_kind = 'active' AND lifecycle_outcome IS NULL)
    OR (lifecycle_kind = 'historical' AND lifecycle_outcome IS NOT NULL)
  )${deliveryCheck}
) STRICT;

CREATE INDEX idx_business_tasks_project
  ON business_tasks (project_id, lifecycle_kind, updated_at DESC);`;
}

function actorsTableDdl(
  tableName: string,
  includeNodeColumns: boolean,
  includeV11Columns = false,
  includeV12Columns = false,
): string {
  const executionNodeCol = includeNodeColumns
    ? `
  execution_node                  TEXT    CHECK (execution_node IS NULL OR length(trim(execution_node)) > 0),`
    : '';
  const threadNodeCol = includeNodeColumns
    ? `
  thread_node                     TEXT    CHECK (thread_node IS NULL OR length(trim(thread_node)) > 0),`
    : '';
  const displayTitleCol = includeV11Columns
    ? `
  display_title                   TEXT    CHECK (display_title IS NULL OR length(trim(display_title)) > 0),`
    : '';
  const v12Columns = includeV12Columns
    ? `
  access_mode                     TEXT    CHECK (access_mode IS NULL OR access_mode IN ('read-write', 'read-only')),
  dispatch_context_json           TEXT,`
    : '';
  const threadCheck = includeNodeColumns
    ? `  CHECK (
    (thread_id IS NULL AND thread_backend IS NULL AND thread_node IS NULL)
    OR (thread_id IS NOT NULL AND thread_backend IS NOT NULL AND thread_node IS NOT NULL)
  ),`
    : `  CHECK (
    (thread_id IS NULL AND thread_backend IS NULL)
    OR (thread_id IS NOT NULL AND thread_backend IS NOT NULL)
  ),`;
  const coordinatorNodeCheck = includeNodeColumns ? '\n      AND execution_node IS NULL' : '';
  const workerNodeCheck = includeNodeColumns ? '\n      AND execution_node IS NOT NULL' : '';
  const coordinatorEffortCheck = includeV11Columns
    ? "AND (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh'))"
    : 'AND execution_effort IS NULL';
  const coordinatorTitleCheck = includeV11Columns ? '\n      AND display_title IS NULL' : '';
  const coordinatorV12Check = includeV12Columns
    ? '\n      AND access_mode IS NULL\n      AND dispatch_context_json IS NULL'
    : '';
  return `
CREATE TABLE ${tableName} (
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

  delegation_prompt               TEXT,${displayTitleCol}
  dispatched_at                   INTEGER,
  dispatch_request_id             TEXT,
  dispatched_by_actor_id          TEXT    REFERENCES actors(id),
  issue_id                        TEXT,
  business_task_id                TEXT    REFERENCES business_tasks(id),
  predecessor_actor_id            TEXT    REFERENCES actors(id),
  execution_backend               TEXT    CHECK (execution_backend IS NULL OR execution_backend IN ('codex', 'agy')),
  execution_model                 TEXT,
  execution_effort                TEXT    CHECK (execution_effort IS NULL OR execution_effort IN ('default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh')),${executionNodeCol}${v12Columns}

  chat_id                         TEXT    UNIQUE,
  group_generation                INTEGER NOT NULL DEFAULT 0 CHECK (group_generation >= 0),

  thread_id                       TEXT    UNIQUE,
  thread_backend                  TEXT    CHECK (thread_backend IS NULL OR thread_backend IN ('codex', 'agy')),${threadNodeCol}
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
${threadCheck}
  CHECK (
    (
      role = 'coordinator'
      AND coordinator_prompt IS NOT NULL AND length(trim(coordinator_prompt)) > 0
      AND delegation_prompt IS NULL${coordinatorTitleCheck}
      AND dispatched_at IS NULL
      AND dispatch_request_id IS NULL
      AND dispatched_by_actor_id IS NULL
      AND issue_id IS NULL
      AND business_task_id IS NULL
      AND predecessor_actor_id IS NULL
      AND execution_backend IS NULL
      AND execution_model IS NULL
      ${coordinatorEffortCheck}${coordinatorNodeCheck}${coordinatorV12Check}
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
      AND execution_effort IS NOT NULL${workerNodeCheck}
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

CREATE INDEX idx_actors_created_at
  ON actors (created_at ASC);

CREATE INDEX idx_actors_membership_cover
  ON actors (project_id, created_at ASC, id, role, issue_id);`;

const PERFORMANCE_INDEXES_DDL = `
CREATE INDEX IF NOT EXISTS idx_actors_created_at
  ON actors (created_at ASC);

CREATE INDEX IF NOT EXISTS idx_actors_membership_cover
  ON actors (project_id, created_at ASC, id, role, issue_id);

CREATE INDEX IF NOT EXISTS idx_project_issues_tracked_order
  ON project_issues (project_id, match_status, first_seen_at ASC);`;

function projectRecordsDdl(includeSlotColumns: boolean): string {
  const slotColumns = includeSlotColumns
    ? `,
  pinned           INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  archived         INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1))`
    : '';
  const slotCheck = includeSlotColumns
    ? `,
  CHECK (NOT (pinned = 1 AND archived = 1))`
    : '';
  return `
CREATE TABLE project_records (
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  version          INTEGER NOT NULL CHECK (version >= 1),
  request_id       TEXT    NOT NULL,
  author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  scope_kind       TEXT    NOT NULL CHECK (scope_kind IN ('project', 'coordinator', 'task')),
  scope_actor_id   TEXT    REFERENCES actors(id),
  record_key       TEXT    NOT NULL,
  text             TEXT    NOT NULL,
  created_at       INTEGER NOT NULL${slotColumns},
  PRIMARY KEY (project_id, version),
  UNIQUE (project_id, author_actor_id, request_id),
  CHECK (
    (scope_kind = 'task' AND scope_actor_id IS NOT NULL)
    OR (scope_kind IN ('project', 'coordinator') AND scope_actor_id IS NULL)
  )${slotCheck}
) STRICT;

CREATE INDEX idx_project_records_scope
  ON project_records (project_id, scope_kind, scope_actor_id, version);`;
}

const V4_CORE_MID_POST_ACTORS_BEFORE_RECORDS_DDL = `
CREATE TABLE business_task_events (
  business_task_id   TEXT    NOT NULL REFERENCES business_tasks(id),
  version            INTEGER NOT NULL CHECK (version >= 1),
  event_kind         TEXT    NOT NULL CHECK (event_kind IN ('created', 'assigned', 'lifecycle')),
  worker_actor_id    TEXT    REFERENCES actors(id),
  lifecycle_kind     TEXT    CHECK (lifecycle_kind IS NULL OR lifecycle_kind IN ('active', 'historical')),
  lifecycle_outcome  TEXT    CHECK (lifecycle_outcome IS NULL OR lifecycle_outcome IN ('delivered', 'terminated')),
  lifecycle_summary  TEXT,
  author_actor_id    TEXT    NOT NULL REFERENCES actors(id),
  at                 INTEGER NOT NULL,
  PRIMARY KEY (business_task_id, version)
) STRICT;`;

const V4_CORE_MID_POST_RECORDS_DDL = `
CREATE TABLE action_receipts (
  project_id      TEXT    NOT NULL REFERENCES projects(id),
  caller_actor_id TEXT    NOT NULL REFERENCES actors(id),
  request_id      TEXT    NOT NULL,
  tool_name       TEXT    NOT NULL CHECK (tool_name IN ('project_action', 'send_agent_message', 'send_group_message')),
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
) STRICT;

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
`;

function actorCompletionsDdl(includeDeliveryReady: boolean): string {
  const deliveryReadyColumn = includeDeliveryReady
    ? `,
  delivery_ready                   INTEGER NOT NULL DEFAULT 0 CHECK (delivery_ready IN (0, 1))`
    : '';
  const deliveryReadyCheck = includeDeliveryReady
    ? `,
  CHECK (outcome = 'delivered' OR delivery_ready = 0)`
    : '';
  return `
CREATE TABLE actor_completions (
  operation_id                     TEXT    PRIMARY KEY,
  actor_id                         TEXT    NOT NULL REFERENCES actors(id),
  project_id                       TEXT    NOT NULL REFERENCES projects(id),
  caller_actor_id                  TEXT    NOT NULL REFERENCES actors(id),
  request_id                       TEXT    NOT NULL,
  outcome                          TEXT    NOT NULL CHECK (outcome IN ('delivered', 'terminated')),
  summary                          TEXT    NOT NULL,
  delivery_references_json         TEXT    NOT NULL,
  inbox_watermark_seq              INTEGER NOT NULL CHECK (inbox_watermark_seq >= 0),
  retained_pending_input_ids_json  TEXT    NOT NULL,
  completed_at                     INTEGER NOT NULL${deliveryReadyColumn},
  UNIQUE (actor_id, caller_actor_id, request_id)${deliveryReadyCheck}
) STRICT;

CREATE INDEX idx_actor_completions_actor
  ON actor_completions (actor_id, completed_at ASC);`;
}

function actorThreadHistoryTableDdl(tableName: string, includeNodeColumns: boolean): string {
  const nodeCol = includeNodeColumns
    ? `
  node               TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(node)) > 0),`
    : '';
  return `
CREATE TABLE ${tableName} (
  thread_id          TEXT    PRIMARY KEY,
  actor_id           TEXT    NOT NULL REFERENCES actors(id),
  backend            TEXT    NOT NULL CHECK (backend IN ('codex', 'agy')),${nodeCol}
  session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
  archive_reason     TEXT    NOT NULL CHECK (archive_reason IN ('coordinator_rotation', 'execution_migration')),
  archived_at        INTEGER NOT NULL
) STRICT;`;
}

const ACTOR_THREAD_HISTORY_INDEXES_DDL = `
CREATE INDEX idx_actor_thread_history_actor
  ON actor_thread_history (actor_id, session_generation DESC);`;

const V4_CORE_BETWEEN_HISTORY_AND_MIGRATIONS_DDL = `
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
) STRICT;`;

function executionMigrationsTableDdl(tableName: string, includeNodeColumns: boolean): string {
  const fromNodeCol = includeNodeColumns
    ? `
  from_node               TEXT    CHECK (from_node IS NULL OR length(trim(from_node)) > 0),`
    : '';
  const toNodeCol = includeNodeColumns
    ? `
  to_node                 TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(to_node)) > 0),`
    : '';
  const prevThreadNodeCol = includeNodeColumns
    ? `
  previous_thread_node    TEXT    CHECK (previous_thread_node IS NULL OR length(trim(previous_thread_node)) > 0),`
    : '';
  return `
CREATE TABLE ${tableName} (
  id                      TEXT    PRIMARY KEY,
  actor_id                TEXT    NOT NULL REFERENCES actors(id),
  request_id              TEXT    NOT NULL,
  fingerprint             TEXT    NOT NULL,
  operator_actor          TEXT    NOT NULL,
  reason                  TEXT,
  force_offline_abandon   INTEGER NOT NULL DEFAULT 0 CHECK (force_offline_abandon IN (0, 1)),
  from_backend            TEXT    CHECK (from_backend IS NULL OR from_backend IN ('codex', 'agy')),
  from_model              TEXT,
  from_effort             TEXT,${fromNodeCol}
  to_backend              TEXT    NOT NULL CHECK (to_backend IN ('codex', 'agy')),
  to_model                TEXT    NOT NULL,
  to_effort               TEXT    NOT NULL,${toNodeCol}
  previous_thread_id      TEXT,
  previous_thread_backend TEXT,${prevThreadNodeCol}
  new_generation          INTEGER NOT NULL CHECK (new_generation > 0),
  migrated_at             INTEGER NOT NULL,
  UNIQUE (actor_id, request_id)
) STRICT;`;
}

const EXECUTION_MIGRATIONS_INDEXES_DDL = `
CREATE INDEX idx_execution_migrations_actor
  ON execution_migrations (actor_id, migrated_at ASC);`;

const ACTOR_MAILBOX_COLUMNS = 'seq, id, actor_id, provenance_kind, sender_id, source_chat_id, chat_type, from_actor_id, text, reply_to_json, provenance_json, associated_request_id, status, error, created_at, updated_at';

function actorMailboxTableDdl(tableName: string, includeDecisionResolution: boolean): string {
  const provenanceKinds = includeDecisionResolution
    ? "'user', 'decision_resolution', 'agent_message', 'agent', 'github_issue', 'github_comment', 'reminder', 'recovery'"
    : "'user', 'agent_message', 'agent', 'github_issue', 'github_comment', 'reminder', 'recovery'";
  return `
CREATE TABLE ${tableName} (
  seq                   INTEGER PRIMARY KEY AUTOINCREMENT,
  id                    TEXT    NOT NULL UNIQUE,
  actor_id              TEXT    NOT NULL REFERENCES actors(id),
  provenance_kind       TEXT    NOT NULL CHECK (provenance_kind IN (${provenanceKinds})),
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
) STRICT;`;
}

const ACTOR_MAILBOX_INDEXES_DDL = `
CREATE INDEX idx_actor_mailbox_actor_seq
  ON actor_mailbox (actor_id, seq);

CREATE INDEX idx_actor_mailbox_actor_status_seq
  ON actor_mailbox (actor_id, status, seq);

CREATE INDEX idx_actor_mailbox_from_actor
  ON actor_mailbox (from_actor_id, seq)
  WHERE from_actor_id IS NOT NULL;`;

const V4_CORE_SUFFIX_DDL = `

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
`;

function executionEventsTableDdl(tableName: string, includeNodeColumns: boolean, includePlanUpdate = false): string {
  const threadNodeCol = includeNodeColumns
    ? `
  thread_node     TEXT    NOT NULL DEFAULT 'local' CHECK (length(trim(thread_node)) > 0),`
    : '';
  const planKind = includePlanUpdate ? ", 'plan_update'" : '';
  return `
CREATE TABLE ${tableName} (
  actor_id        TEXT    NOT NULL REFERENCES actors(id),
  thread_id       TEXT    NOT NULL,
  thread_backend  TEXT    NOT NULL CHECK (thread_backend IN ('codex', 'agy')),${threadNodeCol}
  turn_id         TEXT,
  item_id         TEXT,
  event_key       TEXT    NOT NULL,
  seq             INTEGER NOT NULL,
  kind            TEXT    NOT NULL CHECK (kind IN ('agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status'${planKind}, 'error')),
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
  ON execution_events (thread_id, seq);`;

const EXECUTION_EVENTS_PLAN_INDEX_DDL = `
CREATE INDEX idx_execution_events_plan_latest
  ON execution_events (actor_id, thread_id, seq DESC)
  WHERE kind = 'plan_update';`;

function buildBaseSchemaDdl(options: {
  includeTrustColumns: boolean;
  includeDecisionResolutionProvenance: boolean;
  includeDeliveryColumns?: boolean;
  includeNodeColumns?: boolean;
  includeRecordSlotColumns?: boolean;
  includeV11Columns?: boolean;
  includeV12Columns?: boolean;
}): string {
  const includeDelivery = options.includeDeliveryColumns ?? false;
  const includeNode = options.includeNodeColumns ?? false;
  const includeRecordSlots = options.includeRecordSlotColumns ?? false;
  const includeV11 = options.includeV11Columns ?? false;
  const includeV12 = options.includeV12Columns ?? false;
  return [
    V4_CORE_PREFIX_DDL,
    businessTasksDdl(options.includeTrustColumns, includeDelivery),
    actorsTableDdl('actors', includeNode, includeV11, includeV12),
    ACTORS_INDEXES_DDL,
    V4_CORE_MID_POST_ACTORS_BEFORE_RECORDS_DDL,
    projectRecordsDdl(includeRecordSlots),
    V4_CORE_MID_POST_RECORDS_DDL,
    actorCompletionsDdl(includeDelivery),
    actorThreadHistoryTableDdl('actor_thread_history', includeNode),
    ACTOR_THREAD_HISTORY_INDEXES_DDL,
    V4_CORE_BETWEEN_HISTORY_AND_MIGRATIONS_DDL,
    executionMigrationsTableDdl('execution_migrations', includeNode),
    EXECUTION_MIGRATIONS_INDEXES_DDL,
    actorMailboxTableDdl('actor_mailbox', options.includeDecisionResolutionProvenance),
    ACTOR_MAILBOX_INDEXES_DDL,
    V4_CORE_SUFFIX_DDL,
    executionEventsTableDdl('execution_events', includeNode, includeV11),
    EXECUTION_EVENTS_INDEXES_DDL,
    ...(includeV11 ? [EXECUTION_EVENTS_PLAN_INDEX_DDL] : []),
  ].join('\n');
}

export const V4_SCHEMA_DDL = buildBaseSchemaDdl({
  includeTrustColumns: false,
  includeDecisionResolutionProvenance: false,
});

const STATUS_SURFACE_DDL = `
CREATE TABLE project_status_surfaces (
  project_id           TEXT    PRIMARY KEY REFERENCES projects(id),
  chat_id              TEXT    NOT NULL,
  group_generation     INTEGER NOT NULL CHECK (group_generation >= 0),
  card_id              TEXT,
  message_id           TEXT,
  card_created_at      INTEGER,
  card_expires_at      INTEGER,
  sequence             INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  last_digest          TEXT,
  last_urgency_tier    TEXT    CHECK (last_urgency_tier IS NULL OR last_urgency_tier IN ('urgent', 'active', 'pending', 'idle')),
  last_synced_at       INTEGER,
  pinned_message_id    TEXT,
  state                TEXT    NOT NULL CHECK (state IN ('provisioning', 'active', 'rotating', 'degraded')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  next_retry_at        INTEGER,
  last_error           TEXT,
  updated_at           INTEGER NOT NULL,
  CHECK (
    (card_id IS NULL AND message_id IS NULL AND card_created_at IS NULL AND card_expires_at IS NULL)
    OR (card_id IS NOT NULL AND message_id IS NOT NULL AND card_created_at IS NOT NULL AND card_expires_at IS NOT NULL)
  )
) STRICT;
`;

export const V5_SCHEMA_DDL = `${V4_SCHEMA_DDL}\n${STATUS_SURFACE_DDL}`;

export const V5_TO_V6_BUSINESS_TASK_ALTER_DDL = `
ALTER TABLE business_tasks ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'supervised' CHECK (trust_level IN ('auto', 'supervised', 'manual'));
ALTER TABLE business_tasks ADD COLUMN trust_source TEXT NOT NULL DEFAULT 'project_default' CHECK (trust_source IN ('project_default', 'manual_override'));
ALTER TABLE business_tasks ADD COLUMN trust_updated_at INTEGER;
`;

function buildDecisionDdl(includeStructuredColumns: boolean): string {
  const structuredColumns = includeStructuredColumns
    ? `,
  escalation_reason TEXT,
  brief_json        TEXT`
    : '';
  return `
CREATE TABLE decision_interrupts (
  id                TEXT    PRIMARY KEY,
  project_id        TEXT    NOT NULL REFERENCES projects(id),
  business_task_id  TEXT    NOT NULL REFERENCES business_tasks(id),
  coordinator_id    TEXT    NOT NULL REFERENCES actors(id),
  kind              TEXT    NOT NULL CHECK (kind IN ('review', 'question')),
  review_stage      TEXT    CHECK (review_stage IS NULL OR review_stage IN ('plan', 'merge', 'scope', 'other')),
  title             TEXT    NOT NULL,
  summary           TEXT    NOT NULL,
  recommendation    TEXT    NOT NULL,
  options_json      TEXT    NOT NULL DEFAULT '[]',
  artifacts_json    TEXT    NOT NULL DEFAULT '[]'${structuredColumns},
  request_id        TEXT    NOT NULL,
  version           INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status            TEXT    NOT NULL CHECK (status IN ('open', 'resolved', 'superseded', 'cancelled')),
  superseded_by_id  TEXT    REFERENCES decision_interrupts(id),
  resolution_action TEXT    CHECK (resolution_action IS NULL OR resolution_action IN ('approve', 'approve_with_edits', 'reject', 'answer')),
  resolution_option TEXT,
  resolution_note   TEXT,
  resolved_channel  TEXT,
  resolved_actor    TEXT,
  resolved_ref      TEXT,
  resolved_at       INTEGER,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE (project_id, coordinator_id, request_id)
) STRICT;

CREATE UNIQUE INDEX idx_decision_interrupts_one_open_per_task
  ON decision_interrupts (business_task_id)
  WHERE status = 'open';

CREATE INDEX idx_decision_interrupts_project_status
  ON decision_interrupts (project_id, status, updated_at DESC);

CREATE TABLE decision_deliveries (
  decision_id          TEXT    NOT NULL REFERENCES decision_interrupts(id),
  channel              TEXT    NOT NULL,
  target_key           TEXT    NOT NULL,
  external_card_id     TEXT,
  external_message_id  TEXT,
  sequence             INTEGER NOT NULL DEFAULT 0 CHECK (sequence >= 0),
  state                TEXT    NOT NULL CHECK (state IN ('pending', 'sent', 'closing', 'closed', 'failed')),
  consecutive_failures INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
  next_retry_at        INTEGER,
  last_error           TEXT,
  updated_at           INTEGER NOT NULL,
  PRIMARY KEY (decision_id, channel, target_key)
) STRICT;

CREATE INDEX idx_decision_deliveries_channel_state
  ON decision_deliveries (channel, state, next_retry_at);
`;
}

export const DECISION_V6_DDL = buildDecisionDdl(false);

export const V6_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V6_DDL}`;

export const V6_TO_V7_DECISION_ALTER_DDL = `
ALTER TABLE decision_interrupts ADD COLUMN escalation_reason TEXT;
ALTER TABLE decision_interrupts ADD COLUMN brief_json TEXT;
`;

export const DECISION_V7_DDL = buildDecisionDdl(true);

export const V7_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V7_DDL}`;

export const V7_TO_V8_DELIVERY_ALTER_DDL = `
ALTER TABLE business_tasks ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'none' CHECK (delivery_state IN ('none', 'queued', 'dispatched'));
ALTER TABLE business_tasks ADD COLUMN delivery_state_at INTEGER;
ALTER TABLE actor_completions ADD COLUMN delivery_ready INTEGER NOT NULL DEFAULT 0 CHECK (delivery_ready IN (0, 1));
`;

export const V8_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
  includeDeliveryColumns: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V7_DDL}`;

export const V9_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
  includeDeliveryColumns: true,
  includeNodeColumns: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V7_DDL}`;

export const V9_TO_V10_RECORD_SLOTS_ALTER_DDL = `
ALTER TABLE project_records ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1));
ALTER TABLE project_records ADD COLUMN archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1));
`;

export const V10_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
  includeDeliveryColumns: true,
  includeNodeColumns: true,
  includeRecordSlotColumns: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V7_DDL}`;

export const V11_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
  includeDeliveryColumns: true,
  includeNodeColumns: true,
  includeRecordSlotColumns: true,
  includeV11Columns: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V7_DDL}`;

export const V12_SCHEMA_DDL = `${buildBaseSchemaDdl({
  includeTrustColumns: true,
  includeDecisionResolutionProvenance: true,
  includeDeliveryColumns: true,
  includeNodeColumns: true,
  includeRecordSlotColumns: true,
  includeV11Columns: true,
  includeV12Columns: true,
})}\n${STATUS_SURFACE_DDL}\n${DECISION_V7_DDL}`;

export class ControlPlaneDatabase {
  private readonly db: DatabaseSync | null;
  private readonly lock: DatabaseSync | null;
  readonly readOnly: boolean;
  private _dbSchemaVersion = 0;
  private readonly statements = new Map<string, StatementSync>();
  private readonly rollbackListeners = new Set<() => void>();
  private readonly afterCommitFrames: (() => void)[][] = [];
  private transactionDepth = 0;
  private savepointSeq = 0;
  private closed = false;

  get dbSchemaVersion(): number {
    return this._dbSchemaVersion;
  }

  constructor(readonly dataDir: string, options: { readOnly?: boolean } = {}) {
    this.readOnly = options.readOnly ?? false;
    const dbPath = join(dataDir, 'tasks.sqlite');
    if (this.readOnly && !existsSync(dbPath)) {
      this.lock = null;
      this.db = null;
      this._dbSchemaVersion = 0;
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
        opened.exec(
          'PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-65536; PRAGMA temp_store=MEMORY;',
        );
      } else {
        opened.exec('PRAGMA busy_timeout=5000; PRAGMA cache_size=-32768; PRAGMA temp_store=MEMORY;');
      }
      this.initializeOrVerifySchema(opened);
      if (!this.readOnly) {
        opened.exec(PERFORMANCE_INDEXES_DDL);
      }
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

  private migrateToV6(db: DatabaseSync, fromVersion: 4 | 5): void {
    const hasSeqTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sqlite_sequence'").get() !== undefined;
    const prevSeq = hasSeqTable
      ? (db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'actor_mailbox'").get() as { seq: number } | undefined)?.seq ?? 0
      : 0;
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (fromVersion === 4) {
          db.exec(STATUS_SURFACE_DDL);
        }
        db.exec(V5_TO_V6_BUSINESS_TASK_ALTER_DDL);
        // SQLite cannot alter CHECK constraints in-place; rebuild actor_mailbox cleanly while preserving seq and attachments.
        db.exec(actorMailboxTableDdl('actor_mailbox_new', true));
        db.exec(`INSERT INTO actor_mailbox_new (${ACTOR_MAILBOX_COLUMNS}) SELECT ${ACTOR_MAILBOX_COLUMNS} FROM actor_mailbox;`);
        db.exec('DROP TABLE actor_mailbox;');
        db.exec('ALTER TABLE actor_mailbox_new RENAME TO actor_mailbox;');
        db.exec(ACTOR_MAILBOX_INDEXES_DDL);
        if (prevSeq > 0) {
          const seqAfterRename = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'actor_mailbox'").get();
          const parsedAfter = seqAfterRename ? seqRow.parse(seqAfterRename).seq : null;
          if (parsedAfter === null) {
            db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('actor_mailbox', ?)").run(prevSeq);
          } else if (parsedAfter < prevSeq) {
            db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'actor_mailbox'").run(prevSeq);
          }
        }
        db.exec(DECISION_V6_DDL);
        const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error(`Foreign key check failed during v${fromVersion} -> v6 migration`);
        }
        db.exec('PRAGMA user_version = 6');
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    } finally {
      try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
    }
  }

  private migrateToV7(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(V6_TO_V7_DECISION_ALTER_DDL);
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error('Foreign key check failed during v6 -> v7 migration');
      }
      db.exec('PRAGMA user_version = 7');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  private migrateToV8(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(V7_TO_V8_DELIVERY_ALTER_DDL);
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error('Foreign key check failed during v7 -> v8 migration');
      }
      db.exec('PRAGMA user_version = 8');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  private migrateToV9(db: DatabaseSync): void {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(actorsTableDdl('actors_v9_new', true));
        db.exec(`
          INSERT INTO actors_v9_new (
            id, project_id, source_id, role, context_directory, skill_path,
            lifecycle_status, execution_status, reason,
            coordinator_prompt,
            delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
            issue_id, business_task_id, predecessor_actor_id,
            execution_backend, execution_model, execution_effort, execution_node,
            chat_id, group_generation,
            thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
            session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
            delivered_instructions_hash, last_final_summary,
            completion_state,
            recovery_attempts, recovery_next_attempt_at, recovery_last_error,
            recovery_interrupted_turn_id, recovery_last_continuation_seq,
            created_at, updated_at
          )
          SELECT
            id, project_id, source_id, role, context_directory, skill_path,
            lifecycle_status, execution_status, reason,
            coordinator_prompt,
            delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
            issue_id, business_task_id, predecessor_actor_id,
            execution_backend, execution_model, execution_effort,
            CASE WHEN role = 'worker' THEN 'local' ELSE NULL END,
            chat_id, group_generation,
            thread_id, thread_backend,
            CASE WHEN thread_id IS NOT NULL THEN 'local' ELSE NULL END,
            turn_id, last_handled_turn_id,
            session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
            delivered_instructions_hash, last_final_summary,
            completion_state,
            recovery_attempts, recovery_next_attempt_at, recovery_last_error,
            recovery_interrupted_turn_id, recovery_last_continuation_seq,
            created_at, updated_at
          FROM actors;
        `);
        db.exec('DROP TABLE actors;');
        db.exec('ALTER TABLE actors_v9_new RENAME TO actors;');
        db.exec(ACTORS_INDEXES_DDL);

        db.exec(actorThreadHistoryTableDdl('actor_thread_history_v9_new', true));
        db.exec(`
          INSERT INTO actor_thread_history_v9_new (
            thread_id, actor_id, backend, node, session_generation, archive_reason, archived_at
          )
          SELECT thread_id, actor_id, backend, 'local', session_generation, archive_reason, archived_at
          FROM actor_thread_history;
        `);
        db.exec('DROP TABLE actor_thread_history;');
        db.exec('ALTER TABLE actor_thread_history_v9_new RENAME TO actor_thread_history;');
        db.exec(ACTOR_THREAD_HISTORY_INDEXES_DDL);

        db.exec(executionMigrationsTableDdl('execution_migrations_v9_new', true));
        db.exec(`
          INSERT INTO execution_migrations_v9_new (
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
        `);
        db.exec('DROP TABLE execution_migrations;');
        db.exec('ALTER TABLE execution_migrations_v9_new RENAME TO execution_migrations;');
        db.exec(EXECUTION_MIGRATIONS_INDEXES_DDL);

        db.exec(executionEventsTableDdl('execution_events_v9_new', true));
        db.exec(`
          INSERT INTO execution_events_v9_new (
            actor_id, thread_id, thread_backend, thread_node, turn_id, item_id,
            event_key, seq, kind, label, text, is_final_answer, created_at
          )
          SELECT
            actor_id, thread_id, thread_backend, 'local', turn_id, item_id,
            event_key, seq, kind, label, text, is_final_answer, created_at
          FROM execution_events;
        `);
        db.exec('DROP TABLE execution_events;');
        db.exec('ALTER TABLE execution_events_v9_new RENAME TO execution_events;');
        db.exec(EXECUTION_EVENTS_INDEXES_DDL);

        const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error('Foreign key check failed during v8 -> v9 migration');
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

  private migrateToV10(db: DatabaseSync): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(V9_TO_V10_RECORD_SLOTS_ALTER_DDL);
      const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
      if (fkViolations.length > 0) {
        throw new Error('Foreign key check failed during v9 -> v10 migration');
      }
      db.exec('PRAGMA user_version = 10');
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  private migrateToV11(db: DatabaseSync): void {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(actorsTableDdl('actors_v11_new', true, true));
        db.exec(`
          INSERT INTO actors_v11_new (
            id, project_id, source_id, role, context_directory, skill_path,
            lifecycle_status, execution_status, reason,
            coordinator_prompt,
            delegation_prompt, display_title, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
            issue_id, business_task_id, predecessor_actor_id,
            execution_backend, execution_model, execution_effort, execution_node,
            chat_id, group_generation,
            thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
            session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
            delivered_instructions_hash, last_final_summary,
            completion_state,
            recovery_attempts, recovery_next_attempt_at, recovery_last_error,
            recovery_interrupted_turn_id, recovery_last_continuation_seq,
            created_at, updated_at
          )
          SELECT
            id, project_id, source_id, role, context_directory, skill_path,
            lifecycle_status, execution_status, reason,
            coordinator_prompt,
            delegation_prompt, NULL, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
            issue_id, business_task_id, predecessor_actor_id,
            execution_backend, execution_model, execution_effort, execution_node,
            chat_id, group_generation,
            thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
            session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
            delivered_instructions_hash, last_final_summary,
            completion_state,
            recovery_attempts, recovery_next_attempt_at, recovery_last_error,
            recovery_interrupted_turn_id, recovery_last_continuation_seq,
            created_at, updated_at
          FROM actors;
        `);
        db.exec('DROP TABLE actors;');
        db.exec('ALTER TABLE actors_v11_new RENAME TO actors;');
        db.exec(ACTORS_INDEXES_DDL);

        db.exec(executionEventsTableDdl('execution_events_v11_new', true, true));
        db.exec(`
          INSERT INTO execution_events_v11_new (
            actor_id, thread_id, thread_backend, thread_node, turn_id, item_id,
            event_key, seq, kind, label, text, is_final_answer, created_at
          )
          SELECT
            actor_id, thread_id, thread_backend, thread_node, turn_id, item_id,
            event_key, seq, kind, label, text, is_final_answer, created_at
          FROM execution_events;
        `);
        db.exec('DROP TABLE execution_events;');
        db.exec('ALTER TABLE execution_events_v11_new RENAME TO execution_events;');
        db.exec(EXECUTION_EVENTS_INDEXES_DDL);
        db.exec(EXECUTION_EVENTS_PLAN_INDEX_DDL);

        const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error('Foreign key check failed during v10 -> v11 migration');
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

  private migrateToV12(db: DatabaseSync): void {
    db.exec('PRAGMA foreign_keys = OFF;');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.exec(actorsTableDdl('actors_v12_new', true, true, true));
        db.exec(`
          INSERT INTO actors_v12_new (
            id, project_id, source_id, role, context_directory, skill_path,
            lifecycle_status, execution_status, reason,
            coordinator_prompt,
            delegation_prompt, display_title, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
            issue_id, business_task_id, predecessor_actor_id,
            execution_backend, execution_model, execution_effort, execution_node,
            access_mode, dispatch_context_json,
            chat_id, group_generation,
            thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
            session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
            delivered_instructions_hash, last_final_summary,
            completion_state,
            recovery_attempts, recovery_next_attempt_at, recovery_last_error,
            recovery_interrupted_turn_id, recovery_last_continuation_seq,
            created_at, updated_at
          )
          SELECT
            id, project_id, source_id, role, context_directory, skill_path,
            lifecycle_status, execution_status, reason,
            coordinator_prompt,
            delegation_prompt, display_title, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
            issue_id, business_task_id, predecessor_actor_id,
            execution_backend, execution_model, execution_effort, execution_node,
            CASE WHEN role = 'worker' THEN 'read-write' ELSE NULL END, NULL,
            chat_id, group_generation,
            thread_id, thread_backend, thread_node, turn_id, last_handled_turn_id,
            session_generation, last_rotated_generation, session_turn_count, last_counted_turn_id,
            delivered_instructions_hash, last_final_summary,
            completion_state,
            recovery_attempts, recovery_next_attempt_at, recovery_last_error,
            recovery_interrupted_turn_id, recovery_last_continuation_seq,
            created_at, updated_at
          FROM actors;
        `);
        db.exec('DROP TABLE actors;');
        db.exec('ALTER TABLE actors_v12_new RENAME TO actors;');
        db.exec(ACTORS_INDEXES_DDL);

        const fkViolations = db.prepare('PRAGMA foreign_key_check').all();
        if (fkViolations.length > 0) {
          throw new Error(`Foreign key check failed during v11 -> v${SCHEMA_VERSION} migration`);
        }
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
    } finally {
      try { db.exec('PRAGMA foreign_keys = ON;'); } catch {}
    }
  }

  private verifyV6Invariants(db: DatabaseSync, version: number): void {
    const businessColumns = new Set(
      db.prepare('PRAGMA table_info(business_tasks)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingCols = REQUIRED_V6_BUSINESS_TASK_COLUMNS.filter(col => !businessColumns.has(col));
    const mailboxSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actor_mailbox'").get();
    const mailboxSql = mailboxSqlRow ? tableSqlRow.parse(mailboxSqlRow).sql ?? '' : '';
    const hasDecisionResolutionCheck = mailboxSql.includes("'decision_resolution'");
    if (missingCols.length > 0 || !hasDecisionResolutionCheck) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing business_tasks columns: ${missingCols.join(', ') || 'none'}; actor_mailbox decision_resolution check: ${hasDecisionResolutionCheck}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private verifyV7Invariants(db: DatabaseSync, version: number): void {
    const decisionColumns = new Set(
      db.prepare('PRAGMA table_info(decision_interrupts)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingDecisionCols = REQUIRED_V7_DECISION_COLUMNS.filter(col => !decisionColumns.has(col));
    if (missingDecisionCols.length > 0) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing decision_interrupts columns: ${missingDecisionCols.join(', ')}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private verifyV8Invariants(db: DatabaseSync, version: number): void {
    const businessColumns = new Set(
      db.prepare('PRAGMA table_info(business_tasks)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingBizCols = REQUIRED_V8_BUSINESS_TASK_COLUMNS.filter(col => !businessColumns.has(col));
    const completionColumns = new Set(
      db.prepare('PRAGMA table_info(actor_completions)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingCompCols = REQUIRED_V8_ACTOR_COMPLETION_COLUMNS.filter(col => !completionColumns.has(col));
    if (missingBizCols.length > 0 || missingCompCols.length > 0) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing business_tasks columns: ${missingBizCols.join(', ') || 'none'}; missing actor_completions columns: ${missingCompCols.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private verifyV9Invariants(db: DatabaseSync, version: number): void {
    const missingByTable: string[] = [];
    for (const [table, required] of Object.entries(REQUIRED_V9_COLUMNS)) {
      const existing = new Set(
        db.prepare(`PRAGMA table_info(${table})`).all().map(row => tableInfoRow.parse(row).name),
      );
      const missing = required.filter(col => !existing.has(col));
      if (missing.length > 0) missingByTable.push(`${table}: ${missing.join(', ')}`);
    }
    const actorsSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get();
    const actorsSql = actorsSqlRow ? tableSqlRow.parse(actorsSqlRow).sql ?? '' : '';
    const hasActorNodeChecks = actorsSql.includes('thread_node IS NULL') && actorsSql.includes('execution_node IS NULL');
    if (missingByTable.length > 0 || !hasActorNodeChecks) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing columns: ${missingByTable.join('; ') || 'none'}; actors node checks: ${hasActorNodeChecks}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private verifyV10Invariants(db: DatabaseSync, version: number): void {
    const recordColumns = new Set(
      db.prepare('PRAGMA table_info(project_records)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingRecordCols = REQUIRED_V10_RECORD_COLUMNS.filter(col => !recordColumns.has(col));
    if (missingRecordCols.length > 0) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing project_records columns: ${missingRecordCols.join(', ')}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private verifyV11Invariants(db: DatabaseSync, version: number): void {
    const actorColumns = new Set(
      db.prepare('PRAGMA table_info(actors)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingActorCols = REQUIRED_V11_ACTOR_COLUMNS.filter(col => !actorColumns.has(col));
    const actorsSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='actors'").get();
    const actorsSql = actorsSqlRow ? tableSqlRow.parse(actorsSqlRow).sql ?? '' : '';
    const coordinatorEffortUnlocked = !/AND\s+execution_effort\s+IS\s+NULL\b/i.test(actorsSql);
    const eventsSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='execution_events'").get();
    const eventsSql = eventsSqlRow ? tableSqlRow.parse(eventsSqlRow).sql ?? '' : '';
    const hasPlanUpdateKind = eventsSql.includes("'plan_update'");
    const hasPlanIndex = db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_execution_events_plan_latest'").get() !== undefined;
    if (missingActorCols.length > 0 || !coordinatorEffortUnlocked || !hasPlanUpdateKind || !hasPlanIndex) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing actors columns: ${missingActorCols.join(', ') || 'none'}; coordinator effort unlocked: ${coordinatorEffortUnlocked}; plan_update check: ${hasPlanUpdateKind}; plan index: ${hasPlanIndex}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
        version,
        SCHEMA_VERSION,
      );
    }
  }

  private verifyV12Invariants(db: DatabaseSync, version: number): void {
    const actorColumns = new Set(
      db.prepare('PRAGMA table_info(actors)').all().map(row => tableInfoRow.parse(row).name),
    );
    const missingActorCols = REQUIRED_V12_ACTOR_COLUMNS.filter(col => !actorColumns.has(col));
    if (missingActorCols.length > 0) {
      throw new SchemaVersionMismatchError(
        `Partially migrated or incompatible v${version} database schema in ${this.dataDir} (missing actors columns: ${missingActorCols.join(', ')}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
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
        db.exec(V12_SCHEMA_DDL);
        db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch {}
        throw error;
      }
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 4) {
      const missing = REQUIRED_V4_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V4_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v4 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      if (this.readOnly) {
        this._dbSchemaVersion = 4;
        return;
      }
      this.migrateToV6(db, 4);
      this.migrateToV7(db);
      this.migrateToV8(db);
      this.migrateToV9(db);
      this.migrateToV10(db);
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 5) {
      const missing = REQUIRED_V5_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V5_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v5 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      if (this.readOnly) {
        this._dbSchemaVersion = 5;
        return;
      }
      this.migrateToV6(db, 5);
      this.migrateToV7(db);
      this.migrateToV8(db);
      this.migrateToV9(db);
      this.migrateToV10(db);
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 6) {
      const missing = REQUIRED_V6_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V6_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v6 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, 6);
      if (this.readOnly) {
        this._dbSchemaVersion = 6;
        return;
      }
      this.migrateToV7(db);
      this.migrateToV8(db);
      this.migrateToV9(db);
      this.migrateToV10(db);
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 7) {
      const missing = REQUIRED_V7_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V7_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v7 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, 7);
      this.verifyV7Invariants(db, 7);
      if (this.readOnly) {
        this._dbSchemaVersion = 7;
        return;
      }
      this.migrateToV8(db);
      this.migrateToV9(db);
      this.migrateToV10(db);
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 8) {
      const missing = REQUIRED_V8_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V8_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v8 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, 8);
      this.verifyV7Invariants(db, 8);
      this.verifyV8Invariants(db, 8);
      if (this.readOnly) {
        this._dbSchemaVersion = 8;
        return;
      }
      this.migrateToV9(db);
      this.migrateToV10(db);
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 9) {
      const missing = REQUIRED_V9_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V9_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v9 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, 9);
      this.verifyV7Invariants(db, 9);
      this.verifyV8Invariants(db, 9);
      this.verifyV9Invariants(db, 9);
      if (this.readOnly) {
        this._dbSchemaVersion = 9;
        return;
      }
      this.migrateToV10(db);
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 10) {
      const missing = REQUIRED_V10_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V10_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v10 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, 10);
      this.verifyV7Invariants(db, 10);
      this.verifyV8Invariants(db, 10);
      this.verifyV9Invariants(db, 10);
      this.verifyV10Invariants(db, 10);
      if (this.readOnly) {
        this._dbSchemaVersion = 10;
        return;
      }
      this.migrateToV11(db);
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === 11) {
      const missing = REQUIRED_V11_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V11_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v11 database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, 11);
      this.verifyV7Invariants(db, 11);
      this.verifyV8Invariants(db, 11);
      this.verifyV9Invariants(db, 11);
      this.verifyV10Invariants(db, 11);
      this.verifyV11Invariants(db, 11);
      if (this.readOnly) {
        this._dbSchemaVersion = 11;
        return;
      }
      this.migrateToV12(db);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    if (version === SCHEMA_VERSION) {
      const missing = REQUIRED_V12_TABLES.filter(name => !tables.includes(name));
      const extra = tables.filter(name => !REQUIRED_V12_TABLE_SET.has(name));
      if (missing.length > 0 || extra.length > 0) {
        throw new SchemaVersionMismatchError(
          `Corrupted or incompatible v${SCHEMA_VERSION} database schema in ${this.dataDir} (missing: ${missing.join(', ') || 'none'}; unexpected: ${extra.join(', ') || 'none'}). Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
          version,
          SCHEMA_VERSION,
        );
      }
      this.verifyV6Invariants(db, version);
      this.verifyV7Invariants(db, version);
      this.verifyV8Invariants(db, version);
      this.verifyV9Invariants(db, version);
      this.verifyV10Invariants(db, version);
      this.verifyV11Invariants(db, version);
      this.verifyV12Invariants(db, version);
      this._dbSchemaVersion = SCHEMA_VERSION;
      return;
    }

    throw new SchemaVersionMismatchError(
      `Unsupported database schema in ${this.dataDir} (found user_version=${version}, expected ${SCHEMA_VERSION}). Automatic migration is removed. Back up ${this.dataDir} and recreate an empty data directory before restarting.`,
      version,
      SCHEMA_VERSION,
    );
  }

  isAvailable(): boolean {
    return !this.closed && this.db !== null;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) {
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

  afterCommit(listener: () => void): void {
    const frame = this.afterCommitFrames.at(-1);
    if (frame) {
      frame.push(listener);
      return;
    }
    listener();
  }

  transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    if (this.transactionDepth > 0) {
      const sp = `sp_${++this.savepointSeq}`;
      db.exec(`SAVEPOINT ${sp}`);
      this.transactionDepth++;
      this.afterCommitFrames.push([]);
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        const frame = this.afterCommitFrames.pop() ?? [];
        const parent = this.afterCommitFrames.at(-1);
        if (parent) parent.push(...frame);
        this.transactionDepth--;
        return result;
      } catch (error) {
        this.afterCommitFrames.pop();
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
    this.afterCommitFrames.push([]);
    try {
      const result = fn();
      db.exec('COMMIT');
      const frame = this.afterCommitFrames.pop() ?? [];
      this.transactionDepth = 0;
      for (const listener of frame) listener();
      return result;
    } catch (error) {
      this.afterCommitFrames.length = 0;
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
    if (!this.db) return 0;
    return dataVersionRow.parse(this.prepare('PRAGMA data_version').get()).data_version;
  }

  localChangeCount(): number {
    if (!this.db) return 0;
    return (this.prepare('SELECT total_changes() AS count').get() as { count: number }).count;
  }

  overviewFingerprint(): {
    key: string;
    businessTasks: string;
    completions: string;
    decisions: string;
    issues: string;
    executionEvents: string;
  } {
    if (!this.db) {
      return { key: 'empty', businessTasks: '', completions: '', decisions: '', issues: '', executionEvents: '' };
    }
    const hasV6 = this._dbSchemaVersion >= 6;
    const hasV8 = this._dbSchemaVersion >= 8;
    const hasV9 = this._dbSchemaVersion >= 9;
    const hasV11 = this._dbSchemaVersion >= 11;
    const hasV12 = this._dbSchemaVersion >= 12;
    const trustExpr = hasV6 ? "coalesce(trust_level, '')" : "''";
    const deliveryBizExpr = hasV8 ? "coalesce(delivery_state, 'none') || '|' || coalesce(delivery_state_at, 0)" : "'none|0'";
    const deliveryCompExpr = hasV8 ? " || ':' || coalesce(sum(delivery_ready), 0)" : '';
    const actorNodeExpr = hasV9 ? "coalesce(execution_node, '') || '|' || coalesce(thread_node, '')" : "'|'";
    const actorTitleExpr = hasV11 ? "length(coalesce(display_title, ''))" : "'0'";
    const actorContextExpr = hasV12 ? "coalesce(access_mode, '') || '|' || length(coalesce(dispatch_context_json, ''))" : "'|0'";
    const decisionsExpr = hasV6
      ? "(SELECT count(*) || ':' || coalesce(max(updated_at), 0) || ':' || coalesce(sum(version), 0) FROM decision_interrupts)"
      : "'0:0:0'";
    const row = this.prepare(`
      SELECT
        (SELECT count(*) || ':' || coalesce(group_concat(sig), '') FROM (
          SELECT
            id || '|' || lifecycle_status || '|' || execution_status || '|' ||
            coalesce(thread_id, '') || '|' || coalesce(thread_backend, '') || '|' ||
            coalesce(turn_id, '') || '|' || coalesce(chat_id, '') || '|' ||
            coalesce(reason, '') || '|' || coalesce(completion_state, '') || '|' ||
            coalesce(business_task_id, '') || '|' || coalesce(issue_id, '') || '|' ||
            coalesce(execution_backend, '') || '|' || coalesce(execution_model, '') || '|' ||
            coalesce(execution_effort, '') || '|' || ${actorNodeExpr} || '|' || ${actorTitleExpr} || '|' || ${actorContextExpr} || '|' || updated_at || '|' ||
            recovery_attempts || '|' || coalesce(recovery_last_error, '') || '|' ||
            coalesce(recovery_next_attempt_at, 0) || '|' || length(coalesce(last_final_summary, '')) AS sig
          FROM actors ORDER BY id
        )) AS a,
        (SELECT count(*) || ':' || coalesce(group_concat(sig), '') FROM (
          SELECT
            id || '|' || lifecycle_kind || '|' || coalesce(lifecycle_outcome, '') || '|' ||
            version || '|' || ${trustExpr} || '|' || ${deliveryBizExpr} || '|' || updated_at || '|' || length(title) AS sig
          FROM business_tasks ORDER BY id
        )) AS bt,
        (SELECT count(*) || ':' || coalesce(max(completed_at), 0) || ':' || coalesce(sum(length(summary)), 0)${deliveryCompExpr} FROM actor_completions) AS ac,
        (SELECT count(*) || ':' || coalesce(max(observed_at), 0) FROM actor_pending_requests) AS pr,
        (SELECT count(*) || ':' || coalesce(max(updated_at), 0) || ':' || coalesce(sum(sequence), 0) FROM interrupt_cards) AS ic,
        (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM approval_actions) AS aa,
        (SELECT count(*) || ':' || coalesce(group_concat(sig), '') FROM (
          SELECT id || '|' || status || '|' || due_at AS sig FROM actor_reminders WHERE status = 'scheduled' ORDER BY id
        )) AS ar,
        ${decisionsExpr} AS di,
        (SELECT count(*) || ':' || coalesce(max(updated_at), 0) FROM projects) AS p,
        (SELECT count(*) || ':' || coalesce(max(last_seen_at), 0) || ':' || coalesce(sum(revision_seq), 0) FROM project_issues WHERE project_id IN (SELECT id FROM projects) AND match_status = 'tracked') AS pi,
        (SELECT coalesce(max(rowid), 0) FROM execution_events) || ':' || (SELECT coalesce(sum((SELECT max(e.seq) FROM execution_events e WHERE e.actor_id = a.id)), 0) FROM actors a) AS ee
    `).get() as Record<string, string>;
    return {
      key: JSON.stringify([row.a, row.bt, row.ac, row.pr, row.ic, row.aa, row.ar, row.di, row.p, row.pi, row.ee]),
      businessTasks: row.bt!,
      completions: row.ac!,
      decisions: row.di!,
      issues: row.pi!,
      executionEvents: row.ee!,
    };
  }

  diagnosticsFingerprint(): string {
    if (!this.db) return 'empty';
    const row = this.prepare(
      "SELECT count(*) || ':' || coalesce(max(last_created_at), 0) || ':' || coalesce(sum(count), 0) AS fp FROM diagnostic_rollups",
    ).get() as { fp: string };
    return row.fp;
  }

  saveHeartbeat(status: 'running' | 'stopped', intervalMs: number): void {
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
  }

  heartbeat(): RuntimeHeartbeat | null {
    if (!this.db) return null;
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
    const sanitized = sanitizeSecretText(message);
    const bounded = sanitized.length <= diagnosticMessageLimit ? sanitized : sanitized.slice(0, diagnosticMessageLimit) + '\n…';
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
    if (!this.db) return [];
    return this.prepare('SELECT last_created_at AS created_at, scope, message FROM diagnostic_rollups ORDER BY last_created_at DESC LIMIT ?')
      .all(diagnosticReadLimit)
      .map(row => diagnosticRow.parse(row));
  }

  clearDiagnostics(scopeLike: string, messageLike?: string, beforeMs?: number): number {
    if (!this.db) return 0;
    if (messageLike !== undefined && beforeMs !== undefined) {
      return Number(this.prepare(
        'DELETE FROM diagnostic_rollups WHERE scope LIKE ? AND message LIKE ? AND last_created_at < ?',
      ).run(scopeLike, messageLike, beforeMs).changes);
    }
    if (messageLike !== undefined) {
      return Number(this.prepare(
        'DELETE FROM diagnostic_rollups WHERE scope LIKE ? AND message LIKE ?',
      ).run(scopeLike, messageLike).changes);
    }
    if (beforeMs !== undefined) {
      return Number(this.prepare(
        'DELETE FROM diagnostic_rollups WHERE scope LIKE ? AND last_created_at < ?',
      ).run(scopeLike, beforeMs).changes);
    }
    return Number(this.prepare(
      'DELETE FROM diagnostic_rollups WHERE scope LIKE ?',
    ).run(scopeLike).changes);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    try {
      this.db?.close();
    } catch {
      // Ignore already-closed database errors so the exclusive owner lock is always released.
    } finally {
      this.releaseLock();
    }
  }
}
