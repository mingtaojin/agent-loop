import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  deliverableInputSchema,
  deliverableSchema,
  requestSchema,
  taskCompletionSchema,
  textSchema,
  uniqueDeliverables,
  workerAssignmentStatusSchema,
  workerAuthorizationSchema,
  workerCompletionOutcomeSchema,
  type Deliverable,
  type DeliverableInput,
  type PendingRequest,
  type Task,
  type TaskCompletionLedger,
  type WorkerAssignmentStatus,
  type WorkerAuthorization,
  type WorkerCompletionOutcome,
} from '../domain.js';
import {
  executionNodeNameSchema,
  executionProfileSchema,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  reasoningEffortSchema,
  workerCapabilityProfileSchema,
  workerExecutionIdentitySchema,
  workerNodePoolSchema,
  workerPlacementSchema,
  workerQueuePrioritySchema,
  type ExecutionBackend,
  type ExecutionProfile,
  type ExecutionRoute,
  type ReasoningEffort,
  type WorkerCapabilityProfile,
  type WorkerExecutionIdentity,
  type WorkerExecutionMigration,
  type WorkerPlacement,
  type WorkerQueuePriority,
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
  display_title: z.string().nullable(),
  delegation_prompt: z.string().nullable(),
  dispatched_at: z.number().nullable(),
  dispatch_request_id: z.string().nullable(),
  dispatched_by_actor_id: z.string().nullable(),
  issue_id: z.string().nullable(),
  business_task_id: z.string().nullable(),
  predecessor_actor_id: z.string().nullable(),
  superseded_by_actor_id: z.string().nullable(),
  authorization_json: z.string().nullable(),
  execution_backend: z.enum(['codex', 'agy']).nullable(),
  execution_model: z.string().nullable(),
  execution_effort: z.enum(['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']).nullable(),
  execution_node: z.string().nullable(),
  candidate_nodes_json: z.string().nullable(),
  queue_priority: workerQueuePrioritySchema,
  queued_at: z.number().nullable(),
  chat_id: z.string().nullable(),
  group_generation: z.number(),
  thread_id: z.string().nullable(),
  thread_backend: z.enum(['codex', 'agy']).nullable(),
  thread_node: z.string().nullable(),
  turn_id: z.string().nullable(),
  last_handled_turn_id: z.string().nullable(),
  session_generation: z.number(),
  last_rotated_generation: z.number().nullable(),
  session_turn_count: z.number(),
  last_counted_turn_id: z.string().nullable(),
  delivered_instructions_hash: z.string().nullable(),
  last_final_summary: z.string().nullable(),
  tool_contract_version: z.number(),
  completion_state: workerAssignmentStatusSchema,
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
  outcome: workerCompletionOutcomeSchema,
  summary: z.string(),
  delivery_references_json: z.string(),
  inbox_watermark_seq: z.number(),
  retained_pending_input_ids_json: z.string(),
  superseded_by_actor_id: z.string().nullable(),
  completed_at: z.number(),
});

const threadHistoryRowSchema = z.object({
  thread_id: z.string(),
  actor_id: z.string(),
  backend: z.enum(['codex', 'agy']),
  node: z.string(),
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
  from_node: z.string().nullable(),
  to_backend: z.enum(['codex', 'agy']),
  to_model: z.string(),
  to_effort: z.enum(['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']),
  to_node: z.string(),
  previous_thread_id: z.string().nullable(),
  previous_thread_backend: z.string().nullable(),
  previous_thread_node: z.string().nullable(),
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
  thread_node: z.string(),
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

export interface CoordinatorRotationState {
  sessionGeneration: number;
  lastRotatedGeneration: number | null;
  sessionTurnCount: number;
  executionStatus: Task['executionStatus'];
  turnId: string | null;
}

const coordinatorRotationRowSchema = z.object({
  session_generation: z.number(),
  last_rotated_generation: z.number().nullable(),
  session_turn_count: z.number(),
  execution_status: actorRowSchema.shape.execution_status,
  turn_id: z.string().nullable(),
});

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

function storedProfile(backend: string, node: string | null, model: string, reasoningEffort: string): ExecutionProfile {
  return executionProfileSchema.parse({ backend, node: normalizeExecutionNode(node), model, reasoningEffort });
}

function savedMigrationProfiles(row: z.infer<typeof migrationRowSchema>): { from: ExecutionProfile | null; to: ExecutionProfile } {
  return {
    from: row.from_backend && row.from_model && row.from_effort ? storedProfile(row.from_backend, row.from_node, row.from_model, row.from_effort) : null,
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
  capability: WorkerCapabilityProfile;
  placement: WorkerPlacement;
  queuePriority?: WorkerQueuePriority;
  queuedAt?: number;
  issueId?: string | null;
  businessTaskId?: string | null;
  predecessorActorId?: string | null;
  authorization?: WorkerAuthorization | null;
  createdAt?: number;
}

export interface UpdateQueuedWorkerPatch {
  readonly priority?: WorkerQueuePriority;
  readonly candidateNodes?: readonly string[] | null;
  readonly prompt?: string;
  readonly hold?: boolean;
}

export interface WorkerPhysicalNodeEntry {
  readonly id: string;
  readonly projectId: string;
  readonly node: string;
}

export interface WorkerSlotPhysicalNodeOccupancy {
  readonly runningWorkers: WorkerPhysicalNodeEntry[];
  readonly suspendedWorkers: WorkerPhysicalNodeEntry[];
}

const nonNegativeIntSchema = z.number().int().nonnegative();

function visibleExecutionFromRow(raw: unknown): VisibleExecution {
  const row = raw as {
    actor_id: string;
    thread_id: string;
    turn_id: string | null;
    item_id: string | null;
    event_key: string;
    seq: number;
    kind: VisibleExecution['kind'];
    label: string;
    text: string;
    is_final_answer: number;
    created_at: number | null;
  };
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

  private parsePendingRequestRow(raw: unknown): PendingRequest {
    const row = pendingRequestRowSchema.parse(raw);
    return requestSchema.parse({
      id: row.request_id,
      threadId: row.thread_id,
      turnId: row.turn_id,
      kind: row.kind,
      prompt: row.prompt,
      method: row.method,
      payload: JSON.parse(row.payload_json),
      isBlocking: row.is_blocking === 1,
      connectionEpoch: row.connection_epoch,
    });
  }

  private loadPendingRequests(actorId: string): PendingRequest[] {
    return this.db.prepare('SELECT * FROM actor_pending_requests WHERE actor_id = ? ORDER BY observed_at ASC, request_id ASC')
      .all(actorId)
      .map(raw => this.parsePendingRequestRow(raw));
  }

  private loadAllPendingRequestsByActor(): Map<string, PendingRequest[]> {
    const grouped = new Map<string, PendingRequest[]>();
    const rows = this.db.prepare('SELECT * FROM actor_pending_requests ORDER BY actor_id ASC, observed_at ASC, request_id ASC').all();
    for (const raw of rows) {
      const actorId = (raw as { actor_id: string }).actor_id;
      const list = grouped.get(actorId);
      const req = this.parsePendingRequestRow(raw);
      if (list) list.push(req);
      else grouped.set(actorId, [req]);
    }
    return grouped;
  }

  private parseWorkerMigrationRow(raw: unknown): WorkerExecutionMigration | null {
    const row = migrationRowSchema.parse(raw);
    const { from, to } = savedMigrationProfiles(row);
    if (!from) return null;
    return {
      from,
      to,
      previousThreadId: row.previous_thread_id,
      previousThreadBackend: row.previous_thread_backend,
      previousThreadNode: row.previous_thread_node,
      requestId: row.request_id,
      actor: row.operator_actor,
      migratedAt: row.migrated_at,
    };
  }

  private loadWorkerMigrations(actorId: string): WorkerExecutionMigration[] {
    return this.db.prepare('SELECT * FROM execution_migrations WHERE actor_id = ? ORDER BY migrated_at ASC, new_generation ASC')
      .all(actorId)
      .flatMap(raw => {
        const parsed = this.parseWorkerMigrationRow(raw);
        return parsed ? [parsed] : [];
      });
  }

  private loadAllWorkerMigrationsByActor(): Map<string, WorkerExecutionMigration[]> {
    const grouped = new Map<string, WorkerExecutionMigration[]>();
    const rows = this.db.prepare('SELECT * FROM execution_migrations ORDER BY actor_id ASC, migrated_at ASC, new_generation ASC').all();
    for (const raw of rows) {
      const actorId = (raw as { actor_id: string }).actor_id;
      const parsed = this.parseWorkerMigrationRow(raw);
      if (!parsed) continue;
      const list = grouped.get(actorId);
      if (list) list.push(parsed);
      else grouped.set(actorId, [parsed]);
    }
    return grouped;
  }

  private hydrateTask(
    row: ActorRow,
    pendingByActor?: Map<string, PendingRequest[]>,
    migrationsByActor?: Map<string, WorkerExecutionMigration[]>,
  ): Task {
    const requests = pendingByActor ? (pendingByActor.get(row.id) ?? []) : this.loadPendingRequests(row.id);
    const source = row.role === 'coordinator'
      ? { kind: 'coordinator' as const, projectId: row.project_id, prompt: row.coordinator_prompt! }
      : {
        kind: 'dispatch' as const,
        projectId: row.project_id,
        prompt: row.delegation_prompt!,
        dispatchedAt: row.dispatched_at!,
        ...(row.display_title ? { title: row.display_title } : {}),
      };
    let workerExecution: WorkerExecutionIdentity | undefined;
    if (row.role === 'worker') {
      const migrations = migrationsByActor ? (migrationsByActor.get(row.id) ?? []) : this.loadWorkerMigrations(row.id);
      const placement: WorkerPlacement = row.execution_node !== null
        ? { kind: 'bound', node: row.execution_node }
        : {
          kind: 'unbound',
          candidateNodes: row.candidate_nodes_json !== null
            ? workerNodePoolSchema.parse(JSON.parse(row.candidate_nodes_json))
            : null,
        };
      workerExecution = workerExecutionIdentitySchema.parse({
        capability: {
          backend: row.execution_backend!,
          model: row.execution_model!,
          reasoningEffort: row.execution_effort!,
        },
        placement,
        queuePriority: row.queue_priority,
        queuedAt: row.queued_at!,
        source: {
          kind: 'dispatch',
          coordinatorTaskId: row.dispatched_by_actor_id!,
          requestId: row.dispatch_request_id!,
        },
        ...(migrations.length ? { migrations } : {}),
      });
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
      threadNode: row.thread_node,
      turnId: row.turn_id,
      ...(workerExecution ? { workerExecution } : {}),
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
        tool_contract_version, completion_state, created_at, updated_at
      ) VALUES (?, ?, ?, 'coordinator', ?, ?, 'pending', 'unbound', NULL, ?, ?, 'active', ?, ?)
    `).run(
      input.id,
      input.projectId,
      input.sourceId,
      input.contextDirectory,
      input.skillPath,
      input.prompt,
      CURRENT_TOOL_CONTRACT_VERSION,
      now,
      now,
    );
    this.updateThreadIndex(input.id, null);
    return this.task(input.id);
  }

  createWorker(input: CreateWorkerInput): Task {
    const now = input.createdAt ?? Date.now();
    const trimmedTitle = input.displayTitle?.trim() || null;
    const capability = workerCapabilityProfileSchema.parse(input.capability);
    const placement = workerPlacementSchema.parse(input.placement);
    const queuePriority = workerQueuePrioritySchema.parse(input.queuePriority ?? 'normal');
    const queuedAt = nonNegativeIntSchema.parse(input.queuedAt ?? input.dispatchedAt);
    const executionNode = placement.kind === 'bound' ? normalizeExecutionNode(placement.node) : null;
    const candidateNodesJson = placement.kind === 'unbound' && placement.candidateNodes !== null
      ? JSON.stringify(placement.candidateNodes)
      : null;
    const authorizationJson = input.authorization !== undefined && input.authorization !== null
      ? JSON.stringify(workerAuthorizationSchema.parse(input.authorization))
      : null;
    this.db.prepare(`
      INSERT INTO actors (
        id, project_id, source_id, role, context_directory, skill_path,
        lifecycle_status, execution_status, reason,
        display_title, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
        issue_id, business_task_id, predecessor_actor_id, authorization_json,
        execution_backend, execution_model, execution_effort, execution_node,
        candidate_nodes_json, queue_priority, queued_at,
        tool_contract_version, completion_state, created_at, updated_at
      ) VALUES (?, ?, ?, 'worker', ?, ?, 'pending', 'unbound', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
    `).run(
      input.id, input.projectId, input.sourceId, input.contextDirectory, input.skillPath,
      trimmedTitle, input.prompt, input.dispatchedAt, input.dispatchRequestId, input.dispatchedByActorId,
      input.issueId ?? null, input.businessTaskId ?? null, input.predecessorActorId ?? null, authorizationJson,
      capability.backend, capability.model, capability.reasoningEffort, executionNode,
      candidateNodesJson, queuePriority, queuedAt,
      CURRENT_TOOL_CONTRACT_VERSION, now, now,
    );
    this.updateThreadIndex(input.id, null);
    return this.task(input.id);
  }

  bindWorkerNode(actorId: string, node: string, now: number): Task {
    const normalizedNode = executionNodeNameSchema.parse(normalizeExecutionNode(node));
    const timestamp = nonNegativeIntSchema.parse(now);
    return this.db.transaction(() => {
      const row = this.db.prepare(
        'SELECT role, execution_node, thread_id FROM actors WHERE id = ?',
      ).get(actorId) as { role?: unknown; execution_node?: unknown; thread_id?: unknown } | undefined;
      if (!row) throw new Error(`Unknown task ${actorId}`);
      if (row.role !== 'worker') throw new Error(`Cannot bind execution node on non-worker task ${actorId}`);
      if (row.execution_node !== null) {
        throw new Error(`Worker ${actorId} is already bound to node "${String(row.execution_node)}"`);
      }
      if (row.thread_id !== null) {
        throw new Error(`Worker ${actorId} already has thread "${String(row.thread_id)}"`);
      }
      const result = this.db.prepare(`
        UPDATE actors
        SET execution_node = ?, updated_at = ?
        WHERE id = ? AND role = 'worker' AND execution_node IS NULL AND thread_id IS NULL
      `).run(normalizedNode, timestamp, actorId);
      if (result.changes !== 1) {
        throw new Error(`Failed to bind worker ${actorId} to node "${normalizedNode}"`);
      }
      return this.task(actorId);
    });
  }

  unbindWorkerNode(actorId: string, now: number): Task {
    const timestamp = nonNegativeIntSchema.parse(now);
    return this.db.transaction(() => {
      const row = this.db.prepare(
        'SELECT role, thread_id FROM actors WHERE id = ?',
      ).get(actorId) as { role?: unknown; thread_id?: unknown } | undefined;
      if (!row) throw new Error(`Unknown task ${actorId}`);
      if (row.role !== 'worker') throw new Error(`Cannot unbind execution node on non-worker task ${actorId}`);
      if (row.thread_id !== null) {
        throw new Error(`Cannot unbind worker ${actorId}: thread "${String(row.thread_id)}" already exists`);
      }
      const result = this.db.prepare(`
        UPDATE actors
        SET execution_node = NULL, updated_at = ?
        WHERE id = ? AND role = 'worker' AND thread_id IS NULL
      `).run(timestamp, actorId);
      if (result.changes !== 1) {
        throw new Error(`Failed to unbind worker ${actorId}`);
      }
      return this.task(actorId);
    });
  }

  updateQueuedWorker(actorId: string, patch: UpdateQueuedWorkerPatch, now: number): Task {
    const timestamp = nonNegativeIntSchema.parse(now);
    const nextPriority = patch.priority !== undefined ? workerQueuePrioritySchema.parse(patch.priority) : undefined;
    const nextCandidateNodesJson = patch.candidateNodes === undefined
      ? undefined
      : (patch.candidateNodes === null ? null : JSON.stringify(workerNodePoolSchema.parse(patch.candidateNodes)));
    const nextPrompt = patch.prompt !== undefined ? textSchema.parse(patch.prompt) : undefined;

    return this.db.transaction(() => {
      const row = this.db.prepare(
        'SELECT role, execution_node, thread_id, completion_state, lifecycle_status FROM actors WHERE id = ?',
      ).get(actorId) as {
        role?: unknown;
        execution_node?: unknown;
        thread_id?: unknown;
        completion_state?: unknown;
        lifecycle_status?: unknown;
      } | undefined;
      if (!row) throw new Error(`Unknown task ${actorId}`);
      if (row.role !== 'worker') throw new Error(`Only queued workers can be updated (task ${actorId})`);
      if (row.completion_state !== 'active') {
        throw new Error(`Cannot update finished worker ${actorId} (completion_state=${String(row.completion_state)})`);
      }
      if (row.execution_node !== null || row.thread_id !== null) {
        throw new Error(`Cannot update worker ${actorId}: already bound to node "${String(row.execution_node ?? row.thread_id)}"`);
      }

      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (nextPriority !== undefined) {
        sets.push('queue_priority = ?');
        params.push(nextPriority);
      }
      if (nextCandidateNodesJson !== undefined) {
        sets.push('candidate_nodes_json = ?');
        params.push(nextCandidateNodesJson);
      }
      if (nextPrompt !== undefined) {
        sets.push('delegation_prompt = ?');
        params.push(nextPrompt);
      }
      const unholdingPaused = patch.hold === false && row.lifecycle_status === 'paused';
      if (patch.hold === true) {
        sets.push("lifecycle_status = 'paused'", 'reason = ?');
        params.push('协调者已暂挂排队中的执行者');
      } else if (unholdingPaused) {
        sets.push("lifecycle_status = 'pending'", 'reason = NULL', 'queued_at = ?');
        params.push(timestamp);
      }

      if (sets.length > 0) {
        sets.push('updated_at = ?');
        params.push(timestamp, actorId);
        const result = this.db.prepare(`
          UPDATE actors
          SET ${sets.join(', ')}
          WHERE id = ? AND role = 'worker' AND execution_node IS NULL AND thread_id IS NULL AND completion_state = 'active'
        `).run(...params);
        if (result.changes !== 1) {
          throw new Error(`Failed to update queued worker ${actorId}`);
        }
      }

      if (nextPrompt !== undefined) {
        this.db.prepare(`
          UPDATE actor_mailbox
          SET text = ?, updated_at = ?
          WHERE id = ? AND actor_id = ? AND status IN ('pending', 'held')
        `).run(nextPrompt, timestamp, `project:${actorId}:initial`, actorId);
      }
      if (patch.hold === true) {
        this.db.prepare(`
          UPDATE actor_mailbox
          SET status = 'held', updated_at = ?
          WHERE actor_id = ? AND status = 'pending'
        `).run(timestamp, actorId);
      } else if (unholdingPaused) {
        this.db.prepare(`
          UPDATE actor_mailbox
          SET status = 'pending', error = NULL, updated_at = ?
          WHERE actor_id = ? AND status = 'held'
        `).run(timestamp, actorId);
      }

      return this.task(actorId);
    });
  }

  resetWorkerQueuedAt(actorId: string, queuedAt: number): void {
    const normalized = nonNegativeIntSchema.parse(queuedAt);
    this.db.prepare("UPDATE actors SET queued_at = ? WHERE id = ? AND role = 'worker'")
      .run(normalized, actorId);
  }

  toolContractVersion(actorId: string): number {
    const row = this.db.prepare('SELECT tool_contract_version FROM actors WHERE id = ?').get(actorId) as
      | { tool_contract_version?: unknown }
      | undefined;
    if (!row || typeof row.tool_contract_version !== 'number') throw new Error(`Unknown task ${actorId}`);
    return row.tool_contract_version;
  }

  setToolContractVersion(actorId: string, version: number): void {
    if (!Number.isInteger(version) || version < 1) {
      throw new Error(`Invalid tool contract version: ${version}`);
    }
    this.db.prepare('UPDATE actors SET tool_contract_version = ? WHERE id = ?').run(version, actorId);
  }

  workerAuthorization(actorId: string): WorkerAuthorization | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT authorization_json FROM actors WHERE id = ?').get(actorId) as
      | { authorization_json?: unknown }
      | undefined;
    if (!row || typeof row.authorization_json !== 'string') return null;
    return workerAuthorizationSchema.parse(JSON.parse(row.authorization_json));
  }

  allWorkerAuthorizations(): Map<string, WorkerAuthorization> {
    const map = new Map<string, WorkerAuthorization>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare('SELECT id, authorization_json FROM actors WHERE authorization_json IS NOT NULL').all() as Array<{
      id: string;
      authorization_json: string;
    }>;
    for (const row of rows) {
      map.set(row.id, workerAuthorizationSchema.parse(JSON.parse(row.authorization_json)));
    }
    return map;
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
      const currentCapability: WorkerCapabilityProfile = {
        backend: existing.execution_backend!,
        model: existing.execution_model!,
        reasoningEffort: existing.execution_effort!,
      };
      const currentSource = {
        kind: 'dispatch' as const,
        coordinatorTaskId: existing.dispatched_by_actor_id!,
        requestId: existing.dispatch_request_id!,
      };
      if (!task.workerExecution
        || !isDeepStrictEqual(currentCapability, task.workerExecution.capability)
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
      const priorRows = this.db.prepare(
        'SELECT connection_epoch, request_id, observed_at FROM actor_pending_requests WHERE actor_id = ?',
      ).all(actorId) as Array<{ connection_epoch: string; request_id: string; observed_at: number }>;
      const priorObservedAt = new Map<string, number>();
      for (const row of priorRows) {
        priorObservedAt.set(`${row.connection_epoch}\0${row.request_id}`, row.observed_at);
      }
      this.db.prepare('DELETE FROM actor_pending_requests WHERE actor_id = ?').run(actorId);
      const insert = this.db.prepare(`
        INSERT INTO actor_pending_requests (
          actor_id, connection_epoch, request_id, thread_id, turn_id,
          kind, prompt, method, payload_json, is_blocking, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const req of requests) {
        const preservedAt = priorObservedAt.get(`${req.connectionEpoch}\0${req.id}`) ?? now;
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
          preservedAt,
        );
      }
    });
  }

  tasks(): Task[] {
    if (!this.db.isAvailable()) return [];
    const rows = this.db.prepare('SELECT * FROM actors ORDER BY created_at ASC, rowid ASC').all();
    if (!rows.length) return [];
    const pendingByActor = this.loadAllPendingRequestsByActor();
    const migrationsByActor = this.loadAllWorkerMigrationsByActor();
    return rows.map(row => this.hydrateTask(actorRowSchema.parse(row), pendingByActor, migrationsByActor));
  }

  tickCandidateActorIds(now: number, approvalBackoffMs = 30_000): string[] {
    if (!this.db.isAvailable()) return [];
    const rows = this.db.prepare(`
      SELECT id AS actor_id FROM actors
      WHERE role = 'coordinator'
         OR lifecycle_status IN ('pending', 'running')
         OR execution_status = 'running'
         OR recovery_next_attempt_at IS NOT NULL
         OR (completion_state = 'active' AND lifecycle_status = 'idle' AND execution_status != 'completed')
      UNION
      SELECT DISTINCT actor_id FROM actor_mailbox WHERE status IN ('pending', 'delivering', 'uncertain', 'held')
      UNION
      SELECT DISTINCT actor_id FROM actor_outbox WHERE status IN ('pending', 'sending')
      UNION
      SELECT DISTINCT c.actor_id
      FROM interrupt_cards c
      CROSS JOIN actor_outbox o
      WHERE o.actor_id = c.actor_id
        AND o.status = 'uncertain'
        AND o.interrupt_card_id = c.id
        AND o.kind = 'approval_card'
        AND (? - COALESCE(c.last_attempt_at, 0)) >= ?
      UNION
      SELECT DISTINCT actor_id FROM approval_actions WHERE status IN ('pending', 'processing', 'uncertain')
      UNION
      SELECT DISTINCT actor_id FROM actor_pending_requests
    `).all(now, approvalBackoffMs) as Array<{ actor_id: string }>;
    return rows.map(row => row.actor_id);
  }

  runningTurnActorIds(): string[] {
    if (!this.db.isAvailable()) return [];
    const rows = this.db.prepare(`
      SELECT id FROM actors
      WHERE lifecycle_status = 'running'
        AND execution_status = 'running'
        AND thread_id IS NOT NULL
        AND turn_id IS NOT NULL
    `).all() as Array<{ id: string }>;
    return rows.map(row => row.id);
  }

  tasksByIdsOrdered(actorIds: readonly string[]): Task[] {
    if (!this.db.isAvailable() || !actorIds.length) return [];
    const unique = [...new Set(actorIds)];
    const chunkSize = 500;
    const rawRows: Array<{ _rowid: number; created_at: number; row: unknown }> = [];

    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const slice = unique.slice(offset, offset + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const rows = this.db.prepare(
        `SELECT rowid AS _rowid, * FROM actors WHERE id IN (${placeholders}) ORDER BY created_at ASC, rowid ASC`,
      ).all(...slice) as Array<{ _rowid: number; created_at: number }>;
      for (const row of rows) {
        rawRows.push({ _rowid: row._rowid, created_at: row.created_at, row });
      }
    }
    if (!rawRows.length) return [];
    if (unique.length > chunkSize) {
      rawRows.sort((left, right) => (left.created_at - right.created_at) || (left._rowid - right._rowid));
    }

    const foundIds = rawRows.map(entry => (entry.row as { id: string }).id);
    const pendingByActor = new Map<string, PendingRequest[]>();
    const migrationsByActor = new Map<string, WorkerExecutionMigration[]>();

    for (let offset = 0; offset < foundIds.length; offset += chunkSize) {
      const slice = foundIds.slice(offset, offset + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const pendingRows = this.db.prepare(
        `SELECT * FROM actor_pending_requests WHERE actor_id IN (${placeholders}) ORDER BY actor_id ASC, observed_at ASC, request_id ASC`,
      ).all(...slice);
      for (const raw of pendingRows) {
        const actorId = (raw as { actor_id: string }).actor_id;
        const list = pendingByActor.get(actorId);
        const req = this.parsePendingRequestRow(raw);
        if (list) list.push(req);
        else pendingByActor.set(actorId, [req]);
      }
      const migrationRows = this.db.prepare(
        `SELECT * FROM execution_migrations WHERE actor_id IN (${placeholders}) ORDER BY actor_id ASC, migrated_at ASC, new_generation ASC`,
      ).all(...slice);
      for (const raw of migrationRows) {
        const actorId = (raw as { actor_id: string }).actor_id;
        const parsed = this.parseWorkerMigrationRow(raw);
        if (!parsed) continue;
        const list = migrationsByActor.get(actorId);
        if (list) list.push(parsed);
        else migrationsByActor.set(actorId, [parsed]);
      }
    }

    return rawRows.map(entry => this.hydrateTask(actorRowSchema.parse(entry.row), pendingByActor, migrationsByActor));
  }

  tasksByIds(actorIds: readonly string[]): Map<string, Task> {
    const map = new Map<string, Task>();
    for (const task of this.tasksByIdsOrdered(actorIds)) {
      map.set(task.id, task);
    }
    return map;
  }

  existingActorIds(actorIds: readonly string[]): Set<string> {
    const set = new Set<string>();
    if (!this.db.isAvailable() || !actorIds.length) return set;
    const unique = [...new Set(actorIds)];
    const chunkSize = 500;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const slice = unique.slice(offset, offset + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const rows = this.db.prepare(`SELECT id FROM actors WHERE id IN (${placeholders})`).all(...slice) as Array<{ id: string }>;
      for (const row of rows) set.add(row.id);
    }
    return set;
  }

  membershipsByIds(actorIds: readonly string[]): Map<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }> {
    const map = new Map<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }>();
    if (!this.db.isAvailable() || !actorIds.length) return map;
    const unique = [...new Set(actorIds)];
    const chunkSize = 500;
    for (let offset = 0; offset < unique.length; offset += chunkSize) {
      const slice = unique.slice(offset, offset + chunkSize);
      const placeholders = slice.map(() => '?').join(',');
      const rows = this.db.prepare(
        `SELECT id, project_id, role, issue_id FROM actors WHERE id IN (${placeholders})`,
      ).all(...slice) as Array<{
        id: string;
        project_id: string;
        role: 'coordinator' | 'worker';
        issue_id: string | null;
      }>;
      for (const row of rows) {
        map.set(row.id, {
          projectId: row.project_id,
          role: row.role,
          ...(row.issue_id !== null ? { issueId: row.issue_id } : {}),
        });
      }
    }
    return map;
  }

  workerSlotPhysicalNodesAndRunning(): WorkerSlotPhysicalNodeOccupancy {
    if (!this.db.isAvailable()) return { runningWorkers: [], suspendedWorkers: [] };
    const rows = this.db.prepare(`
      SELECT
        a.id,
        a.project_id,
        COALESCE(a.thread_node, a.execution_node) AS node,
        EXISTS (
          SELECT 1
          FROM actor_pending_requests r
          WHERE r.actor_id = a.id
            AND r.kind IN ('approval', 'permissions', 'question')
        ) AS is_suspended
      FROM actors a
      WHERE a.role = 'worker'
        AND a.lifecycle_status = 'running'
        AND a.execution_status = 'running'
        AND COALESCE(a.thread_node, a.execution_node) IS NOT NULL
      ORDER BY a.created_at ASC, a.rowid ASC
    `).all() as Array<{ id: string; project_id: string; node: string; is_suspended: number }>;

    const runningWorkers: WorkerPhysicalNodeEntry[] = [];
    const suspendedWorkers: WorkerPhysicalNodeEntry[] = [];
    for (const row of rows) {
      const entry: WorkerPhysicalNodeEntry = {
        id: row.id,
        projectId: row.project_id,
        node: normalizeExecutionNode(row.node),
      };
      if (row.is_suspended === 1) {
        suspendedWorkers.push(entry);
      } else {
        runningWorkers.push(entry);
      }
    }
    return { runningWorkers, suspendedWorkers };
  }

  workerSlotRoutesAndRunning(): { routes: ExecutionRoute[]; runningWorkers: Array<{ id: string; route: ExecutionRoute }> } {
    if (!this.db.isAvailable()) return { routes: [], runningWorkers: [] };
    const routeRows = this.db.prepare(`
      SELECT DISTINCT
        CASE WHEN thread_id IS NOT NULL AND thread_backend IS NOT NULL THEN thread_backend ELSE execution_backend END AS backend,
        CASE WHEN thread_id IS NOT NULL AND thread_backend IS NOT NULL THEN COALESCE(thread_node, 'local') ELSE COALESCE(execution_node, 'local') END AS node
      FROM actors
      WHERE role = 'worker'
    `).all() as Array<{ backend: string | null; node: string | null }>;

    const routes: ExecutionRoute[] = [];
    for (const row of routeRows) {
      if (isSupportedExecutionBackend(row.backend)) {
        routes.push({ backend: row.backend, node: normalizeExecutionNode(row.node) });
      }
    }

    const runningRows = this.db.prepare(`
      SELECT
        id,
        CASE WHEN thread_id IS NOT NULL AND thread_backend IS NOT NULL THEN thread_backend ELSE execution_backend END AS backend,
        CASE WHEN thread_id IS NOT NULL AND thread_backend IS NOT NULL THEN COALESCE(thread_node, 'local') ELSE COALESCE(execution_node, 'local') END AS node
      FROM actors
      WHERE role = 'worker'
        AND lifecycle_status = 'running'
        AND execution_status = 'running'
      ORDER BY created_at ASC, rowid ASC
    `).all() as Array<{ id: string; backend: string | null; node: string | null }>;

    const runningWorkers: Array<{ id: string; route: ExecutionRoute }> = [];
    for (const row of runningRows) {
      if (isSupportedExecutionBackend(row.backend)) {
        runningWorkers.push({
          id: row.id,
          route: { backend: row.backend, node: normalizeExecutionNode(row.node) },
        });
      }
    }

    return { routes, runningWorkers };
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
        ...(row.issue_id !== null ? { issueId: row.issue_id } : {}),
      });
    }
    return map;
  }

  actorPromptSources(actorIds?: readonly string[]): Map<string, { role: 'coordinator' | 'worker'; projectId: string; prompt: string; dispatchedAt: number | null; displayTitle: string | null }> {
    const map = new Map<string, { role: 'coordinator' | 'worker'; projectId: string; prompt: string; dispatchedAt: number | null; displayTitle: string | null }>();
    if (!this.db.isAvailable()) return map;
    let rows: Array<{ id: string; project_id: string; role: 'coordinator' | 'worker'; coordinator_prompt: string | null; delegation_prompt: string | null; dispatched_at: number | null; display_title: string | null }>;
    if (actorIds !== undefined) {
      if (!actorIds.length) return map;
      const unique = [...new Set(actorIds)];
      const placeholders = unique.map(() => '?').join(',');
      rows = this.db.prepare(
        `SELECT id, project_id, role, coordinator_prompt, delegation_prompt, dispatched_at, display_title FROM actors WHERE id IN (${placeholders})`,
      ).all(...unique) as typeof rows;
    } else {
      rows = this.db.prepare('SELECT id, project_id, role, coordinator_prompt, delegation_prompt, dispatched_at, display_title FROM actors').all() as typeof rows;
    }
    for (const row of rows) {
      map.set(row.id, {
        role: row.role,
        projectId: row.project_id,
        prompt: row.role === 'coordinator' ? (row.coordinator_prompt ?? '') : (row.delegation_prompt ?? ''),
        dispatchedAt: row.dispatched_at,
        displayTitle: row.display_title,
      });
    }
    return map;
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

  businessTaskIdForActor(actorId: string): string | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT business_task_id FROM actors WHERE id = ?').get(actorId) as
      | { business_task_id?: unknown }
      | undefined;
    return typeof row?.business_task_id === 'string' ? row.business_task_id : null;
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

  coordinatorRotationState(actorId: string): CoordinatorRotationState {
    const raw = this.db.prepare(
      'SELECT session_generation, last_rotated_generation, session_turn_count, execution_status, turn_id FROM actors WHERE id = ?',
    ).get(actorId);
    if (!raw) throw new Error(`Unknown task ${actorId}`);
    const row = coordinatorRotationRowSchema.parse(raw);
    return {
      sessionGeneration: row.session_generation,
      lastRotatedGeneration: row.last_rotated_generation,
      sessionTurnCount: row.session_turn_count,
      executionStatus: row.execution_status,
      turnId: row.turn_id,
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
          tool_contract_version = ?,
          updated_at = ?
        WHERE id = ? AND role = 'coordinator'
      `).run(nextGen, nextGen, CURRENT_TOOL_CONTRACT_VERSION, now, actorId);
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
      node: row.node,
      sessionGeneration: row.session_generation,
      archiveReason: row.archive_reason,
      archivedAt: row.archived_at,
    };
  }

  resolveThreadRoute(threadId: string): ExecutionRoute | null {
    if (!this.db.isAvailable()) return null;
    const active = this.db.prepare('SELECT thread_backend, thread_node FROM actors WHERE thread_id = ?').get(threadId) as
      { thread_backend?: unknown; thread_node?: unknown } | undefined;
    if (typeof active?.thread_backend === 'string' && isSupportedExecutionBackend(active.thread_backend)) {
      return { backend: active.thread_backend, node: normalizeExecutionNode(typeof active.thread_node === 'string' ? active.thread_node : null) };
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
      previousThreadNode: row.previous_thread_node,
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
            candidate_nodes_json = NULL,
            execution_status = 'unbound',
            lifecycle_status = 'paused',
            tool_contract_version = ?,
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
          CURRENT_TOOL_CONTRACT_VERSION,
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
            tool_contract_version = ?,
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
          CURRENT_TOOL_CONTRACT_VERSION,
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
      return {
        taskId: actorId,
        projectId: null,
        lifecycle: { kind: 'active' },
        completionHistory: [],
        predecessorTaskId: null,
        supersededByTaskId: null,
      };
    }
    const actorRaw = this.db.prepare(
      'SELECT project_id, completion_state, predecessor_actor_id, superseded_by_actor_id FROM actors WHERE id = ?',
    ).get(actorId) as
      | {
        project_id: string;
        completion_state: WorkerAssignmentStatus;
        predecessor_actor_id: string | null;
        superseded_by_actor_id: string | null;
      }
      | undefined;
    if (!actorRaw) {
      return {
        taskId: actorId,
        projectId: null,
        lifecycle: { kind: 'active' },
        completionHistory: [],
        predecessorTaskId: null,
        supersededByTaskId: null,
      };
    }
    const rows = this.db.prepare('SELECT * FROM actor_completions WHERE actor_id = ? ORDER BY completed_at ASC, rowid ASC')
      .all(actorId)
      .map(raw => completionRowSchema.parse(raw));
    const history = rows.map(row => ({
      kind: 'completed' as const,
      outcome: row.outcome,
      summary: row.summary,
      deliveryReferences: z.array(deliverableSchema).parse(JSON.parse(row.delivery_references_json)),
      at: row.completed_at,
      operationId: row.operation_id,
      inboxSequence: row.inbox_watermark_seq,
      pendingInputIds: z.array(z.string()).parse(JSON.parse(row.retained_pending_input_ids_json)),
      supersededByTaskId: row.superseded_by_actor_id,
      requestId: row.request_id,
      callerId: row.caller_actor_id,
    }));
    const latest = history.at(-1);
    const lifecycle = actorRaw.completion_state !== 'active' && latest
      ? {
        kind: 'completed' as const,
        outcome: latest.outcome,
        summary: latest.summary,
        deliveryReferences: latest.deliveryReferences,
        at: latest.at,
        operationId: latest.operationId,
        inboxSequence: latest.inboxSequence,
        pendingInputIds: latest.pendingInputIds,
        supersededByTaskId: latest.supersededByTaskId ?? actorRaw.superseded_by_actor_id,
      }
      : { kind: 'active' as const };
    return taskCompletionSchema.parse({
      taskId: actorId,
      projectId: history.length ? actorRaw.project_id : null,
      lifecycle,
      completionHistory: history,
      predecessorTaskId: actorRaw.predecessor_actor_id,
      supersededByTaskId: actorRaw.superseded_by_actor_id,
    });
  }

  allCompletions(): Map<string, TaskCompletionLedger> {
    const result = new Map<string, TaskCompletionLedger>();
    if (!this.db.isAvailable()) return result;
    const actorRows = this.db.prepare(
      'SELECT id, project_id, completion_state, predecessor_actor_id, superseded_by_actor_id FROM actors',
    ).all() as Array<{
      id: string;
      project_id: string;
      completion_state: WorkerAssignmentStatus;
      predecessor_actor_id: string | null;
      superseded_by_actor_id: string | null;
    }>;
    const historyByActor = new Map<string, TaskCompletionLedger['completionHistory']>();
    const completionRows = this.db.prepare('SELECT * FROM actor_completions ORDER BY actor_id ASC, completed_at ASC, rowid ASC').all() as Array<{
      operation_id: string;
      actor_id: string;
      project_id: string;
      caller_actor_id: string;
      request_id: string;
      outcome: WorkerCompletionOutcome;
      summary: string;
      delivery_references_json: string;
      inbox_watermark_seq: number;
      retained_pending_input_ids_json: string;
      superseded_by_actor_id: string | null;
      completed_at: number;
    }>;
    for (const row of completionRows) {
      const entry: TaskCompletionLedger['completionHistory'][number] = {
        kind: 'completed',
        outcome: row.outcome,
        summary: row.summary,
        deliveryReferences: z.array(deliverableSchema).parse(JSON.parse(row.delivery_references_json)),
        at: row.completed_at,
        operationId: row.operation_id,
        inboxSequence: row.inbox_watermark_seq,
        pendingInputIds: JSON.parse(row.retained_pending_input_ids_json) as string[],
        supersededByTaskId: row.superseded_by_actor_id,
        requestId: row.request_id,
        callerId: row.caller_actor_id,
      };
      const list = historyByActor.get(row.actor_id);
      if (list) list.push(entry);
      else historyByActor.set(row.actor_id, [entry]);
    }
    for (const actor of actorRows) {
      const history = historyByActor.get(actor.id) ?? [];
      const latest = history.at(-1);
      const lifecycle = actor.completion_state !== 'active' && latest
        ? {
          kind: 'completed' as const,
          outcome: latest.outcome,
          summary: latest.summary,
          deliveryReferences: latest.deliveryReferences,
          at: latest.at,
          operationId: latest.operationId,
          inboxSequence: latest.inboxSequence,
          pendingInputIds: latest.pendingInputIds,
          supersededByTaskId: latest.supersededByTaskId ?? actor.superseded_by_actor_id,
        }
        : { kind: 'active' as const };
      result.set(actor.id, {
        taskId: actor.id,
        projectId: history.length ? actor.project_id : null,
        lifecycle,
        completionHistory: history,
        predecessorTaskId: actor.predecessor_actor_id,
        supersededByTaskId: actor.superseded_by_actor_id,
      });
    }
    return result;
  }

  isCompleted(actorId: string): boolean {
    if (!this.db.isAvailable()) return false;
    const row = this.db.prepare('SELECT completion_state FROM actors WHERE id = ?').get(actorId) as { completion_state?: unknown } | undefined;
    return typeof row?.completion_state === 'string' && row.completion_state !== 'active';
  }

  isBusinessTaskClosed(actorId: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare(
      "SELECT 1 FROM actors a JOIN business_tasks b ON b.id = a.business_task_id WHERE a.id = ? AND b.declared_status = 'closed' LIMIT 1",
    ).get(actorId) !== undefined;
  }

  reopenCompletion(actorId: string): void {
    this.db.prepare("UPDATE actors SET completion_state = 'active', superseded_by_actor_id = NULL, updated_at = ? WHERE id = ?")
      .run(Date.now(), actorId);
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
    outcome: WorkerCompletionOutcome;
    summary: string;
    deliveryReferences: readonly (Deliverable | DeliverableInput)[];
    inboxSequence: number;
    pendingInputIds: string[];
    supersededByActorId?: string | null;
    at?: number;
    operationId?: string;
  }): { operationId: string; taskId: string } {
    const normalizedRefs = uniqueDeliverables(z.array(deliverableInputSchema).max(200).parse(input.deliveryReferences));
    return this.db.transaction(() => {
      const actor = this.db.prepare('SELECT project_id, role FROM actors WHERE id = ?').get(input.taskId) as
        | { project_id: string; role: string }
        | undefined;
      if (!actor) throw new Error(`Unknown task ${input.taskId}`);
      if (actor.project_id !== input.projectId) throw new Error('Task project identity changed');
      if (actor.role !== 'worker') throw new Error('Only workers can be completed');
      const supersededByActorId = input.outcome === 'superseded'
        ? (input.supersededByActorId ?? null)
        : null;
      const existingRaw = this.db.prepare(
        'SELECT * FROM actor_completions WHERE actor_id = ? AND caller_actor_id = ? AND request_id = ?',
      ).get(input.taskId, input.callerId, input.requestId);
      if (existingRaw) {
        const existing = completionRowSchema.parse(existingRaw);
        const existingRefs = z.array(deliverableSchema).parse(JSON.parse(existing.delivery_references_json));
        if (
          existing.outcome !== input.outcome
          || existing.summary !== input.summary
          || existing.superseded_by_actor_id !== supersededByActorId
          || !isDeepStrictEqual(existingRefs, normalizedRefs)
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
          outcome, summary, delivery_references_json, inbox_watermark_seq,
          retained_pending_input_ids_json, superseded_by_actor_id, completed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        operationId,
        input.taskId,
        input.projectId,
        input.callerId,
        input.requestId,
        input.outcome,
        input.summary,
        JSON.stringify(normalizedRefs),
        input.inboxSequence,
        JSON.stringify(input.pendingInputIds),
        supersededByActorId,
        at,
      );
      this.db.prepare('UPDATE actors SET completion_state = ?, superseded_by_actor_id = ?, updated_at = ? WHERE id = ?')
        .run(input.outcome, supersededByActorId, at, input.taskId);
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

  abortCleanOperation(id: string): void {
    this.db.prepare("DELETE FROM durable_operations WHERE id = ? AND status = 'attempting'").run(id);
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

  readExecutionEvents(actorId: string, options?: { threadId?: string | null }): VisibleExecution[] {
    if (!this.db.isAvailable() || options?.threadId === null) return [];
    const rows = options?.threadId !== undefined
      ? this.db.prepare('SELECT * FROM execution_events WHERE actor_id = ? AND thread_id = ? ORDER BY seq ASC').all(actorId, options.threadId)
      : this.db.prepare('SELECT * FROM execution_events WHERE actor_id = ? ORDER BY seq ASC').all(actorId);
    return rows.map(visibleExecutionFromRow);
  }

  hasExecutionEvents(actorId: string, threadId: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare('SELECT 1 FROM execution_events WHERE actor_id = ? AND thread_id = ? LIMIT 1').get(actorId, threadId) !== undefined;
  }

  latestExecutionEvent(actorId: string, threadId: string | null): VisibleExecution | null {
    if (!this.db.isAvailable() || threadId === null) return null;
    const row = this.db.prepare(
      "SELECT * FROM execution_events WHERE actor_id = ? AND thread_id = ? AND kind != 'plan_update' ORDER BY seq DESC LIMIT 1",
    ).get(actorId, threadId);
    return row ? visibleExecutionFromRow(row) : null;
  }

  latestExecutionEventsByActor(): Map<string, VisibleExecution> {
    const map = new Map<string, VisibleExecution>();
    if (!this.db.isAvailable()) return map;
    const actorsWithThread = this.db.prepare('SELECT id, thread_id FROM actors WHERE thread_id IS NOT NULL').all() as Array<{
      id: string;
      thread_id: string;
    }>;
    if (!actorsWithThread.length) return map;
    const stmt = this.db.prepare(
      "SELECT * FROM execution_events WHERE actor_id = ? AND thread_id = ? AND kind != 'plan_update' ORDER BY seq DESC LIMIT 1",
    );
    for (const actor of actorsWithThread) {
      const row = stmt.get(actor.id, actor.thread_id);
      if (row) map.set(actor.id, visibleExecutionFromRow(row));
    }
    return map;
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

  readExecutionEventsWindow(
    actorId: string,
    options: { threadId?: string | null; beforeSeq?: number | null; limit: number; excludeKinds?: readonly ExecutionEvent['kind'][] },
  ): VisibleExecution[] {
    if (!this.db.isAvailable() || options.threadId === null || options.limit <= 0) return [];
    const clauses = ['actor_id = ?'];
    const params: (string | number)[] = [actorId];
    if (options.threadId !== undefined) {
      clauses.push('thread_id = ?');
      params.push(options.threadId);
    }
    if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
      clauses.push('seq < ?');
      params.push(options.beforeSeq);
    }
    if (options.excludeKinds && options.excludeKinds.length > 0) {
      const placeholders = options.excludeKinds.map(() => '?').join(', ');
      clauses.push(`kind NOT IN (${placeholders})`);
      params.push(...options.excludeKinds);
    }
    params.push(options.limit);
    const rows = this.db.prepare(
      `SELECT * FROM execution_events WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`,
    ).all(...params);
    return rows.map(visibleExecutionFromRow);
  }

  executionEventCount(actorId: string): number {
    if (!this.db.isAvailable()) return 0;
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM execution_events WHERE actor_id = ?').get(actorId) as { count?: number } | undefined;
    return typeof row?.count === 'number' ? row.count : 0;
  }

  pendingRequestObservedAtByActor(): Map<string, Map<string, number>> {
    const map = new Map<string, Map<string, number>>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(
      'SELECT actor_id, connection_epoch, request_id, observed_at FROM actor_pending_requests ORDER BY actor_id ASC, observed_at ASC',
    ).all() as Array<{ actor_id: string; connection_epoch: string; request_id: string; observed_at: number }>;
    for (const row of rows) {
      let inner = map.get(row.actor_id);
      if (!inner) {
        inner = new Map<string, number>();
        map.set(row.actor_id, inner);
      }
      inner.set(`${row.connection_epoch}:${row.request_id}`, row.observed_at);
    }
    return map;
  }

  pendingRequestObservedAtForActor(actorId: string): Map<string, number> {
    const inner = new Map<string, number>();
    if (!this.db.isAvailable()) return inner;
    const rows = this.db.prepare(
      'SELECT connection_epoch, request_id, observed_at FROM actor_pending_requests WHERE actor_id = ?',
    ).all(actorId) as Array<{ connection_epoch: string; request_id: string; observed_at: number }>;
    for (const row of rows) {
      inner.set(`${row.connection_epoch}:${row.request_id}`, row.observed_at);
    }
    return inner;
  }

  allLastFinalSummaries(): Map<string, { text: string; updatedAt: number }> {
    const map = new Map<string, { text: string; updatedAt: number }>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(
      "SELECT id, last_final_summary, updated_at FROM actors WHERE last_final_summary IS NOT NULL AND length(trim(last_final_summary)) > 0",
    ).all() as Array<{ id: string; last_final_summary: string; updated_at: number }>;
    for (const row of rows) {
      map.set(row.id, { text: row.last_final_summary, updatedAt: row.updated_at });
    }
    return map;
  }

  coordinatorSessionStates(): Map<string, { sessionGeneration: number; sessionTurnCount: number }> {
    const map = new Map<string, { sessionGeneration: number; sessionTurnCount: number }>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(
      "SELECT id, session_generation, session_turn_count FROM actors WHERE role = 'coordinator'",
    ).all() as Array<{ id: string; session_generation: number; session_turn_count: number }>;
    for (const row of rows) {
      map.set(row.id, { sessionGeneration: row.session_generation, sessionTurnCount: row.session_turn_count });
    }
    return map;
  }
}
