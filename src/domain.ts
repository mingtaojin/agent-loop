import { z } from 'zod';
import {
  DEFAULT_EXECUTION_NODE,
  normalizeExecutionNode,
  workerExecutionIdentitySchema,
  workerNodePoolSchema,
} from './execution.js';
import {
  GITHUB_IGNORE_AUTHOR_MAX_LENGTH,
  GITHUB_IGNORE_AUTHORS_MAX,
  GITHUB_IGNORE_PATTERN_MAX_LENGTH,
  GITHUB_IGNORE_PATTERNS_MAX,
  validateSafeCommentPattern,
} from './github-filter.js';
import {
  attachmentSchema,
  businessTaskIdSchema,
  decisionIdSchema,
  epochMillisecondsSchema,
  idSchema,
  isNativeWaitRequestKind,
  recordSchema,
  recordScopeSchema,
  repositoryNameSchema,
  textSchema,
  versionSchema,
  type ProjectRecord,
  type WatchdogStallState,
  type WorkerSlotQueuedInfo,
} from './project-model.js';

export {
  PLAN_EVENT_ITEM_ID,
  MAX_PLAN_STEPS,
  MAX_PLAN_STEP_TITLE_LENGTH,
  MAX_PLAN_EXPLANATION_LENGTH,
  planStepStatusSchema,
  executionPlanStepSchema,
  storedExecutionPlanSchema,
  type PlanStepStatus,
  type ExecutionPlanStep,
  type StoredExecutionPlan,
} from './execution-events.js';

export {
  CURRENT_TOOL_CONTRACT_VERSION,
  WAITING_SUMMARY_MAX_LENGTH,
  BUSINESS_TASK_CLOSURE_OUTCOME_LABELS,
  BUSINESS_TASK_DECLARED_STATUS_LABELS,
  BUSINESS_TASK_DERIVED_SUB_STATUS_LABELS,
  BUSINESS_TASK_WAITING_CATEGORY_LABELS,
  DELIVERABLE_KIND_LABELS,
  WATCH_REMOTE_STATE_LABELS,
  WATCH_SYNC_STATUS_LABELS,
  WORKER_ASSIGNMENT_STATUS_LABELS,
  attachmentSchema,
  businessChangeKindSchema,
  businessChangeSchema,
  businessSourceSchema,
  businessTaskClosureOutcomeSchema,
  businessTaskDeclaredStatusSchema,
  businessTaskDependencySchema,
  businessTaskDerivedSubStatusSchema,
  businessTaskIdSchema,
  businessTaskOpenStatusSchema,
  businessTaskSchema,
  businessTaskWaitingCategorySchema,
  businessTaskWaitingSummaryInputSchema,
  businessTaskWaitingSummarySchema,
  closureOutcomeLabel,
  decisionIdSchema,
  declaredStatusLabel,
  defaultWatchUrl,
  deliverableDedupKey,
  deliverableInputSchema,
  deliverableKindLabel,
  deliverableKindSchema,
  deliverableSchema,
  deriveBusinessTaskState,
  deriveWatchRemoteState,
  derivedSubStatusLabel,
  epochMillisecondsSchema,
  externalWatchRefInputSchema,
  externalWatchRefKey,
  externalWatchRefSchema,
  externalWatchViewSchema,
  idSchema,
  isNativeWaitRequestKind,
  isWorkerWaitingForSlot,
  normalizeLegacyDeliverable,
  parseExternalWatchRefInput,
  projectNoteKindSchema,
  projectNoteStatusSchema,
  recordSchema,
  recordScopeSchema,
  repositoryNameSchema,
  taskCompletionSchema,
  textSchema,
  uniqueDeliverables,
  uniqueExternalWatchRefs,
  versionSchema,
  waitingCategoryLabel,
  watchRemoteStateSchema,
  watchSyncStatusSchema,
  watchTargetKindSchema,
  workerAssignmentStatusLabel,
  workerAssignmentStatusSchema,
  workerAuthorizationSchema,
  workerCompletionOutcomeSchema,
  workerFinishOutcomeSchema,
  type ActorExecutionStatus,
  type ActorRuntimeStatus,
  type Attachment,
  type BusinessChangeKind,
  type BusinessSource,
  type BusinessSupervisoryBucket,
  type BusinessSupervisoryTone,
  type BusinessTask,
  type BusinessTaskChange,
  type BusinessTaskClosureOutcome,
  type BusinessTaskDeclaredStatus,
  type BusinessTaskDependency,
  type BusinessTaskDerivedSubStatus,
  type BusinessTaskId,
  type BusinessTaskOpenStatus,
  type BusinessTaskWaitingCategory,
  type DecisionId,
  type Deliverable,
  type DeliverableInput,
  type DeliverableKind,
  type DeriveBusinessTaskStateInput,
  type DerivedBusinessSubStatus,
  type DerivedBusinessTaskState,
  type ExternalWatchRef,
  type ExternalWatchRefInput,
  type ExternalWatchView,
  type ParsedExternalWatchRef,
  type ProjectNoteKind,
  type ProjectNoteStatus,
  type ProjectRecord,
  type RecordScope,
  type TaskCompletionLedger,
  type WatchRemoteState,
  type WatchSyncStatus,
  type WatchTargetKind,
  type WatchdogStallKind,
  type WatchdogStallLevel,
  type WatchdogStallState,
  type WatchdogStuckTool,
  type WorkerAssignmentStatus,
  type WorkerAuthorization,
  type WorkerCompletionOutcome,
  type WorkerFinishOutcome,
  type WorkerPendingRequestKind,
  type WorkerSignalSnapshot,
  type WorkerSlotNodePressure,
  type WorkerSlotQueuedInfo,
} from './project-model.js';

export const projectRoleSchema = z.enum(['coordinator', 'worker']);
export type ProjectRole = z.infer<typeof projectRoleSchema>;

const githubIgnoreAuthorSchema = z.string().trim().min(1).max(GITHUB_IGNORE_AUTHOR_MAX_LENGTH);

const githubIgnorePatternSchema = z.string().min(1).max(GITHUB_IGNORE_PATTERN_MAX_LENGTH)
  .superRefine((pattern, context) => {
    const validation = validateSafeCommentPattern(pattern);
    if (!validation.ok) {
      context.addIssue({ code: 'custom', message: validation.reason });
    }
  });

export const githubCommentFilterSchema = z.strictObject({
  ignoreAuthors: z.array(githubIgnoreAuthorSchema).max(GITHUB_IGNORE_AUTHORS_MAX).default([]),
  ignoreCommentPatterns: z.array(githubIgnorePatternSchema).max(GITHUB_IGNORE_PATTERNS_MAX).default([]),
});
export type GitHubCommentFilterConfig = z.infer<typeof githubCommentFilterSchema>;

export const criteriaSchema = z.object({
  states: z.array(z.enum(['open', 'closed'])).default(['open']),
  assigneesAny: z.array(z.string()).default([]),
  taskTypes: z.array(z.string().trim().min(1)).nullable().default(['bug']),
  labelsAll: z.array(z.string()).default([]),
  labelsAny: z.array(z.string()).default([]),
  labelsNone: z.array(z.string()).default([]),
  nativeTypes: z.record(z.string(), z.string().trim().min(1)).default({ Bug: 'bug', Feature: 'feature' }),
  typeLabels: z.record(z.string(), z.string().trim().min(1)).default({ bug: 'bug', enhancement: 'feature' }),
  ignoreAuthors: z.array(githubIgnoreAuthorSchema).max(GITHUB_IGNORE_AUTHORS_MAX).default([]),
  ignoreCommentPatterns: z.array(githubIgnorePatternSchema).max(GITHUB_IGNORE_PATTERNS_MAX).default([]),
});
export type Criteria = z.infer<typeof criteriaSchema>;

export const collectionRepositorySchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  criteria: criteriaSchema.default(() => criteriaSchema.parse({})),
});
export type CollectionRepository = z.infer<typeof collectionRepositorySchema>;

export const projectConfigSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(512),
  directory: z.string().min(1).max(4_096).refine(value => value.trim().length > 0 && !value.includes('\0'), 'Invalid project directory'),
  repositories: z.array(collectionRepositorySchema).max(1_000),
  instructions: z.string().max(131_072).default(''),
  githubFilter: githubCommentFilterSchema.optional(),
  nodePool: workerNodePoolSchema.optional(),
}).refine(
  value => new Set(value.repositories.map(repository => repository.name.toLowerCase())).size === value.repositories.length,
  'Duplicate project repository',
);
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export function resolveProjectNodePool(project: Pick<ProjectConfig, 'nodePool'>): readonly string[] {
  return project.nodePool ?? [DEFAULT_EXECUTION_NODE];
}

export const sourceSchema = z.object({
  id: z.string(), repository: z.string(), number: z.number().int().positive(), url: z.string(),
  title: z.string(), body: z.string(), state: z.enum(['open', 'closed']),
  assignees: z.array(z.string()), labels: z.array(z.string()), nativeType: z.string().nullable(),
  updatedAt: z.string(), isPullRequest: z.boolean(),
  draft: z.boolean().optional(),
  mergedAt: z.string().nullable().optional(),
});
export type Source = z.infer<typeof sourceSchema>;

export const sourceCommentSchema = z.object({
  id: z.string(), sourceId: z.string(), url: z.string(), author: z.string(), body: z.string(),
  createdAt: z.string(), updatedAt: z.string(),
});
export type SourceComment = z.infer<typeof sourceCommentSchema>;

export function matchSource(source: Source, criteria: Criteria): { matches: boolean; reason: string } {
  if (source.isPullRequest) return { matches: false, reason: 'pull_request' };
  const labels = new Set(source.labels);
  let reason = 'issue';
  if (criteria.taskTypes !== null) {
    const labelTypes = new Set(source.labels.flatMap(label => criteria.typeLabels[label] ? [criteria.typeLabels[label]] : []));
    const native = source.nativeType === null ? undefined : criteria.nativeTypes[source.nativeType];
    if (source.nativeType !== null && !native) return { matches: false, reason: 'unmapped_native_type' };
    if (labelTypes.size > 1 || (native && [...labelTypes].some(type => type !== native))) return { matches: false, reason: 'conflicting_type' };
    const type = native ?? [...labelTypes][0];
    if (!type) return { matches: false, reason: 'unclassified' };
    if (!criteria.taskTypes.includes(type)) return { matches: false, reason: 'type_not_enabled' };
    reason = type;
  }
  if (!criteria.states.includes(source.state)) return { matches: false, reason: 'state' };
  if (criteria.assigneesAny.length && !criteria.assigneesAny.some(name => source.assignees.some(assignee => assignee.toLowerCase() === name.toLowerCase()))) return { matches: false, reason: 'assignee' };
  if (!criteria.labelsAll.every(label => labels.has(label))) return { matches: false, reason: 'labels_all' };
  if (criteria.labelsAny.length && !criteria.labelsAny.some(label => labels.has(label))) return { matches: false, reason: 'labels_any' };
  if (criteria.labelsNone.some(label => labels.has(label))) return { matches: false, reason: 'labels_none' };
  return { matches: true, reason };
}

export function matchesProjectIssue(source: Source, project: ProjectConfig): boolean {
  if (source.isPullRequest) return false;
  const repository = project.repositories.find(candidate => candidate.name.toLowerCase() === source.repository.toLowerCase());
  if (!repository) return false;
  return matchSource(source, repository.criteria).matches;
}

export function sourceType(source: Source, criteria: Criteria): string | null {
  const labelTypes = new Set(source.labels.flatMap(label => criteria.typeLabels[label] ? [criteria.typeLabels[label]] : []));
  const native = source.nativeType === null ? undefined : criteria.nativeTypes[source.nativeType];
  if (labelTypes.size > 1 || (native && [...labelTypes].some(type => type !== native))) return null;
  return native ?? [...labelTypes][0] ?? null;
}

export const memberSchema = z.strictObject({ taskId: idSchema, role: projectRoleSchema, issueId: idSchema.optional() });
export const ledgerSourceSchema = sourceSchema.strict().extend({
  id: idSchema, repository: repositoryNameSchema, url: z.string().max(8_192),
  title: z.string().max(4_096), body: z.string().max(1_048_576),
  assignees: z.array(idSchema).max(1_000), labels: z.array(idSchema).max(1_000),
  nativeType: idSchema.nullable(), updatedAt: z.string().min(1).max(128),
  draft: z.boolean().optional(),
  mergedAt: z.string().min(1).max(128).nullable().optional(),
});
export const ledgerCommentSchema = sourceCommentSchema.strict().extend({
  id: idSchema, sourceId: idSchema, url: z.string().max(8_192), author: idSchema,
  body: z.string().max(1_048_576), createdAt: z.string().min(1).max(128), updatedAt: z.string().min(1).max(128),
});

export const projectStateSchema = z.strictObject({
  id: projectConfigSchema.shape.id, name: projectConfigSchema.shape.name, directory: projectConfigSchema.shape.directory,
  coordinatorTaskId: idSchema, members: z.array(memberSchema), issues: z.array(ledgerSourceSchema),
  comments: z.array(ledgerCommentSchema), records: z.array(recordSchema), version: versionSchema,
}).superRefine((state, context) => {
  const invalid = (message: string) => context.addIssue({ code: 'custom', message });
  const coordinators = state.members.filter(member => member.role === 'coordinator');
  if (coordinators.length !== 1 || coordinators[0]?.taskId !== state.coordinatorTaskId || coordinators[0]?.issueId !== undefined)
    invalid('The project must have exactly its designated coordinator');
  if (new Set(state.members.map(member => member.taskId)).size !== state.members.length) invalid('Duplicate project member');
  if (new Set(state.issues.map(issue => issue.id)).size !== state.issues.length) invalid('Duplicate project issue');
  if (new Set(state.comments.map(comment => comment.id)).size !== state.comments.length) invalid('Duplicate project comment');
  if (new Set(state.issues.map(issue => JSON.stringify([issue.repository.toLowerCase(), issue.number]))).size !== state.issues.length)
    invalid('Duplicate repository issue identity');
  const issueIds = new Set(state.issues.map(issue => issue.id));
  const memberIds = new Set(state.members.map(member => member.taskId));
  if (state.members.some(member => member.issueId !== undefined && !issueIds.has(member.issueId))) invalid('Unknown member issue');
  if (state.comments.some(comment => !issueIds.has(comment.sourceId))) invalid('Unknown comment issue');
  if (state.records.some(record => !memberIds.has(record.authorTaskId))) invalid('Unknown record author');
  if (state.records.some(record => record.scope.kind === 'task' && !memberIds.has(record.scope.taskId))) invalid('Unknown record target');
  if (state.version !== state.records.length || state.records.some((record, index) => record.version !== index + 1))
    invalid('Record versions must form a continuous history');
  if (new Set(state.records.map(record => JSON.stringify([record.authorTaskId, record.requestId]))).size !== state.records.length)
    invalid('Duplicate record request');
});
export type ProjectState = z.infer<typeof projectStateSchema>;
export type ProjectRouting = Pick<ProjectState, 'id' | 'directory' | 'coordinatorTaskId'> & {
  issues: Pick<ProjectState['issues'][number], 'id' | 'repository' | 'number'>[];
  members: Pick<ProjectState['members'][number], 'taskId' | 'role' | 'issueId'>[];
};

export function projectView(state: ProjectState, callerTaskId: string): ProjectState {
  const caller = state.members.find(member => member.taskId === callerTaskId);
  if (!caller) throw new Error('Task does not belong to this project');
  if (caller.role === 'coordinator') return state;
  const issues = state.issues.filter(issue => issue.id === caller.issueId);
  return {
    ...state,
    members: [caller],
    issues,
    comments: state.comments.filter(comment => comment.sourceId === caller.issueId),
    records: state.records.filter(record => record.scope.kind === 'project'
      || (record.scope.kind === 'task' && record.scope.taskId === callerTaskId)),
  };
}

export function currentRecords(records: readonly ProjectRecord[]): ProjectRecord[] {
  const latest = new Map<string, ProjectRecord>();
  for (const record of records) {
    const identity = JSON.stringify([
      record.scope.kind,
      record.scope.kind === 'task' ? record.scope.taskId : null,
      record.key,
    ]);
    const previous = latest.get(identity);
    if (!previous || record.version >= previous.version) {
      latest.delete(identity);
      latest.set(identity, record);
    }
  }
  return [...latest.values()];
}

export function activeRecords(records: readonly ProjectRecord[]): ProjectRecord[] {
  return currentRecords(records).filter(record => record.status === 'active');
}

export function activeRules(records: readonly ProjectRecord[]): ProjectRecord[] {
  return activeRecords(records).filter(record => record.kind === 'rule');
}

export const requestSchema = z.object({
  id: z.string(), threadId: z.string(), turnId: z.string(),
  kind: z.enum(['question', 'approval', 'permissions', 'unsupported']),
  prompt: z.string(), method: z.string(), payload: z.unknown(),
  isBlocking: z.boolean().default(true), connectionEpoch: z.string().min(1),
});
export type PendingRequest = z.infer<typeof requestSchema>;

export const replyTargetSchema = z.strictObject({
  parentId: z.string().min(1).nullable(),
  rootId: z.string().min(1).nullable(),
});
export type ReplyTarget = z.infer<typeof replyTargetSchema>;

export const incomingSchema = z.object({
  id: z.string(), chatId: z.string(), senderId: z.string(), text: z.string(),
  attachments: z.array(attachmentSchema), createdAt: z.number(),
  chatType: z.enum(['p2p', 'group']).default('group'),
  replyTo: replyTargetSchema.optional(),
});
export type IncomingMessage = z.infer<typeof incomingSchema>;

export const decisionOptionSchema = z.strictObject({
  id: idSchema,
  label: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(1_000).optional(),
  recommended: z.boolean().optional(),
});
export type DecisionOption = z.infer<typeof decisionOptionSchema>;

export const decisionStatusSchema = z.enum(['open', 'resolved', 'dismissed']);
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

export const decisionResolutionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('resolved'),
    channel: z.enum(['dashboard', 'coordinator', 'feishu']),
    selectedOptionId: idSchema.optional(),
    selectedOptionLabel: z.string().trim().min(1).max(160).optional(),
    note: z.string().trim().min(1).max(16_384).optional(),
    actor: idSchema,
    at: epochMillisecondsSchema,
  }).refine(v => v.selectedOptionId !== undefined || v.note !== undefined, 'Resolved decision requires selectedOptionId or note'),
  z.strictObject({
    kind: z.literal('dismissed'),
    channel: z.enum(['dashboard', 'coordinator']),
    reason: z.string().trim().min(1).max(4_096),
    actor: idSchema,
    at: epochMillisecondsSchema,
  }),
]);
export type DecisionResolution = z.infer<typeof decisionResolutionSchema>;

export const projectDecisionSchema = z.strictObject({
  id: decisionIdSchema,
  projectId: idSchema,
  coordinatorTaskId: idSchema,
  businessTaskId: businessTaskIdSchema.nullable(),
  requestId: idSchema,
  title: z.string().trim().min(1).max(240),
  summary: textSchema,
  options: z.array(decisionOptionSchema).min(1).max(6).refine(
    opts => new Set(opts.map(o => o.id)).size === opts.length,
    'Duplicate decision option id',
  ),
  status: decisionStatusSchema,
  resolution: decisionResolutionSchema.nullable(),
  responseIdempotencyKey: idSchema.nullable(),
  createdAt: epochMillisecondsSchema,
  updatedAt: epochMillisecondsSchema,
}).superRefine((value, ctx) => {
  const validState = (value.status === 'open' && value.resolution === null)
    || (value.status === 'resolved' && value.resolution?.kind === 'resolved')
    || (value.status === 'dismissed' && value.resolution?.kind === 'dismissed');
  if (!validState) {
    ctx.addIssue({
      code: 'custom',
      message: 'Decision status and resolution kind must match',
    });
  }
  const resolution = value.resolution;
  if (resolution?.kind === 'resolved' && resolution.selectedOptionId !== undefined) {
    const selectedOptionId = resolution.selectedOptionId;
    if (!value.options.some(option => option.id === selectedOptionId)) {
      ctx.addIssue({
        code: 'custom',
        message: 'Selected decision option does not exist',
      });
    }
  }
});
export type ProjectDecision = z.infer<typeof projectDecisionSchema>;

const reminderFields = {
  id: z.string().min(1), projectId: z.string().min(1), taskId: z.string().min(1), requestId: z.string().min(1),
  dueAt: epochMillisecondsSchema, text: z.string().min(1).max(131_072), createdAt: epochMillisecondsSchema,
};
export const reminderSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...reminderFields, status: z.literal('scheduled') }),
  z.strictObject({ ...reminderFields, status: z.literal('fired'), firedAt: epochMillisecondsSchema }),
  z.strictObject({ ...reminderFields, status: z.literal('cancelled'), cancelledAt: epochMillisecondsSchema }),
]);
export type Reminder = z.infer<typeof reminderSchema>;

export type AgentInput =
  | { kind: 'text'; text: string }
  | { kind: 'image'; path: string }
  | { kind: 'skill'; name: string; path: string };

export const taskSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('coordinator'), projectId: z.string().min(1), prompt: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('dispatch'),
    projectId: z.string().min(1),
    prompt: z.string().min(1),
    dispatchedAt: z.number(),
    title: z.string().trim().min(1).max(120).optional(),
  }),
]);
export type TaskSource = z.infer<typeof taskSourceSchema>;

export function presentTaskSource(source: TaskSource, maxLength: number): { title: string; label: string; url: string | null } {
  const raw = source.kind === 'dispatch' && source.title ? source.title : source.prompt;
  const normalized = raw.replace(/\s+/g, ' ').trim().slice(0, maxLength);
  switch (source.kind) {
    case 'coordinator': return { title: normalized, label: '协调者', url: null };
    case 'dispatch': return { title: normalized, label: '派单', url: null };
    default: { const exhaustive: never = source; return exhaustive; }
  }
}

export const recoverySchema = z.object({
  attempts: z.number().int().nonnegative(), nextAttemptAt: z.number().nullable(),
  lastError: z.string().nullable(), interruptedTurnId: z.string().nullable(),
  lastUserInputSeq: z.number().int().nonnegative().nullable().default(null),
});

const taskObjectSchema = z.object({
  id: z.string(), sourceId: z.string(), source: taskSourceSchema,
  contextDirectory: z.string(),
  status: z.enum(['pending', 'running', 'idle', 'paused', 'failed']),
  reason: z.string().nullable(), skillPath: z.string().nullable(),
  chatId: z.string().nullable(), threadId: z.string().nullable(), threadBackend: z.string().nullable().optional(),
  threadNode: z.string().nullable().optional(), turnId: z.string().nullable(),
  workerExecution: workerExecutionIdentitySchema.optional(),
  executionStatus: z.enum(['unbound', 'idle', 'running', 'completed', 'interrupted', 'failed', 'unknown']).default('unbound'),
  lastHandledTurnId: z.string().nullable(), requests: z.array(requestSchema),
  recovery: recoverySchema.default({ attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null }),
  createdAt: z.number(), updatedAt: z.number(),
});
export type Task = z.infer<typeof taskObjectSchema>;
export const taskSchema = Object.assign(
  taskObjectSchema.transform((task): Task => ({
    ...task,
    threadBackend: task.threadId !== null ? (task.threadBackend || 'codex') : null,
    threadNode: task.threadId !== null ? normalizeExecutionNode(task.threadNode) : null,
  })),
  {
    shape: taskObjectSchema.shape,
    pick: taskObjectSchema.pick.bind(taskObjectSchema),
  },
);

export function isWorkerAwaitingNativeInput(task: Pick<Task, 'requests'>): boolean {
  return task.requests.some(request => isNativeWaitRequestKind(request.kind));
}

export function doesWorkerOccupyNodeSlot(
  task: Pick<Task, 'status' | 'executionStatus' | 'requests'>,
): boolean {
  return task.status === 'running' && task.executionStatus === 'running' && !isWorkerAwaitingNativeInput(task);
}

export function isWorkerSuspendedOnNativeInput(
  task: Pick<Task, 'status' | 'executionStatus' | 'requests'>,
): boolean {
  return task.status === 'running' && task.executionStatus === 'running' && isWorkerAwaitingNativeInput(task);
}

export interface AgentOutput {
  id: string;
  threadId: string;
  turnId: string;
  phase: 'progress' | 'final';
  text: string;
}

export interface ExecutionSnapshot {
  threadId: string;
  turnId: string | null;
  status: 'idle' | 'running' | 'completed' | 'interrupted' | 'failed';
  requests: PendingRequest[];
  seenInputIds: string[];
  outputs: AgentOutput[];
  error: string | null;
}

export interface WatchdogStatusSource {
  revision(): number;
  get(taskId: string): WatchdogStallState | null;
  snapshot(): ReadonlyMap<string, WatchdogStallState>;
}

export interface PhysicalNodeSlotInfo {
  readonly node: string;
  readonly limit: number | null;
  readonly runningTaskIds: readonly string[];
  readonly runningByProject: Readonly<Record<string, number>>;
  readonly reservedTaskIds: readonly string[];
  readonly suspendedTaskIds: readonly string[];
  readonly queued: readonly WorkerSlotQueuedInfo[];
}

export interface WorkerSlotPoolSnapshot {
  readonly nodes: readonly PhysicalNodeSlotInfo[];
  readonly sharedQueue: readonly WorkerSlotQueuedInfo[];
}

export interface WorkerSlotStatusSource {
  revision(): number;
  queuedFor(taskId: string): WorkerSlotQueuedInfo | null;
  snapshot(): WorkerSlotPoolSnapshot;
}

export interface RuntimeHeartbeat {
  pid: number;
  status: 'running' | 'stopped';
  intervalMs: number;
  startedAt: number;
  lastSeenAt: number;
}

export interface RuntimeHeartbeatSource {
  current(): RuntimeHeartbeat | null;
  businessMutationVersion(): number;
}

export const inputProvenanceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('agent_message'), projectId: z.string(), fromTaskId: z.string(), toTaskId: z.string(),
    requestId: z.string(), references: z.array(z.string()), sources: z.array(incomingSchema),
  }),
  z.strictObject({ kind: z.literal('agent'), projectId: z.string(), taskId: z.string(), eventId: z.string(), category: z.string() }),
  z.object({ kind: z.literal('user'), message: incomingSchema }),
  z.object({ kind: z.literal('github_issue'), sourceId: z.string(), revision: z.string(), url: z.string() }),
  z.object({ kind: z.literal('github_comment'), sourceId: z.string(), commentId: z.string(), revision: z.string(), url: z.string(), author: z.string() }),
  z.strictObject({ kind: z.literal('reminder'), projectId: z.string(), taskId: z.string(), reminderId: z.string(), dueAt: epochMillisecondsSchema }),
  z.object({ kind: z.literal('recovery'), previousTurnId: z.string() }),
]);
export type InputProvenance = z.infer<typeof inputProvenanceSchema>;

export function mailboxOriginFromProvenance(kind: InputProvenance['kind']): 'user' | 'source' | 'resume' {
  if (kind === 'user') return 'user';
  if (kind === 'recovery') return 'resume';
  return 'source';
}

export function isContinuationProvenance(provenance: InputProvenance): boolean {
  return provenance.kind === 'user' || provenance.kind === 'agent_message' || provenance.kind === 'reminder';
}

export const approvalActionSchema = z.object({
  id: z.string(), taskId: z.string(), threadId: z.string(), turnId: z.string(), requestId: z.string(),
  decision: z.enum(['approve', 'reject']), chatId: z.string(), senderId: z.string(), epoch: z.string(),
  cardId: z.string().optional(), messageId: z.string().optional(),
});
export type ApprovalAction = z.infer<typeof approvalActionSchema>;

export const interruptCardStatusSchema = z.enum([
  'queued', 'pending', 'processing', 'confirmed', 'rejected', 'expired', 'failed', 'uncertain', 'closed',
]);
export type InterruptCardStatus = z.infer<typeof interruptCardStatusSchema>;

export const interruptCardRecordSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('native_approval'),
  requestId: z.string().min(1),
  taskId: z.string().min(1),
  connectionEpoch: z.string().min(1),
  groupGeneration: z.number().int().nonnegative(),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  chatId: z.string().min(1),
  ownerId: z.string().min(1),
  request: requestSchema,
  cardId: z.string().min(1).nullable(),
  messageId: z.string().min(1).nullable(),
  sequence: z.number().int().nonnegative(),
  uuid: z.string().min(1).nullable(),
  status: interruptCardStatusSchema,
  expiresAt: z.number().int().nonnegative(),
  fingerprint: z.string().min(1),
  receipt: z.string().nullable(),
  lastAttemptAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type InterruptCardRecord = z.infer<typeof interruptCardRecordSchema>;

export class SchemaVersionMismatchError extends Error {
  constructor(
    message: string,
    readonly foundVersion: number | null,
    readonly expectedVersion: number,
  ) {
    super(message);
    this.name = 'SchemaVersionMismatchError';
  }
}

export class ExecutionBackendMismatchError extends Error {
  constructor(
    readonly taskId: string,
    readonly threadId: string,
    readonly threadBackend: string,
    readonly expectedBackend: string,
  ) {
    super(`Task ${taskId} thread ${threadId} belongs to backend ${threadBackend}, expected ${expectedBackend}`);
  }
}
export class UncertainOperationError extends Error {}
export class TurnChangedError extends Error {}
export class RejectedInputError extends Error {}

export class CleanCreationError extends Error {
  readonly cleanCreation = true as const;
  readonly retryable: boolean;

  constructor(message: string, options?: { retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CleanCreationError';
    this.retryable = options?.retryable ?? false;
  }
}

export class RetryableCreationError extends CleanCreationError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { retryable: true, ...(options?.cause !== undefined ? { cause: options.cause } : {}) });
    this.name = 'RetryableCreationError';
  }
}

export function isCleanCreationError(error: unknown): boolean {
  if (error instanceof UncertainOperationError) return false;
  if (error instanceof CleanCreationError) return true;
  return error instanceof Error && (error as { cleanCreation?: unknown }).cleanCreation === true;
}

export function isRetryableCreationError(error: unknown): boolean {
  if (error instanceof UncertainOperationError) return false;
  return error instanceof CleanCreationError && error.retryable;
}

export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
