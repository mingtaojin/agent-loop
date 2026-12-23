import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  dispatchContextManifestSchema,
  requestSchema,
  taskCompletionSchema,
  workerAccessModeSchema,
  type DispatchContextManifest,
  type PendingRequest,
  type Task,
  type TaskCompletionLedger,
  type WorkerAccessMode,
} from '../domain.js';
import {
  DEFAULT_EXECUTION_NODE,
  executionProfileSchema,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  reasoningEffortSchema,
  workerExecutionIdentitySchema,
  type ExecutionBackend,
  type ExecutionProfile,
  type ExecutionRoute,
  type ReasoningEffort,
  type WorkerExecutionIdentity,
  type WorkerExecutionMigration,
} from '../execution.js';
import {
  boundedExecutionText,
  executionEventSchema,
  executionKey,
  mergeStoredExecutionPlan,
  parseStoredExecutionPlan,
  planEventLabel,
  sameExecutionPlanSteps,
  serializeExecutionPlan,
  type ExecutionEvent,
  type ExecutionHistory,
  type VisibleExecution,
} from '../execution-events.js';
import type { ControlPlaneDatabase } from './database.js';

export const executionEventRetentionLimit = 2_000;

const actorRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  source_id: z.string(),
  role: z.enum(['coordinator', 'worker']),
  context_directory: z.string(),
  skill_path: z.string().nullable(),
  lifecycle_status: z.enum(['pending', 'running', 'idle', 'paused', 'failed']),
  execution_status: z.enum(['unbound', 'idle', 'running', 'completed', 'interrupted', 'failed', 'unknown']),
  reason: z.string().nullable(),
  coordinator_prompt: z.string().nullable(),
  delegation_prompt: z.string().nullable(),
  display_title: z.string().nullable().optional(),
  dispatched_at: z.number().nullable(),
  dispatch_request_id: z.string().nullable(),
  dispatched_by_actor_id: z.string().nullable(),
  issue_id: z.string().nullable(),
  business_task_id: z.string().nullable(),
  predecessor_actor_id: z.string().nullable(),
  execution_backend: z.enum(['codex', 'agy']).nullable(),
  execution_model: z.string().nullable(),
  execution_effort: z.enum(['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']).nullable(),
  execution_node: z.string().nullable().optional(),
  access_mode: workerAccessModeSchema.nullable().optional(),
  dispatch_context_json: z.string().nullable().optional(),
  chat_id: z.string().nullable(),
  group_generation: z.number(),
  thread_id: z.string().nullable(),
  thread_backend: z.enum(['codex', 'agy']).nullable(),
  thread_node: z.string().nullable().optional(),
  turn_id: z.string().nullable(),
  last_handled_turn_id: z.string().nullable(),
  session_generation: z.number(),
  last_rotated_generation: z.number().nullable(),
  session_turn_count: z.number(),
  last_counted_turn_id: z.string().nullable(),
  delivered_instructions_hash: z.string().nullable(),
  last_final_summary: z.string().nullable(),
  completion_state: z.enum(['open', 'delivered', 'terminated']),
  recovery_attempts: z.number(),
  recovery_next_attempt_at: z.number().nullable(),
  recovery_last_error: z.string().nullable(),
  recovery_interrupted_turn_id: z.string().nullable(),
  recovery_last_continuation_seq: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

type ActorRow = z.infer<typeof actorRowSchema>;

const pendingRequestRowSchema = z.object({
  actor_id: z.string(),
  connection_epoch: z.string(),
  request_id: z.string(),
  thread_id: z.string(),
  turn_id: z.string(),
  kind: z.enum(['question', 'approval', 'permissions', 'unsupported']),
  prompt: z.string(),
  method: z.string(),
  payload_json: z.string(),
  is_blocking: z.number(),
  observed_at: z.number(),
});

const completionRowSchema = z.object({
  operation_id: z.string(),
  actor_id: z.string(),
  project_id: z.string(),
  caller_actor_id: z.string(),
  request_id: z.string(),
  outcome: z.enum(['delivered', 'terminated']),
  delivery_ready: z.number().int().min(0).max(1).optional(),
  summary: z.string(),
  delivery_references_json: z.string(),
  inbox_watermark_seq: z.number(),
  retained_pending_input_ids_json: z.string(),
  completed_at: z.number(),
});

const threadHistoryRowSchema = z.object({
  thread_id: z.string(),
  actor_id: z.string(),
  backend: z.enum(['codex', 'agy']),
  node: z.string().optional(),
  session_generation: z.number(),
  archive_reason: z.enum(['coordinator_rotation', 'execution_migration']),
  archived_at: z.number(),
});

const operationRowSchema = z.object({
  id: z.string(),
  actor_id: z.string(),
  kind: z.string(),
  status: z.enum(['attempting', 'confirmed', 'uncertain']),
  result: z.string().nullable(),
  error: z.string().nullable(),
  started_at: z.number(),
  updated_at: z.number(),
});

export interface DurableOperation {
  id: string;
  task_id: string;
  kind: string;
  status: 'attempting' | 'confirmed' | 'uncertain';
  result: string | null;
  error: string | null;
  startedAt: number;
  updatedAt: number;
}

const migrationRowSchema = z.object({
  id: z.string(),
  actor_id: z.string(),
  request_id: z.string(),
  fingerprint: z.string(),
  operator_actor: z.string(),
  reason: z.string().nullable(),
  force_offline_abandon: z.number(),
  from_backend: z.enum(['codex', 'agy']).nullable(),
  from_model: z.string().nullable(),
  from_effort: z.enum(['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']).nullable(),
  from_node: z.string().nullable().optional(),
  to_backend: z.enum(['codex', 'agy']),
  to_model: z.string(),
  to_effort: z.enum(['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']),
  to_node: z.string().optional(),
  previous_thread_id: z.string().nullable(),
  previous_thread_backend: z.string().nullable(),
  previous_thread_node: z.string().nullable().optional(),
  new_generation: z.number(),
  migrated_at: z.number(),
});

const backfillRowSchema = z.object({
  actor_id: z.string(),
  cursor_ms: z.number(),
  failure_episode_id: z.string().nullable(),
  failure_started_at: z.number().nullable(),
  failure_count: z.number(),
  recovered_count: z.number(),
});

const executionEventRowSchema = z.object({
  actor_id: z.string(),
  thread_id: z.string(),
  thread_backend: z.string(),
  thread_node: z.string().optional(),
  turn_id: z.string().nullable(),
  item_id: z.string().nullable(),
  event_key: z.string(),
  seq: z.number(),
  kind: executionEventSchema.shape.kind,
  label: z.string(),
  text: z.string(),
  is_final_answer: z.number(),
  created_at: z.number().nullable(),
});

export interface BackfillFailureState {
  episodeId: string;
  startedAt: number;
  failures: number;
  recoveredCount: number;
}

export interface BackfillState {
  cursorMs: number;
  failure: BackfillFailureState | null;
}

export interface CoordinatorSessionWorkload {
  completedTurns: number;
  toolCalls: number;
  eventChars: number;
  inputChars: number;
  totalChars: number;
}

export interface ArchivedThreadRecord {
  threadId: string;
  actorId: string;
  backend: ExecutionBackend;
  node: string;
  sessionGeneration: number;
  archiveReason: 'coordinator_rotation' | 'execution_migration';
  archivedAt: number;
}

export interface SavedMigrationRecord {
  id: string;
  actorId: string;
  requestId: string;
  fingerprint: string;
  operatorActor: string;
  reason: string | null;
  forceOfflineAbandon: boolean;
  fromProfile: ExecutionProfile | null;
  toProfile: ExecutionProfile;
  previousThreadId: string | null;
  previousThreadBackend: string | null;
  previousThreadNode: string | null;
  generation: number;
  migratedAt: number;
}

function storedProfile(backend: string, node: string | null | undefined, model: string, reasoningEffort: string): ExecutionProfile {
  return executionProfileSchema.parse({ backend, node: normalizeExecutionNode(node), model, reasoningEffort });
}

function savedMigrationProfiles(row: z.infer<typeof migrationRowSchema>): { from: ExecutionProfile | null; to: ExecutionProfile } {
  return {
    from: row.from_backend && row.from_model && row.from_effort
      ? storedProfile(row.from_backend, row.from_node, row.from_model, row.from_effort)
      : null,
    to: storedProfile(row.to_backend, row.to_node, row.to_model, row.to_effort),
  };
}

export interface CreateCoordinatorInput {
  id: string;
  projectId: string;
  sourceId: string;
  prompt: string;
  contextDirectory: string;
  skillPath: string | null;
  createdAt?: number;
}

export interface CreateWorkerInput {
  id: string;
  projectId: string;
  sourceId: string;
  prompt: string;
  displayTitle?: string | null;
  dispatchedAt: number;
  dispatchRequestId: string;
  dispatchedByActorId: string;
  contextDirectory: string;
  skillPath: string | null;
  execution: ExecutionProfile;
  issueId?: string | null;
  businessTaskId?: string | null;
  predecessorActorId?: string | null;
  accessMode?: WorkerAccessMode;
  dispatchContext?: DispatchContextManifest | null;
  createdAt?: number;
}

function visibleExecutionFromRow(raw: unknown): VisibleExecution {
  const row = executionEventRowSchema.parse(raw);
  return {
    taskId: row.actor_id,
    threadId: row.thread_id,
    turnId: row.turn_id,
    itemId: row.item_id,
    key: row.event_key,
    seq: row.seq,
    kind: row.kind,
    label: row.label,
    text: row.text,
    createdAt: row.created_at,
    ...(row.is_final_answer ? { isFinalAnswer: true } : {}),
  };
}

export class ActorRepository {
  private readonly actorThreads = new Map<string, string | null>();
  private readonly actorIdsByThread = new Map<string, string>();

  constructor(private readonly db: ControlPlaneDatabase) {
    this.rebuildThreadIndex();
    this.db.onRollback(() => this.rebuildThreadIndex());
  }

  rebuildThreadIndex(): void {
    this.actorThreads.clear();
    this.actorIdsByThread.clear();
    if (!this.db.isAvailable()) return;
    const rows = this.db.prepare('SELECT id, thread_id FROM actors WHERE thread_id IS NOT NULL').all() as { id?: unknown; thread_id?: unknown }[];
    for (const row of rows) {
      if (typeof row.id === 'string' && typeof row.thread_id === 'string') {
        this.actorThreads.set(row.id, row.thread_id);
        this.actorIdsByThread.set(row.thread_id, row.id);
      }
    }
  }

  private updateThreadIndex(actorId: string, threadId: string | null): void {
    const previous = this.actorThreads.get(actorId);
    if (previous && previous !== threadId) this.actorIdsByThread.delete(previous);
    this.actorThreads.set(actorId, threadId);
    if (threadId) this.actorIdsByThread.set(threadId, actorId);
  }

  private parsePendingRequestRow(raw: unknown): { actorId: string; request: PendingRequest } {
    const row = pendingRequestRowSchema.parse(raw);
    return {
      actorId: row.actor_id,
      request: requestSchema.parse({
        id: row.request_id,
        threadId: row.thread_id,
        turnId: row.turn_id,
        kind: row.kind,
        prompt: row.prompt,
        method: row.method,
        payload: JSON.parse(row.payload_json),
        isBlocking: row.is_blocking === 1,
        connectionEpoch: row.connection_epoch,
      }),
    };
  }

  private loadPendingRequests(actorId: string): PendingRequest[] {
    return this.db.prepare('SELECT * FROM actor_pending_requests WHERE actor_id = ? ORDER BY observed_at ASC, request_id ASC')
      .all(actorId)
      .map(raw => this.parsePendingRequestRow(raw).request);
  }

  private loadAllPendingRequestsByActor(): Map<string, PendingRequest[]> {
    const byActor = new Map<string, PendingRequest[]>();
    const rows = this.db.prepare('SELECT * FROM actor_pending_requests ORDER BY observed_at ASC, request_id ASC').all();
    for (const raw of rows) {
      const parsed = this.parsePendingRequestRow(raw);
      let list = byActor.get(parsed.actorId);
      if (!list) {
        list = [];
        byActor.set(parsed.actorId, list);
      }
      list.push(parsed.request);
    }
    return byActor;
  }

  private parseWorkerMigrationRow(raw: unknown): { actorId: string; migration: WorkerExecutionMigration } | null {
    const row = migrationRowSchema.parse(raw);
    const { from, to } = savedMigrationProfiles(row);
    if (!from) return null;
    return {
      actorId: row.actor_id,
      migration: {
        from,
        to,
        previousThreadId: row.previous_thread_id,
        previousThreadBackend: row.previous_thread_backend,
        previousThreadNode: row.previous_thread_node ?? (row.previous_thread_id !== null ? DEFAULT_EXECUTION_NODE : null),
        requestId: row.request_id,
        actor: row.operator_actor,
        migratedAt: row.migrated_at,
      },
    };
  }

  private loadWorkerMigrations(actorId: string): WorkerExecutionMigration[] {
    return this.db.prepare('SELECT * FROM execution_migrations WHERE actor_id = ? ORDER BY migrated_at ASC, new_generation ASC')
      .all(actorId)
      .flatMap(raw => {
        const parsed = this.parseWorkerMigrationRow(raw);
        return parsed ? [parsed.migration] : [];
      });
  }

  private loadAllWorkerMigrationsByActor(): Map<string, WorkerExecutionMigration[]> {
    const byActor = new Map<string, WorkerExecutionMigration[]>();
    const rows = this.db.prepare('SELECT * FROM execution_migrations ORDER BY migrated_at ASC, new_generation ASC').all();
    for (const raw of rows) {
      const parsed = this.parseWorkerMigrationRow(raw);
      if (!parsed) continue;
      let list = byActor.get(parsed.actorId);
      if (!list) {
        list = [];
        byActor.set(parsed.actorId, list);
      }
      list.push(parsed.migration);
    }
    return byActor;
  }

  private hydrateTask(
    row: ActorRow,
    preloaded?: {
      pendingRequestsByActor: ReadonlyMap<string, PendingRequest[]>;
      workerMigrationsByActor: ReadonlyMap<string, WorkerExecutionMigration[]>;
    },
  ): Task {
    const requests = preloaded
      ? (preloaded.pendingRequestsByActor.get(row.id) ?? [])
      : this.loadPendingRequests(row.id);
    const displayTitle = typeof row.display_title === 'string' && row.display_title.trim().length > 0
      ? row.display_title.trim()
      : undefined;
    const source = row.role === 'coordinator'
      ? { kind: 'coordinator' as const, projectId: row.project_id, prompt: row.coordinator_prompt! }
      : {
          kind: 'dispatch' as const,
          projectId: row.project_id,
          prompt: row.delegation_prompt!,
          dispatchedAt: row.dispatched_at!,
          ...(displayTitle ? { title: displayTitle } : {}),
        };
    let workerExecution: WorkerExecutionIdentity | undefined;
    let accessMode: WorkerAccessMode | undefined;
    let dispatchContext: DispatchContextManifest | null | undefined;
    if (row.role === 'worker') {
      const migrations = preloaded
        ? (preloaded.workerMigrationsByActor.get(row.id) ?? [])
        : this.loadWorkerMigrations(row.id);
      workerExecution = workerExecutionIdentitySchema.parse({
        profile: storedProfile(row.execution_backend!, row.execution_node, row.execution_model!, row.execution_effort!),
        source: {
          kind: 'dispatch',
          coordinatorTaskId: row.dispatched_by_actor_id!,
          requestId: row.dispatch_request_id!,
        },
        ...(migrations.length ? { migrations } : {}),
      });
      accessMode = row.access_mode ?? 'read-write';
      if (typeof row.dispatch_context_json === 'string' && row.dispatch_context_json.trim().length > 0) {
        try {
          dispatchContext = dispatchContextManifestSchema.parse(JSON.parse(row.dispatch_context_json));
        } catch {
          dispatchContext = null;
        }
      } else {
        dispatchContext = null;
      }
    }
    return {
      id: row.id,
      sourceId: row.source_id,
      source,
      contextDirectory: row.context_directory,
      status: row.lifecycle_status,
      reason: row.reason,
      skillPath: row.skill_path,
      chatId: row.chat_id,
      threadId: row.thread_id,
      threadBackend: row.thread_backend,
      threadNode: row.thread_id !== null ? normalizeExecutionNode(row.thread_node) : null,
      turnId: row.turn_id,
      ...(workerExecution ? { workerExecution } : {}),
      ...(accessMode ? { accessMode } : {}),
      ...(dispatchContext !== undefined ? { dispatchContext } : {}),
      executionStatus: row.execution_status,
      lastHandledTurnId: row.last_handled_turn_id,
      requests,
      recovery: {
        attempts: row.recovery_attempts,
        nextAttemptAt: row.recovery_next_attempt_at,
        lastError: row.recovery_last_error,
        interruptedTurnId: row.recovery_interrupted_turn_id,
        lastUserInputSeq: row.recovery_last_continuation_seq,
      },
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createCoordinator(input: CreateCoordinatorInput): Task {
    const now = input.createdAt ?? Date.now();
    this.db.prepare(`
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, skill_path,
        lifecycle_status, execution_status, reason, coordinator_prompt,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'coordinator', ?, ?, 'pending', 'unbound', NULL, ?, ?, ?)
    `).run(input.id, input.projectId, input.sourceId, input.contextDirectory, input.skillPath, input.prompt, now, now);
    this.updateThreadIndex(input.id, null);
    return this.task(input.id);
  }

  createWorker(input: CreateWorkerInput): Task {
    const now = input.createdAt ?? Date.now();
    const displayTitle = typeof input.displayTitle === 'string' && input.displayTitle.trim().length > 0
      ? input.displayTitle.trim()
      : null;
    const accessMode: WorkerAccessMode = input.accessMode ?? 'read-write';
    const dispatchContextJson = input.dispatchContext
      ? JSON.stringify(dispatchContextManifestSchema.parse(input.dispatchContext))
      : null;
    this.db.prepare(`
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, skill_path,
        lifecycle_status, execution_status, reason,
        delegation_prompt, display_title, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        issue_id, business_task_id, predecessor_actor_id,
        execution_backend, execution_model, execution_effort, execution_node,
        access_mode, dispatch_context_json,
        created_at, updated_at
      ) VALUES (?, ?, ?, 'worker', ?, ?, 'pending', 'unbound', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id, input.projectId, input.sourceId, input.contextDirectory, input.skillPath,
      input.prompt, displayTitle, input.dispatchedAt, input.dispatchRequestId, input.dispatchedByActorId,
      input.issueId ?? null, input.businessTaskId ?? null, input.predecessorActorId ?? null,
      input.execution.backend, input.execution.model, input.execution.reasoningEffort, normalizeExecutionNode(input.execution.node),
      accessMode, dispatchContextJson,
      now, now,
    );
    this.updateThreadIndex(input.id, null);
    return this.task(input.id);
  }

  coordinatorReasoningEffort(actorId: string): ReasoningEffort | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare("SELECT execution_effort FROM actors WHERE id = ? AND role = 'coordinator'").get(actorId) as
      | { execution_effort?: unknown }
      | undefined;
    if (!row || typeof row.execution_effort !== 'string') return null;
    return reasoningEffortSchema.parse(row.execution_effort);
  }

  allCoordinatorReasoningEfforts(): Map<string, ReasoningEffort> {
    const map = new Map<string, ReasoningEffort>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(
      "SELECT id, execution_effort FROM actors WHERE role = 'coordinator' AND execution_effort IS NOT NULL",
    ).all() as Array<{ id: string; execution_effort: string }>;
    for (const row of rows) {
      map.set(row.id, reasoningEffortSchema.parse(row.execution_effort));
    }
    return map;
  }

  updateReasoningEffort(
    actorId: string,
    effort: ReasoningEffort,
    updatedAt: number,
  ): { role: 'coordinator' | 'worker'; previousEffort: ReasoningEffort | null; nextEffort: ReasoningEffort } {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT role, execution_effort FROM actors WHERE id = ?').get(actorId) as
        | { role?: unknown; execution_effort?: unknown }
        | undefined;
      if (!row || (row.role !== 'coordinator' && row.role !== 'worker')) {
        throw new Error(`Unknown task ${actorId}`);
      }
      const previousEffort = typeof row.execution_effort === 'string'
        ? reasoningEffortSchema.parse(row.execution_effort)
        : null;
      this.db.prepare('UPDATE actors SET execution_effort = ?, updated_at = ? WHERE id = ?')
        .run(effort, updatedAt, actorId);
      return { role: row.role, previousEffort, nextEffort: effort };
    });
  }

  saveTask(task: Task): void {
    const existingRaw = this.db.prepare('SELECT * FROM actors WHERE id = ?').get(task.id);
    if (!existingRaw) throw new Error(`Unknown task ${task.id}`);
    const existing = actorRowSchema.parse(existingRaw);
    if (existing.role === 'worker') {
      const currentProfile = storedProfile(existing.execution_backend!, existing.execution_node, existing.execution_model!, existing.execution_effort!);
      const currentSource = {
        kind: 'dispatch' as const,
        coordinatorTaskId: existing.dispatched_by_actor_id!,
        requestId: existing.dispatch_request_id!,
      };
      if (!task.workerExecution
        || !isDeepStrictEqual(currentProfile, task.workerExecution.profile)
        || !isDeepStrictEqual(currentSource, task.workerExecution.source)) {
        throw new Error('Worker execution identity is immutable');
      }
      const existingMigrations = this.loadWorkerMigrations(task.id);
      if (!isDeepStrictEqual(existingMigrations, task.workerExecution.migrations ?? [])) {
        throw new Error('Worker execution identity is immutable');
      }
    }
    const threadBackend = task.threadId !== null ? (task.threadBackend ?? 'codex') : null;
    const threadNode = task.threadId !== null ? normalizeExecutionNode(task.threadNode) : null;
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE actors SET
          lifecycle_status = ?,
          execution_status = ?,
          reason = ?,
          chat_id = ?,
          thread_id = ?,
          thread_backend = ?,
          thread_node = ?,
          turn_id = ?,
          last_handled_turn_id = ?,
          recovery_attempts = ?,
          recovery_next_attempt_at = ?,
          recovery_last_error = ?,
          recovery_interrupted_turn_id = ?,
          recovery_last_continuation_seq = ?,
          updated_at = ?
        WHERE id = ?
      `).run(
        task.status,
        task.executionStatus,
        task.reason,
        task.chatId,
        task.threadId,
        threadBackend,
        threadNode,
        task.turnId,
        task.lastHandledTurnId,
        task.recovery.attempts,
        task.recovery.nextAttemptAt,
        task.recovery.lastError,
        task.recovery.interruptedTurnId,
        task.recovery.lastUserInputSeq,
        task.updatedAt,
        task.id,
      );
      this.replacePendingRequests(task.id, task.requests);
    });
    this.updateThreadIndex(task.id, task.threadId);
  }

  replacePendingRequests(actorId: string, requests: readonly PendingRequest[]): void {
    const now = Date.now();
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM actor_pending_requests WHERE actor_id = ?').run(actorId);
      const insert = this.db.prepare(`
        INSERT INTO actor_pending_requests (
          actor_id, connection_epoch, request_id, thread_id, turn_id,
          kind, prompt, method, payload_json, is_blocking, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const req of requests) {
        insert.run(
          actorId,
          req.connectionEpoch,
          req.id,
          req.threadId,
          req.turnId,
          req.kind,
          req.prompt,
          req.method,
          JSON.stringify(req.payload ?? null),
          req.isBlocking ? 1 : 0,
          now,
        );
      }
    });
  }

  tasks(): Task[] {
    if (!this.db.isAvailable()) return [];
    const rows = this.db.prepare('SELECT * FROM actors ORDER BY created_at ASC, rowid ASC').all();
    if (!rows.length) return [];
    const preloaded = {
      pendingRequestsByActor: this.loadAllPendingRequestsByActor(),
      workerMigrationsByActor: this.loadAllWorkerMigrationsByActor(),
    };
    return rows.map(row => this.hydrateTask(actorRowSchema.parse(row), preloaded));
  }

  task(id: string): Task {
    const row = this.db.prepare('SELECT * FROM actors WHERE id = ?').get(id);
    if (!row) throw new Error(`Unknown task ${id}`);
    return this.hydrateTask(actorRowSchema.parse(row));
  }

  findTask(id: string): Task | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT * FROM actors WHERE id = ?').get(id);
    return row ? this.hydrateTask(actorRowSchema.parse(row)) : null;
  }

  taskForSource(sourceId: string): Task | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT * FROM actors WHERE source_id = ?').get(sourceId);
    return row ? this.hydrateTask(actorRowSchema.parse(row)) : null;
  }

  taskForChat(chatId: string): Task | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT * FROM actors WHERE chat_id = ?').get(chatId);
    return row ? this.hydrateTask(actorRowSchema.parse(row)) : null;
  }

  taskForThread(threadId: string): Task | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT * FROM actors WHERE thread_id = ?').get(threadId);
    return row ? this.hydrateTask(actorRowSchema.parse(row)) : null;
  }

  taskIdForThread(threadId: string): string | null {
    return this.actorIdsByThread.get(threadId) ?? null;
  }

  membership(actorId: string): { projectId: string; role: 'coordinator' | 'worker'; issueId?: string } | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT project_id, role, issue_id FROM actors WHERE id = ?').get(actorId) as
      | { project_id?: unknown; role?: unknown; issue_id?: unknown }
      | undefined;
    if (!row || typeof row.project_id !== 'string' || (row.role !== 'coordinator' && row.role !== 'worker')) return null;
    return {
      projectId: row.project_id,
      role: row.role,
      ...(typeof row.issue_id === 'string' ? { issueId: row.issue_id } : {}),
    };
  }

  allMemberships(): Map<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }> {
    const map = new Map<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare('SELECT id, project_id, role, issue_id FROM actors').all() as Array<{
      id: string;
      project_id: string;
      role: 'coordinator' | 'worker';
      issue_id: string | null;
    }>;
    for (const row of rows) {
      map.set(row.id, {
        projectId: row.project_id,
        role: row.role,
        ...(typeof row.issue_id === 'string' ? { issueId: row.issue_id } : {}),
      });
    }
    return map;
  }

  projectMembers(projectId: string): { taskId: string; role: 'coordinator' | 'worker'; issueId?: string }[] {
    if (!this.db.isAvailable()) return [];
    const rows = this.db.prepare('SELECT id, role, issue_id FROM actors WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as { id: string; role: 'coordinator' | 'worker'; issue_id: string | null }[];
    return rows.map(row => ({
      taskId: row.id,
      role: row.role,
      ...(row.issue_id !== null ? { issueId: row.issue_id } : {}),
    }));
  }

  coordinatorIdForProject(projectId: string): string | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare("SELECT id FROM actors WHERE project_id = ? AND role = 'coordinator'").get(projectId) as { id?: unknown } | undefined;
    return typeof row?.id === 'string' ? row.id : null;
  }

  assignBusinessTask(actorId: string, businessTaskId: string): void {
    this.db.prepare("UPDATE actors SET business_task_id = ? WHERE id = ? AND role = 'worker'").run(businessTaskId, actorId);
  }

  linkPredecessor(actorId: string, predecessorActorId: string): void {
    this.db.prepare("UPDATE actors SET predecessor_actor_id = ? WHERE id = ? AND role = 'worker'").run(predecessorActorId, actorId);
  }

  groupGeneration(actorId: string): number {
    const row = this.db.prepare('SELECT group_generation FROM actors WHERE id = ?').get(actorId) as { group_generation?: unknown } | undefined;
    if (!row || typeof row.group_generation !== 'number') throw new Error(`Unknown task ${actorId}`);
    return row.group_generation;
  }

  bindGroup(actorId: string, chatId: string, backfillStartMs: number): void {
    this.db.transaction(() => {
      const now = Date.now();
      this.db.prepare('UPDATE actors SET chat_id = ?, updated_at = ? WHERE id = ?').run(chatId, now, actorId);
      this.db.prepare(`
        INSERT INTO group_backfill_state (actor_id, cursor_ms)
        VALUES (?, ?)
        ON CONFLICT(actor_id) DO UPDATE SET cursor_ms = excluded.cursor_ms
      `).run(actorId, backfillStartMs);
    });
  }

  retireGroup(actorId: string, chatId: string): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT chat_id, group_generation FROM actors WHERE id = ?').get(actorId) as
        | { chat_id?: unknown; group_generation?: unknown }
        | undefined;
      if (!row || row.chat_id !== chatId || typeof row.group_generation !== 'number') return false;
      const now = Date.now();
      this.db.prepare(`
        INSERT INTO retired_groups (actor_id, generation, chat_id, retired_at)
        VALUES (?, ?, ?, ?)
      `).run(actorId, row.group_generation, chatId, now);
      this.db.prepare(`
        UPDATE actors SET chat_id = NULL, group_generation = group_generation + 1, updated_at = ?
        WHERE id = ?
      `).run(now, actorId);
      return true;
    });
  }

  isRetiredGroupChat(chatId: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare('SELECT 1 FROM retired_groups WHERE chat_id = ? LIMIT 1').get(chatId) !== undefined;
  }

  backfillState(actorId: string, fallbackCursorMs: number): BackfillState {
    const raw = this.db.prepare('SELECT * FROM group_backfill_state WHERE actor_id = ?').get(actorId);
    if (!raw) return { cursorMs: fallbackCursorMs, failure: null };
    const row = backfillRowSchema.parse(raw);
    return {
      cursorMs: row.cursor_ms,
      failure: row.failure_episode_id !== null && row.failure_started_at !== null && row.failure_count > 0
        ? {
          episodeId: row.failure_episode_id,
          startedAt: row.failure_started_at,
          failures: row.failure_count,
          recoveredCount: row.recovered_count,
        }
        : null,
    };
  }

  recordBackfillSuccess(actorId: string, cursorMs: number): void {
    this.db.prepare(`
      INSERT INTO group_backfill_state (actor_id, cursor_ms, failure_episode_id, failure_started_at, failure_count, recovered_count)
      VALUES (?, ?, NULL, NULL, 0, 0)
      ON CONFLICT(actor_id) DO UPDATE SET
        cursor_ms = excluded.cursor_ms,
        failure_episode_id = NULL,
        failure_started_at = NULL,
        failure_count = 0,
        recovered_count = 0
    `).run(actorId, cursorMs);
  }

  recordBackfillFailure(actorId: string, defaultCursorMs: number, failure: BackfillFailureState): void {
    this.db.prepare(`
      INSERT INTO group_backfill_state (actor_id, cursor_ms, failure_episode_id, failure_started_at, failure_count, recovered_count)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET
        failure_episode_id = excluded.failure_episode_id,
        failure_started_at = excluded.failure_started_at,
        failure_count = excluded.failure_count,
        recovered_count = excluded.recovered_count
    `).run(actorId, defaultCursorMs, failure.episodeId, failure.startedAt, failure.failures, failure.recoveredCount);
  }

  sessionGeneration(actorId: string): number {
    const row = this.db.prepare('SELECT session_generation FROM actors WHERE id = ?').get(actorId) as { session_generation?: unknown } | undefined;
    if (!row || typeof row.session_generation !== 'number') throw new Error(`Unknown task ${actorId}`);
    return row.session_generation;
  }

  lastRotatedGeneration(actorId: string): number | null {
    const row = this.db.prepare('SELECT last_rotated_generation FROM actors WHERE id = ?').get(actorId) as { last_rotated_generation?: unknown } | undefined;
    if (!row) throw new Error(`Unknown task ${actorId}`);
    return typeof row.last_rotated_generation === 'number' ? row.last_rotated_generation : null;
  }

  coordinatorRotationState(actorId: string): {
    sessionGeneration: number;
    lastRotatedGeneration: number | null;
    sessionTurnCount: number;
    turnId: string | null;
  } {
    const row = this.db.prepare(
      'SELECT session_generation, last_rotated_generation, session_turn_count, turn_id FROM actors WHERE id = ?',
    ).get(actorId) as {
      session_generation?: unknown;
      last_rotated_generation?: unknown;
      session_turn_count?: unknown;
      turn_id?: unknown;
    } | undefined;
    if (!row || typeof row.session_generation !== 'number') throw new Error(`Unknown task ${actorId}`);
    return {
      sessionGeneration: row.session_generation,
      lastRotatedGeneration: typeof row.last_rotated_generation === 'number' ? row.last_rotated_generation : null,
      sessionTurnCount: typeof row.session_turn_count === 'number' ? row.session_turn_count : 0,
      turnId: typeof row.turn_id === 'string' ? row.turn_id : null,
    };
  }

  deliveredInstructionsHash(actorId: string): string | null {
    const row = this.db.prepare('SELECT delivered_instructions_hash FROM actors WHERE id = ?').get(actorId) as { delivered_instructions_hash?: unknown } | undefined;
    if (!row) throw new Error(`Unknown task ${actorId}`);
    return typeof row.delivered_instructions_hash === 'string' ? row.delivered_instructions_hash : null;
  }

  setDeliveredInstructionsHash(actorId: string, hash: string | null): void {
    this.db.prepare('UPDATE actors SET delivered_instructions_hash = ? WHERE id = ?').run(hash, actorId);
  }

  lastFinalSummary(actorId: string): string | null {
    const row = this.db.prepare('SELECT last_final_summary FROM actors WHERE id = ?').get(actorId) as { last_final_summary?: unknown } | undefined;
    if (!row) return null;
    return typeof row.last_final_summary === 'string' ? row.last_final_summary : null;
  }

  setLastFinalSummary(actorId: string, summary: string): void {
    this.db.prepare('UPDATE actors SET last_final_summary = ? WHERE id = ?').run(summary, actorId);
  }

  recordCoordinatorCompletedTurn(actorId: string, turnId: string): void {
    this.db.prepare(`
      UPDATE actors
      SET session_turn_count = session_turn_count + 1,
          last_counted_turn_id = ?
      WHERE id = ?
        AND role = 'coordinator'
        AND (last_counted_turn_id IS NULL OR last_counted_turn_id != ?)
    `).run(turnId, actorId, turnId);
  }

  coordinatorTurnCount(actorId: string): number {
    const row = this.db.prepare('SELECT session_turn_count FROM actors WHERE id = ?').get(actorId) as { session_turn_count?: unknown } | undefined;
    return typeof row?.session_turn_count === 'number' ? row.session_turn_count : 0;
  }

  coordinatorSessionWorkload(actorId: string, threadId: string): CoordinatorSessionWorkload {
    const completedTurns = this.coordinatorTurnCount(actorId);
    const evRow = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN kind = 'tool_end' THEN 1 ELSE 0 END), 0) AS tool_calls,
        COALESCE(SUM(LENGTH(text)), 0) AS event_chars
      FROM execution_events
      WHERE actor_id = ? AND thread_id = ?
    `).get(actorId, threadId) as { tool_calls?: unknown; event_chars?: unknown } | undefined;
    const archivedRow = this.db.prepare(
      'SELECT COALESCE(MAX(archived_at), 0) AS last_archived_at FROM actor_thread_history WHERE actor_id = ?',
    ).get(actorId) as { last_archived_at?: unknown } | undefined;
    const sinceArchivedAt = typeof archivedRow?.last_archived_at === 'number' ? archivedRow.last_archived_at : 0;
    const inputRow = this.db.prepare(`
      SELECT COALESCE(SUM(LENGTH(text)), 0) AS input_chars
      FROM actor_mailbox
      WHERE actor_id = ? AND status = 'delivered' AND updated_at > ?
    `).get(actorId, sinceArchivedAt) as { input_chars?: unknown } | undefined;
    const toolCalls = typeof evRow?.tool_calls === 'number' ? evRow.tool_calls : 0;
    const eventChars = typeof evRow?.event_chars === 'number' ? evRow.event_chars : 0;
    const inputChars = typeof inputRow?.input_chars === 'number' ? inputRow.input_chars : 0;
    return {
      completedTurns,
      toolCalls,
      eventChars,
      inputChars,
      totalChars: eventChars + inputChars,
    };
  }

  rotateCoordinatorSession(actorId: string, archivedThreadId: string, archivedRoute: ExecutionRoute): number {
    return this.db.transaction(() => {
      const currentGen = this.sessionGeneration(actorId);
      const nextGen = currentGen + 1;
      const now = Date.now();
      this.db.prepare(`
        INSERT OR IGNORE INTO actor_thread_history (thread_id, actor_id, backend, node, session_generation, archive_reason, archived_at)
        VALUES (?, ?, ?, ?, ?, 'coordinator_rotation', ?)
      `).run(archivedThreadId, actorId, archivedRoute.backend, archivedRoute.node, currentGen, now);
      this.db.prepare(`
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
          updated_at = ?
        WHERE id = ? AND role = 'coordinator'
      `).run(nextGen, nextGen, now, actorId);
      this.updateThreadIndex(actorId, null);
      return nextGen;
    });
  }

  archivedThread(threadId: string): ArchivedThreadRecord | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM actor_thread_history WHERE thread_id = ?').get(threadId);
    if (!raw) return null;
    const row = threadHistoryRowSchema.parse(raw);
    return {
      threadId: row.thread_id,
      actorId: row.actor_id,
      backend: row.backend,
      node: normalizeExecutionNode(row.node),
      sessionGeneration: row.session_generation,
      archiveReason: row.archive_reason,
      archivedAt: row.archived_at,
    };
  }

  resolveThreadRoute(threadId: string): ExecutionRoute | null {
    if (!this.db.isAvailable()) return null;
    const query = this.db.dbSchemaVersion >= 9
      ? 'SELECT thread_backend, thread_node FROM actors WHERE thread_id = ?'
      : 'SELECT thread_backend FROM actors WHERE thread_id = ?';
    const active = this.db.prepare(query).get(threadId) as
      { thread_backend?: unknown; thread_node?: unknown } | undefined;
    if (typeof active?.thread_backend === 'string' && isSupportedExecutionBackend(active.thread_backend)) {
      return {
        backend: active.thread_backend,
        node: normalizeExecutionNode(typeof active.thread_node === 'string' ? active.thread_node : null),
      };
    }
    const archived = this.archivedThread(threadId);
    return archived ? { backend: archived.backend, node: archived.node } : null;
  }

  findMigration(actorId: string, requestId: string): SavedMigrationRecord | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM execution_migrations WHERE actor_id = ? AND request_id = ?').get(actorId, requestId);
    if (!raw) return null;
    const row = migrationRowSchema.parse(raw);
    const { from, to } = savedMigrationProfiles(row);
    return {
      id: row.id,
      actorId: row.actor_id,
      requestId: row.request_id,
      fingerprint: row.fingerprint,
      operatorActor: row.operator_actor,
      reason: row.reason,
      forceOfflineAbandon: row.force_offline_abandon === 1,
      fromProfile: from,
      toProfile: to,
      previousThreadId: row.previous_thread_id,
      previousThreadBackend: row.previous_thread_backend,
      previousThreadNode: row.previous_thread_node ?? (row.previous_thread_id !== null ? DEFAULT_EXECUTION_NODE : null),
      generation: row.new_generation,
      migratedAt: row.migrated_at,
    };
  }

  commitExecutionMigration(input: {
    actorId: string;
    role: 'coordinator' | 'worker';
    requestId: string;
    fingerprint: string;
    operatorActor: string;
    reason: string | null;
    forceOfflineAbandon: boolean;
    fromProfile: ExecutionProfile | null;
    toProfile: ExecutionProfile;
    oldThreadId: string | null;
    oldThreadRoute: ExecutionRoute | null;
    now: number;
  }): number {
    return this.db.transaction(() => {
      const currentGen = this.sessionGeneration(input.actorId);
      const nextGen = currentGen + 1;
      if (input.oldThreadId && input.oldThreadRoute) {
        this.db.prepare(`
          INSERT OR IGNORE INTO actor_thread_history (thread_id, actor_id, backend, node, session_generation, archive_reason, archived_at)
          VALUES (?, ?, ?, ?, ?, 'execution_migration', ?)
        `).run(input.oldThreadId, input.actorId, input.oldThreadRoute.backend, input.oldThreadRoute.node, currentGen, input.now);
      }
      if (input.role === 'worker') {
        this.db.prepare(`
          UPDATE actors SET
            thread_id = NULL,
            thread_backend = NULL,
            thread_node = NULL,
            turn_id = NULL,
            last_handled_turn_id = NULL,
            delivered_instructions_hash = NULL,
            session_generation = ?,
            execution_backend = ?,
            execution_model = ?,
            execution_effort = ?,
            execution_node = ?,
            execution_status = 'unbound',
            lifecycle_status = 'paused',
            reason = ?,
            recovery_attempts = 0,
            recovery_next_attempt_at = NULL,
            recovery_last_error = NULL,
            recovery_interrupted_turn_id = NULL,
            recovery_last_continuation_seq = NULL,
            updated_at = ?
          WHERE id = ? AND role = 'worker'
        `).run(
          nextGen,
          input.toProfile.backend,
          input.toProfile.model,
          input.toProfile.reasoningEffort,
          normalizeExecutionNode(input.toProfile.node),
          input.reason ?? 'Execution backend migrated; awaiting explicit resume',
          input.now,
          input.actorId,
        );
      } else {
        this.db.prepare(`
          UPDATE actors SET
            thread_id = NULL,
            thread_backend = NULL,
            thread_node = NULL,
            turn_id = NULL,
            last_handled_turn_id = NULL,
            delivered_instructions_hash = NULL,
            session_generation = ?,
            session_turn_count = 0,
            last_counted_turn_id = NULL,
            execution_status = 'unbound',
            lifecycle_status = 'paused',
            reason = ?,
            recovery_attempts = 0,
            recovery_next_attempt_at = NULL,
            recovery_last_error = NULL,
            recovery_interrupted_turn_id = NULL,
            recovery_last_continuation_seq = NULL,
            updated_at = ?
          WHERE id = ? AND role = 'coordinator'
        `).run(
          nextGen,
          input.reason ?? 'Execution backend migrated; awaiting explicit resume',
          input.now,
          input.actorId,
        );
      }
      this.db.prepare(`
        INSERT INTO execution_migrations (
          id, actor_id, request_id, fingerprint, operator_actor, reason, force_offline_abandon,
          from_backend, from_model, from_effort, from_node,
          to_backend, to_model, to_effort, to_node,
          previous_thread_id, previous_thread_backend, previous_thread_node, new_generation, migrated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        `migration:${input.actorId}:${input.requestId}`,
        input.actorId,
        input.requestId,
        input.fingerprint,
        input.operatorActor,
        input.reason,
        input.forceOfflineAbandon ? 1 : 0,
        input.fromProfile?.backend ?? null,
        input.fromProfile?.model ?? null,
        input.fromProfile?.reasoningEffort ?? null,
        input.fromProfile ? normalizeExecutionNode(input.fromProfile.node) : null,
        input.toProfile.backend,
        input.toProfile.model,
        input.toProfile.reasoningEffort,
        normalizeExecutionNode(input.toProfile.node),
        input.oldThreadId,
        input.oldThreadRoute?.backend ?? null,
        input.oldThreadRoute?.node ?? null,
        nextGen,
        input.now,
      );
      this.updateThreadIndex(input.actorId, null);
      return nextGen;
    });
  }

  readCompletion(actorId: string): TaskCompletionLedger {
    if (!this.db.isAvailable()) {
      return { taskId: actorId, projectId: null, lifecycle: { kind: 'open' }, completionHistory: [], predecessorTaskId: null };
    }
    const actorRaw = this.db.prepare('SELECT project_id, completion_state, predecessor_actor_id FROM actors WHERE id = ?').get(actorId) as
      | { project_id: string; completion_state: 'open' | 'delivered' | 'terminated'; predecessor_actor_id: string | null }
      | undefined;
    if (!actorRaw) {
      return { taskId: actorId, projectId: null, lifecycle: { kind: 'open' }, completionHistory: [], predecessorTaskId: null };
    }
    const rows = this.db.prepare('SELECT * FROM actor_completions WHERE actor_id = ? ORDER BY completed_at ASC, rowid ASC')
      .all(actorId)
      .map(raw => completionRowSchema.parse(raw));
    const history = rows.map(row => ({
      kind: 'completed' as const,
      outcome: row.outcome,
      deliveryReady: row.outcome === 'delivered' && row.delivery_ready === 1,
      summary: row.summary,
      deliveryReferences: z.array(z.string()).parse(JSON.parse(row.delivery_references_json)),
      at: row.completed_at,
      operationId: row.operation_id,
      inboxSequence: row.inbox_watermark_seq,
      pendingInputIds: z.array(z.string()).parse(JSON.parse(row.retained_pending_input_ids_json)),
      requestId: row.request_id,
      callerId: row.caller_actor_id,
    }));
    const latest = history.at(-1);
    const lifecycle = actorRaw.completion_state !== 'open' && latest
      ? {
        kind: 'completed' as const,
        outcome: latest.outcome,
        deliveryReady: latest.deliveryReady,
        summary: latest.summary,
        deliveryReferences: latest.deliveryReferences,
        at: latest.at,
        operationId: latest.operationId,
        inboxSequence: latest.inboxSequence,
        pendingInputIds: latest.pendingInputIds,
      }
      : { kind: 'open' as const };
    return taskCompletionSchema.parse({
      taskId: actorId,
      projectId: history.length ? actorRaw.project_id : null,
      lifecycle,
      completionHistory: history,
      predecessorTaskId: actorRaw.predecessor_actor_id,
    });
  }

  isCompleted(actorId: string): boolean {
    if (!this.db.isAvailable()) return false;
    const row = this.db.prepare('SELECT completion_state FROM actors WHERE id = ?').get(actorId) as { completion_state?: unknown } | undefined;
    return row?.completion_state === 'delivered' || row?.completion_state === 'terminated';
  }

  latestCompletionWatermark(actorId: string): { outcome: 'delivered' | 'terminated'; inboxSequence: number; at: number } | null {
    if (!this.db.isAvailable()) return null;
    const actor = this.db.prepare('SELECT completion_state FROM actors WHERE id = ?').get(actorId) as
      | { completion_state?: unknown }
      | undefined;
    if (actor?.completion_state !== 'delivered' && actor?.completion_state !== 'terminated') return null;
    const row = this.db.prepare(
      'SELECT outcome, inbox_watermark_seq, completed_at FROM actor_completions WHERE actor_id = ? ORDER BY completed_at DESC, rowid DESC LIMIT 1',
    ).get(actorId) as { outcome?: unknown; inbox_watermark_seq?: unknown; completed_at?: unknown } | undefined;
    if (!row || (row.outcome !== 'delivered' && row.outcome !== 'terminated') || typeof row.inbox_watermark_seq !== 'number') {
      return null;
    }
    return {
      outcome: row.outcome,
      inboxSequence: row.inbox_watermark_seq,
      at: typeof row.completed_at === 'number' ? row.completed_at : 0,
    };
  }

  isBusinessTaskHistorical(actorId: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare(
      "SELECT 1 FROM actors a JOIN business_tasks b ON b.id = a.business_task_id WHERE a.id = ? AND b.lifecycle_kind = 'historical' LIMIT 1",
    ).get(actorId) !== undefined;
  }

  reopenCompletion(actorId: string): void {
    this.db.transaction(() => {
      const now = Date.now();
      this.db.prepare("UPDATE actors SET completion_state = 'open', updated_at = ? WHERE id = ?").run(now, actorId);
      const actor = this.db.prepare('SELECT business_task_id FROM actors WHERE id = ?').get(actorId) as
        | { business_task_id: string | null }
        | undefined;
      if (actor?.business_task_id) {
        this.db.prepare(`
          UPDATE business_tasks
          SET delivery_state = 'none', delivery_state_at = NULL, updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
          WHERE id = ? AND delivery_state = 'queued'
        `).run(now, now, actor.business_task_id);
      }
    });
  }

  pauseActorOffline(actorId: string, reason = 'Operator paused'): { actorId: string; status: Task['status']; heldInputs: number; reason: string } {
    return this.db.transaction(() => {
      const task = this.task(actorId);
      const now = Date.now();
      task.status = 'paused';
      task.reason = reason;
      task.recovery.nextAttemptAt = null;
      task.updatedAt = now;
      this.saveTask(task);
      const heldInputs = Number(this.db.prepare(
        "UPDATE actor_mailbox SET status = 'held', updated_at = ? WHERE actor_id = ? AND status = 'pending'",
      ).run(now, task.id).changes);
      return { actorId: task.id, status: task.status, heldInputs, reason };
    });
  }

  resumeActorOffline(actorId: string): { actorId: string; previousStatus: Task['status']; status: Task['status']; resumedInputs: number } {
    return this.db.transaction(() => {
      const task = this.task(actorId);
      const previousStatus = task.status;
      if (previousStatus !== 'paused' && previousStatus !== 'failed') {
        return { actorId: task.id, previousStatus, status: task.status, resumedInputs: 0 };
      }
      const now = Date.now();
      task.status = task.threadId ? 'idle' : 'pending';
      task.reason = null;
      task.recovery = { attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null };
      task.updatedAt = now;
      this.saveTask(task);
      const resumedInputs = Number(this.db.prepare(
        "UPDATE actor_mailbox SET status = 'pending', error = NULL, updated_at = ? WHERE actor_id = ? AND status = 'held'",
      ).run(now, task.id).changes);
      return { actorId: task.id, previousStatus, status: task.status, resumedInputs };
    });
  }

  recordCompletion(input: {
    taskId: string;
    callerId: string;
    projectId: string;
    requestId: string;
    outcome: 'delivered' | 'terminated';
    deliveryReady?: boolean;
    summary: string;
    deliveryReferences: string[];
    inboxSequence: number;
    pendingInputIds: string[];
    at?: number;
    operationId?: string;
  }): { operationId: string; taskId: string } {
    const deliveryReady = input.deliveryReady ?? false;
    if (input.outcome === 'terminated' && deliveryReady) {
      throw new Error('deliveryReady cannot be true when outcome is "terminated"');
    }
    return this.db.transaction(() => {
      const actor = this.db.prepare('SELECT project_id, role, business_task_id FROM actors WHERE id = ?').get(input.taskId) as
        | { project_id: string; role: string; business_task_id: string | null }
        | undefined;
      if (!actor) throw new Error(`Unknown task ${input.taskId}`);
      if (actor.project_id !== input.projectId) throw new Error('Task project identity changed');
      if (actor.role !== 'worker') throw new Error('Only workers can be completed');
      const existingRaw = this.db.prepare(
        'SELECT * FROM actor_completions WHERE actor_id = ? AND caller_actor_id = ? AND request_id = ?',
      ).get(input.taskId, input.callerId, input.requestId);
      if (existingRaw) {
        const existing = completionRowSchema.parse(existingRaw);
        const existingRefs = z.array(z.string()).parse(JSON.parse(existing.delivery_references_json));
        const existingDeliveryReady = existing.outcome === 'delivered' && existing.delivery_ready === 1;
        if (
          existing.outcome !== input.outcome
          || existingDeliveryReady !== deliveryReady
          || existing.summary !== input.summary
          || !isDeepStrictEqual(existingRefs, input.deliveryReferences)
        ) {
          throw new Error('Completion request has different content');
        }
        return { operationId: existing.operation_id, taskId: input.taskId };
      }
      const operationId = input.operationId ?? randomUUID();
      const at = input.at ?? Date.now();
      this.db.prepare(`
        INSERT INTO actor_completions (
          operation_id, actor_id, project_id, caller_actor_id, request_id,
          outcome, delivery_ready, summary, delivery_references_json, inbox_watermark_seq,
          retained_pending_input_ids_json, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        operationId,
        input.taskId,
        input.projectId,
        input.callerId,
        input.requestId,
        input.outcome,
        deliveryReady ? 1 : 0,
        input.summary,
        JSON.stringify(input.deliveryReferences),
        input.inboxSequence,
        JSON.stringify(input.pendingInputIds),
        at,
      );
      this.db.prepare('UPDATE actors SET completion_state = ?, updated_at = ? WHERE id = ?')
        .run(input.outcome, at, input.taskId);
      if (input.outcome === 'terminated') {
        this.db.prepare(`
          UPDATE actor_mailbox
          SET status = 'dropped',
              error = COALESCE(error, 'Dropped on worker termination'),
              updated_at = ?
          WHERE actor_id = ?
            AND seq <= ?
            AND status = 'pending'
        `).run(at, input.taskId, input.inboxSequence);
      }
      if (actor.business_task_id) {
        const biz = this.db.prepare('SELECT lifecycle_kind, delivery_state FROM business_tasks WHERE id = ?').get(actor.business_task_id) as
          | { lifecycle_kind: string; delivery_state: string }
          | undefined;
        if (biz && biz.lifecycle_kind === 'active') {
          if (input.outcome === 'delivered' && deliveryReady) {
            const hasBlockingWorker = this.db.prepare(`
              SELECT 1 FROM actors
              WHERE business_task_id = ?
                AND (
                  completion_state = 'open'
                  OR lifecycle_status IN ('running', 'pending', 'paused', 'failed')
                  OR execution_status IN ('running', 'interrupted', 'failed')
                )
              LIMIT 1
            `).get(actor.business_task_id) !== undefined;
            if (!hasBlockingWorker) {
              this.db.prepare(`
                UPDATE business_tasks
                SET delivery_state = 'queued',
                    delivery_state_at = ?,
                    updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
                WHERE id = ? AND lifecycle_kind = 'active'
              `).run(at, at, at, actor.business_task_id);
            }
          } else if (biz.delivery_state === 'queued') {
            this.db.prepare(`
              UPDATE business_tasks
              SET delivery_state = 'none',
                  delivery_state_at = NULL,
                  updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
              WHERE id = ? AND delivery_state = 'queued'
            `).run(at, at, actor.business_task_id);
          }
        }
      }
      return { operationId, taskId: input.taskId };
    });
  }

  operation(id: string): DurableOperation | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM durable_operations WHERE id = ?').get(id);
    if (!raw) return null;
    const row = operationRowSchema.parse(raw);
    return {
      id: row.id,
      task_id: row.actor_id,
      kind: row.kind,
      status: row.status,
      result: row.result,
      error: row.error,
      startedAt: row.started_at,
      updatedAt: row.updated_at,
    };
  }

  beginOperation(id: string, actorId: string, kind: string, startedAt = Date.now()): void {
    this.db.prepare(`
      INSERT INTO durable_operations (id, actor_id, kind, status, result, error, started_at, updated_at)
      VALUES (?, ?, ?, 'attempting', NULL, NULL, ?, ?)
    `).run(id, actorId, kind, startedAt, startedAt);
  }

  retryRejectedOperation(id: string): void {
    const result = this.db.prepare(`
      UPDATE durable_operations
      SET status = 'attempting', result = NULL, error = NULL, updated_at = ?
      WHERE id = ? AND status = 'uncertain' AND error = 'rejected'
    `).run(Date.now(), id);
    if (result.changes !== 1) throw new Error('Operation is not a rejected attempt');
  }

  finishOperation(id: string, result: string): void {
    this.db.prepare("UPDATE durable_operations SET status = 'confirmed', result = ?, error = NULL, updated_at = ? WHERE id = ?")
      .run(result, Date.now(), id);
  }

  uncertainOperation(id: string, error: string): void {
    this.db.prepare("UPDATE durable_operations SET status = 'uncertain', error = ?, updated_at = ? WHERE id = ?")
      .run(error, Date.now(), id);
  }

  deleteOperation(id: string): number {
    const result = this.db.prepare('DELETE FROM durable_operations WHERE id = ?').run(id);
    return Number(result.changes ?? 0);
  }

  abortCleanOperation(id: string): void {
    this.db.prepare("DELETE FROM durable_operations WHERE id = ? AND status = 'attempting'").run(id);
  }

  clearUncertainEmptyThreadOperations(actorId: string): number {
    const result = this.db.prepare(
      "DELETE FROM durable_operations WHERE actor_id = ? AND status = 'uncertain' AND result IS NULL AND (kind = 'thread' OR kind LIKE 'thread:%')",
    ).run(actorId);
    return Number(result.changes ?? 0);
  }

  private upsertExecutionEvent(input: {
    actorId: string; threadId: string; route: ExecutionRoute; turnId: string | null; itemId: string | null;
    key: string; kind: ExecutionEvent['kind']; label: string; text: string; isFinalAnswer?: boolean; createdAt: number | null;
  }): void {
    this.db.prepare(`
      INSERT INTO execution_events (
        actor_id, thread_id, thread_backend, thread_node, turn_id, item_id, event_key, seq, kind, label, text, is_final_answer, created_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        (SELECT COALESCE(MAX(seq), 0) + 1 FROM execution_events WHERE actor_id = ?),
        ?, ?, ?, ?, ?
      ) ON CONFLICT(actor_id, thread_id, event_key) DO UPDATE SET
        thread_backend = excluded.thread_backend,
        thread_node = excluded.thread_node,
        turn_id = excluded.turn_id,
        item_id = excluded.item_id,
        seq = CASE WHEN excluded.kind = 'plan_update' THEN excluded.seq ELSE execution_events.seq END,
        kind = excluded.kind,
        label = excluded.label,
        text = excluded.text,
        is_final_answer = excluded.is_final_answer,
        created_at = COALESCE(excluded.created_at, execution_events.created_at)
      WHERE NOT (
        (execution_events.kind = 'agent_message' AND excluded.kind IN ('agent_start', 'agent_delta'))
        OR (execution_events.kind = 'tool_end' AND excluded.kind = 'tool_start')
        OR (execution_events.kind = 'turn_end' AND excluded.kind = 'turn_start')
      )
    `).run(
      input.actorId, input.threadId, input.route.backend, input.route.node, input.turnId, input.itemId, input.key,
      input.actorId, input.kind, input.label, boundedExecutionText(input.text), input.isFinalAnswer ? 1 : 0, input.createdAt,
    );
  }

  private pruneExecutionEvents(actorId: string): void {
    this.db.prepare(`
      DELETE FROM execution_events
      WHERE actor_id = ? AND seq NOT IN (
        SELECT seq FROM execution_events WHERE actor_id = ? ORDER BY seq DESC LIMIT ?
      )
    `).run(actorId, actorId, executionEventRetentionLimit);
  }

  recordExecutionEvent(actorId: string, route: ExecutionRoute, event: ExecutionEvent): ExecutionEvent {
    if (event.kind === 'tool_output' || event.kind === 'agent_delta') return event;

    let effectiveEvent = event;
    if (event.kind === 'plan_update') {
      const incomingPlan = parseStoredExecutionPlan(event.text);
      if (!incomingPlan) return event;
      const key = executionKey(event);
      const isReconciled = Boolean(event.turnId?.startsWith('reconciled:'));
      if (isReconciled) {
        const latest = this.latestPlanEvent(actorId, event.threadId);
        const existingLatestPlan = latest ? parseStoredExecutionPlan(latest.text) : null;
        if (latest && existingLatestPlan && sameExecutionPlanSteps(existingLatestPlan, incomingPlan)) {
          return {
            ...event,
            turnId: latest.turnId,
            label: planEventLabel(existingLatestPlan),
            text: serializeExecutionPlan(existingLatestPlan),
            createdAt: latest.createdAt ?? existingLatestPlan.updatedAt,
          };
        }
      }

      const existingRow = this.db.prepare(
        'SELECT text FROM execution_events WHERE actor_id = ? AND thread_id = ? AND event_key = ?',
      ).get(actorId, event.threadId, key) as { text?: unknown } | undefined;
      let prevPlan = typeof existingRow?.text === 'string' ? parseStoredExecutionPlan(existingRow.text) : null;
      if (!prevPlan && isReconciled) {
        const latest = this.latestPlanEvent(actorId, event.threadId);
        if (latest) prevPlan = parseStoredExecutionPlan(latest.text);
      }

      const merged = mergeStoredExecutionPlan(prevPlan, incomingPlan);
      effectiveEvent = {
        ...event,
        label: planEventLabel(merged),
        text: serializeExecutionPlan(merged),
      };
    }

    this.upsertExecutionEvent({
      actorId,
      threadId: effectiveEvent.threadId,
      route,
      turnId: effectiveEvent.turnId,
      itemId: effectiveEvent.itemId,
      key: executionKey(effectiveEvent),
      kind: effectiveEvent.kind,
      label: effectiveEvent.label,
      text: effectiveEvent.text,
      isFinalAnswer: effectiveEvent.isFinalAnswer,
      createdAt: effectiveEvent.createdAt,
    });
    this.pruneExecutionEvents(actorId);
    return effectiveEvent;
  }

  recordExecutionHistory(actorId: string, threadId: string, route: ExecutionRoute, history: ExecutionHistory): void {
    if (this.db.readOnly || !history.length) return;
    this.db.transaction(() => {
      for (const entry of history) {
        if (entry.kind === 'tool_output') continue;
        this.upsertExecutionEvent({
          actorId,
          threadId,
          route,
          turnId: entry.turnId,
          itemId: entry.itemId,
          key: entry.key || executionKey({ ...entry, threadId }),
          kind: entry.kind,
          label: entry.label,
          text: entry.text,
          isFinalAnswer: entry.isFinalAnswer,
          createdAt: entry.createdAt,
        });
      }
      this.pruneExecutionEvents(actorId);
    });
  }

  completionStatsByActor(): Map<string, string> {
    const result = new Map<string, string>();
    if (!this.db.isAvailable()) return result;
    const readyPart = this.db.dbSchemaVersion >= 8 ? " || ':' || coalesce(sum(delivery_ready), 0)" : '';
    const rows = this.db.prepare(
      `SELECT actor_id, count(*) || ':' || coalesce(max(completed_at), 0) || ':' || coalesce(sum(length(summary)), 0)${readyPart} AS sig FROM actor_completions GROUP BY actor_id`,
    ).all() as { actor_id: string; sig: string }[];
    for (const row of rows) result.set(row.actor_id, row.sig);
    return result;
  }

  latestExecutionSeqByActor(): Map<string, number> {
    const result = new Map<string, number>();
    if (!this.db.isAvailable()) return result;
    // Use per-actor correlated max(seq) so SQLite performs one right-edge index seek on idx_execution_events_actor_seq.
    const rows = this.db.prepare(
      'SELECT a.id AS actor_id, coalesce((SELECT max(e.seq) FROM execution_events e WHERE e.actor_id = a.id), 0) AS max_seq FROM actors a WHERE a.thread_id IS NOT NULL',
    ).all() as { actor_id: string; max_seq: number }[];
    for (const row of rows) result.set(row.actor_id, row.max_seq);
    return result;
  }

  readExecutionEvents(
    actorId: string,
    options?: { threadId?: string | null; excludeThreadId?: string | null; excludeKinds?: readonly ExecutionEvent['kind'][] },
  ): VisibleExecution[] {
    if (!this.db.isAvailable() || options?.threadId === null) return [];
    const clauses = ['actor_id = ?'];
    const params: string[] = [actorId];
    if (options?.threadId !== undefined) {
      clauses.push('thread_id = ?');
      params.push(options.threadId);
    } else if (options?.excludeThreadId !== undefined && options.excludeThreadId !== null) {
      clauses.push('thread_id != ?');
      params.push(options.excludeThreadId);
    }
    if (options?.excludeKinds && options.excludeKinds.length > 0) {
      clauses.push(`kind NOT IN (${options.excludeKinds.map(() => '?').join(', ')})`);
      params.push(...options.excludeKinds);
    }
    const rows = this.db.prepare(`SELECT * FROM execution_events WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`).all(...params);
    return rows.map(visibleExecutionFromRow);
  }

  hasExecutionEvents(actorId: string, threadId: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare('SELECT 1 FROM execution_events WHERE actor_id = ? AND thread_id = ? LIMIT 1').get(actorId, threadId) !== undefined;
  }

  latestExecutionEvent(
    actorId: string,
    threadId: string | null,
    options?: { kinds?: readonly ExecutionEvent['kind'][]; nonEmptyText?: boolean },
  ): VisibleExecution | null {
    if (!this.db.isAvailable() || threadId === null) return null;
    if (options?.kinds && options.kinds.length === 0) return null;
    const clauses = ['actor_id = ?', 'thread_id = ?'];
    const params: string[] = [actorId, threadId];
    if (options?.kinds?.length) {
      clauses.push(`kind IN (${options.kinds.map(() => '?').join(', ')})`);
      params.push(...options.kinds);
    } else {
      clauses.push("kind != 'plan_update'");
    }
    if (options?.nonEmptyText) {
      clauses.push("trim(text, ' ' || char(9) || char(10) || char(13)) != ''");
    }
    const row = this.db.prepare(`SELECT * FROM execution_events WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT 1`)
      .get(...params);
    return row ? visibleExecutionFromRow(row) : null;
  }

  latestPlanEvent(actorId: string, threadId: string | null): VisibleExecution | null {
    if (!this.db.isAvailable() || threadId === null) return null;
    const row = this.db.prepare(
      "SELECT * FROM execution_events WHERE actor_id = ? AND thread_id = ? AND kind = 'plan_update' ORDER BY seq DESC LIMIT 1",
    ).get(actorId, threadId);
    return row ? visibleExecutionFromRow(row) : null;
  }

  latestPlanEventsByActor(): Map<string, VisibleExecution> {
    const map = new Map<string, VisibleExecution>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(`
      SELECT e.*
      FROM execution_events e
      INNER JOIN actors a
        ON a.id = e.actor_id AND a.thread_id = e.thread_id
      WHERE e.kind = 'plan_update'
        AND e.seq = (
          SELECT MAX(e2.seq)
          FROM execution_events e2
          WHERE e2.actor_id = e.actor_id
            AND e2.thread_id = e.thread_id
            AND e2.kind = 'plan_update'
        )
    `).all();
    for (const raw of rows) {
      const event = visibleExecutionFromRow(raw);
      map.set(event.taskId, event);
    }
    return map;
  }
}
