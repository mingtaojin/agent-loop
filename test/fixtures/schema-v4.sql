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
  updated_at                 INTEGER NOT NULL,
  UNIQUE (project_id, source_identity),
  CHECK (
    (lifecycle_kind = 'active' AND lifecycle_outcome IS NULL)
    OR (lifecycle_kind = 'historical' AND lifecycle_outcome IS NOT NULL)
  )
) STRICT;

CREATE INDEX idx_business_tasks_project
  ON business_tasks (project_id, lifecycle_kind, updated_at DESC);

CREATE TABLE actors (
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

  chat_id                         TEXT    UNIQUE,
  group_generation                INTEGER NOT NULL DEFAULT 0 CHECK (group_generation >= 0),

  thread_id                       TEXT    UNIQUE,
  thread_backend                  TEXT    CHECK (thread_backend IS NULL OR thread_backend IN ('codex', 'agy')),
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
    (thread_id IS NULL AND thread_backend IS NULL)
    OR (thread_id IS NOT NULL AND thread_backend IS NOT NULL)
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
    )
  )
) STRICT;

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
) STRICT;

CREATE TABLE project_records (
  project_id       TEXT    NOT NULL REFERENCES projects(id),
  version          INTEGER NOT NULL CHECK (version >= 1),
  request_id       TEXT    NOT NULL,
  author_actor_id  TEXT    NOT NULL REFERENCES actors(id),
  scope_kind       TEXT    NOT NULL CHECK (scope_kind IN ('project', 'coordinator', 'task')),
  scope_actor_id   TEXT    REFERENCES actors(id),
  record_key       TEXT    NOT NULL,
  text             TEXT    NOT NULL,
  created_at       INTEGER NOT NULL,
  PRIMARY KEY (project_id, version),
  UNIQUE (project_id, author_actor_id, request_id),
  CHECK (
    (scope_kind = 'task' AND scope_actor_id IS NOT NULL)
    OR (scope_kind IN ('project', 'coordinator') AND scope_actor_id IS NULL)
  )
) STRICT;

CREATE INDEX idx_project_records_scope
  ON project_records (project_id, scope_kind, scope_actor_id, version);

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
  completed_at                     INTEGER NOT NULL,
  UNIQUE (actor_id, caller_actor_id, request_id)
) STRICT;

CREATE INDEX idx_actor_completions_actor
  ON actor_completions (actor_id, completed_at ASC);

CREATE TABLE actor_thread_history (
  thread_id          TEXT    PRIMARY KEY,
  actor_id           TEXT    NOT NULL REFERENCES actors(id),
  backend            TEXT    NOT NULL CHECK (backend IN ('codex', 'agy')),
  session_generation INTEGER NOT NULL CHECK (session_generation >= 0),
  archive_reason     TEXT    NOT NULL CHECK (archive_reason IN ('coordinator_rotation', 'execution_migration')),
  archived_at        INTEGER NOT NULL
) STRICT;

CREATE INDEX idx_actor_thread_history_actor
  ON actor_thread_history (actor_id, session_generation DESC);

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

CREATE TABLE execution_migrations (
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
  to_backend              TEXT    NOT NULL CHECK (to_backend IN ('codex', 'agy')),
  to_model                TEXT    NOT NULL,
  to_effort               TEXT    NOT NULL,
  previous_thread_id      TEXT,
  previous_thread_backend TEXT,
  new_generation          INTEGER NOT NULL CHECK (new_generation > 0),
  migrated_at             INTEGER NOT NULL,
  UNIQUE (actor_id, request_id)
) STRICT;

CREATE INDEX idx_execution_migrations_actor
  ON execution_migrations (actor_id, migrated_at ASC);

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

CREATE TABLE execution_events (
  actor_id        TEXT    NOT NULL REFERENCES actors(id),
  thread_id       TEXT    NOT NULL,
  thread_backend  TEXT    NOT NULL CHECK (thread_backend IN ('codex', 'agy')),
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
) STRICT;

CREATE INDEX idx_execution_events_actor_seq
  ON execution_events (actor_id, seq);

CREATE INDEX idx_execution_events_thread_seq
  ON execution_events (thread_id, seq);
