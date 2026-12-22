import { z } from 'zod';
import { normalizeExecutionNode, workerExecutionIdentitySchema } from './execution.js';
import {
  GITHUB_IGNORE_AUTHOR_MAX_LENGTH,
  GITHUB_IGNORE_AUTHORS_MAX,
  GITHUB_IGNORE_PATTERN_MAX_LENGTH,
  GITHUB_IGNORE_PATTERNS_MAX,
  validateSafeCommentPattern,
} from './github-filter.js';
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

export const idSchema = z.string().min(1).max(512)
  .refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value), 'Invalid identifier');
export const textSchema = z.string().max(131_072).refine(value => value.trim().length > 0, 'Text must not be blank');
export const versionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const projectRoleSchema = z.enum(['coordinator', 'worker']);
export type ProjectRole = z.infer<typeof projectRoleSchema>;

export const recordScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.literal('task'), taskId: idSchema }),
  z.strictObject({ kind: z.literal('coordinator') }),
]);
export type RecordScope = z.infer<typeof recordScopeSchema>;

export const recordRequestSchema = z.strictObject({
  requestId: idSchema,
  key: idSchema,
  text: textSchema,
  expectedVersion: versionSchema,
  scope: recordScopeSchema.optional(),
});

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

const repositoryNameSchema = z.string().max(512).regex(/^[\w.-]+\/[\w.-]+$/);

export const projectConfigSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(512),
  directory: z.string().min(1).max(4_096).refine(value => value.trim().length > 0 && !value.includes('\0'), 'Invalid project directory'),
  repositories: z.array(collectionRepositorySchema).max(1_000),
  instructions: z.string().max(131_072).default(''),
  coordinatorPromptPath: z.string().trim().min(1).optional(),
  githubFilter: githubCommentFilterSchema.optional(),
}).refine(
  value => new Set(value.repositories.map(repository => repository.name.toLowerCase())).size === value.repositories.length,
  'Duplicate project repository',
);
export type ProjectConfig = z.infer<typeof projectConfigSchema>;

export const sourceSchema = z.object({
  id: z.string(), repository: z.string(), number: z.number().int().positive(), url: z.string(),
  title: z.string(), body: z.string(), state: z.enum(['open', 'closed']),
  assignees: z.array(z.string()), labels: z.array(z.string()), nativeType: z.string().nullable(),
  updatedAt: z.string(), isPullRequest: z.boolean(),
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
export const recordSchema = z.strictObject({
  requestId: idSchema, key: idSchema, text: textSchema, version: versionSchema.refine(value => value > 0),
  authorTaskId: idSchema, createdAt: versionSchema, scope: recordScopeSchema.optional(),
});
export const ledgerSourceSchema = sourceSchema.strict().extend({
  id: idSchema, repository: repositoryNameSchema, url: z.string().max(8_192),
  title: z.string().max(4_096), body: z.string().max(1_048_576),
  assignees: z.array(idSchema).max(1_000), labels: z.array(idSchema).max(1_000),
  nativeType: idSchema.nullable(), updatedAt: z.string().min(1).max(128),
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
  if (state.records.some(record => record.scope?.kind === 'task' && !memberIds.has(record.scope.taskId))) invalid('Unknown record target');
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
    records: state.records.filter(record => record.scope?.kind === 'project'
      || (record.scope?.kind === 'task' && record.scope.taskId === callerTaskId)),
  };
}

export function currentRecords(records: ProjectState['records']): ProjectState['records'] {
  const latest = new Map<string, ProjectState['records'][number]>();
  for (const record of records) {
    const identity = JSON.stringify([record.scope?.kind ?? 'coordinator', record.scope?.kind === 'task' ? record.scope.taskId : null, record.key]);
    latest.delete(identity);
    latest.set(identity, record);
  }
  return [...latest.values()];
}

export const requestSchema = z.object({
  id: z.string(), threadId: z.string(), turnId: z.string(),
  kind: z.enum(['question', 'approval', 'permissions', 'unsupported']),
  prompt: z.string(), method: z.string(), payload: z.unknown(),
  isBlocking: z.boolean().default(true), connectionEpoch: z.string().min(1),
});
export type PendingRequest = z.infer<typeof requestSchema>;

export const attachmentSchema = z.object({
  key: z.string(), name: z.string(), kind: z.enum(['image', 'file']),
});
export type Attachment = z.infer<typeof attachmentSchema>;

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

export const epochMillisecondsSchema = z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000);

export const businessTaskIdSchema = z.string().min(1).max(512).brand<'BusinessTaskId'>();
export const businessSourceSelectorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('issue'), issueId: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('input'), inputId: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('project-record'), version: z.number().int().positive(), key: z.string().min(1).max(512).optional() }),
]);
export type BusinessSourceSelector = z.infer<typeof businessSourceSelectorSchema>;

const manualBusinessSourceSchema = z.strictObject({
  kind: z.literal('manual'), messageId: z.string().min(1).max(512), chatId: z.string().min(1).max(512), senderId: z.string().min(1).max(512),
  text: z.string().refine(value => value.trim().length <= 131_072, 'Text exceeds 131072 characters'),
  attachments: z.array(attachmentSchema).optional(), createdAt: epochMillisecondsSchema,
}).refine(source => source.text.trim().length > 0 || (source.attachments?.length ?? 0) > 0, 'Manual source requires text or attachments');
const capturedManualBusinessSourceSchema = manualBusinessSourceSchema.safeExtend({ attachments: z.array(attachmentSchema) });

export function manualBusinessSource(message: IncomingMessage) {
  return capturedManualBusinessSourceSchema.parse({
    kind: 'manual', messageId: message.id, chatId: message.chatId,
    senderId: message.senderId, text: message.text, attachments: message.attachments, createdAt: message.createdAt,
  });
}

const nonEmptyBusinessText = z.string().trim().min(1).max(131_072);
const businessId = z.string().min(1).max(512);

export const businessSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('issue'), issueId: businessId, repository: businessId, number: z.number().int().positive(), url: z.string(), title: nonEmptyBusinessText }),
  manualBusinessSourceSchema,
  z.strictObject({ kind: z.literal('received-goal'), coordinatorTaskId: businessId, inputId: businessId, fromTaskId: businessId, text: nonEmptyBusinessText, createdAt: epochMillisecondsSchema }),
  z.strictObject({ kind: z.literal('coordinator-goal'), coordinatorTaskId: businessId, version: z.number().int().positive(), key: businessId, text: nonEmptyBusinessText, createdAt: epochMillisecondsSchema }),
]);
export type BusinessSource = z.infer<typeof businessSourceSchema>;

export const businessLifecycleChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('active'), summary: nonEmptyBusinessText }),
  z.strictObject({ kind: z.literal('historical'), outcome: z.enum(['delivered', 'terminated']), summary: nonEmptyBusinessText }),
]);

export const businessLifecycleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('active'), summary: nonEmptyBusinessText, at: epochMillisecondsSchema, authorTaskId: businessId }),
  z.strictObject({ kind: z.literal('historical'), outcome: z.enum(['delivered', 'terminated']), summary: nonEmptyBusinessText, at: epochMillisecondsSchema, authorTaskId: businessId }),
]);

export const businessChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('created'), version: z.literal(1), at: epochMillisecondsSchema, authorTaskId: businessId }),
  z.strictObject({ kind: z.literal('assigned'), version: z.number().int().positive(), taskId: businessId, at: epochMillisecondsSchema, authorTaskId: businessId }),
  z.strictObject({ kind: z.literal('lifecycle'), version: z.number().int().positive(), lifecycle: businessLifecycleSchema, at: epochMillisecondsSchema, authorTaskId: businessId }),
]);

export const businessTaskSchema = z.strictObject({
  id: businessTaskIdSchema, projectId: businessId, coordinatorTaskId: businessId, title: nonEmptyBusinessText, source: businessSourceSchema,
  workerTaskIds: z.array(businessId), lifecycle: businessLifecycleSchema, version: z.number().int().positive(),
  createdAt: epochMillisecondsSchema, updatedAt: epochMillisecondsSchema, history: z.array(businessChangeSchema),
});
export type BusinessTask = z.infer<typeof businessTaskSchema>;

export const decisionIdSchema = z.string().min(1).max(512).brand<'DecisionId'>();
export type DecisionId = z.infer<typeof decisionIdSchema>;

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

export function businessTaskTitle(source: BusinessSource): string {
  const body = (source.kind === 'issue' ? source.title : source.text).trim();
  if (source.kind === 'manual' && !body) {
    const images = source.attachments?.filter(attachment => attachment.kind === 'image').length ?? 0;
    const files = source.attachments?.filter(attachment => attachment.kind === 'file').length ?? 0;
    if (images && files) return `附件请求 · ${images} 张图片 · ${files} 个文件`.slice(0, 200);
    if (images) return `图片请求 · ${images} 张图片`.slice(0, 200);
    const name = source.attachments?.find(attachment => attachment.kind === 'file')?.name.trim();
    return `文件请求 · ${files === 1 && name ? name : `${files} 个文件`}`.slice(0, 200);
  }
  return body.slice(0, 200);
}

export function businessSourceIdentity(source: BusinessSource): string[] {
  switch (source.kind) {
    case 'issue': return [source.kind, source.issueId];
    case 'manual': return [source.kind, source.chatId, source.messageId];
    case 'received-goal': return [source.kind, source.coordinatorTaskId, source.inputId];
    case 'coordinator-goal': return [source.kind, source.coordinatorTaskId, String(source.version)];
  }
}

export function sameBusinessSource(a: BusinessSource, b: BusinessSource): boolean {
  return JSON.stringify(businessSourceIdentity(a)) === JSON.stringify(businessSourceIdentity(b));
}

const completionSchema = z.strictObject({
  kind: z.literal('completed'),
  outcome: z.enum(['delivered', 'terminated']),
  summary: z.string(),
  deliveryReferences: z.array(z.string()),
  at: z.number(),
  operationId: z.string(),
  inboxSequence: z.number().int().nonnegative().default(0),
  pendingInputIds: z.array(z.string()).default([]),
});

const completionRecordSchema = completionSchema.extend({
  requestId: z.string(),
  callerId: z.string(),
});

export const taskCompletionSchema = z.strictObject({
  taskId: z.string(),
  projectId: z.string().nullable(),
  lifecycle: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('open') }), completionSchema]),
  completionHistory: z.array(completionRecordSchema).default([]),
  predecessorTaskId: z.string().nullable(),
});
export type TaskCompletionLedger = z.infer<typeof taskCompletionSchema>;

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

export type WatchdogStallKind = 'inactivity' | 'stuck_tool';
export type WatchdogStallLevel = 'warn' | 'hard_warn' | 'interrupted';

export interface WatchdogStuckTool {
  itemId: string;
  label: string;
  text: string;
  startedAt: number;
}

export interface WatchdogStallState {
  taskId: string;
  threadId: string;
  turnId: string;
  kind: WatchdogStallKind;
  level: WatchdogStallLevel;
  sinceAt: number;
  lastActivityAt: number;
  detectedAt: number;
  idleMs: number;
  stuckTool: WatchdogStuckTool | null;
  interruptedAt: number | null;
  message: string;
}

export interface WatchdogStatusSource {
  revision(): number;
  get(taskId: string): WatchdogStallState | null;
  snapshot(): ReadonlyMap<string, WatchdogStallState>;
}

export interface WorkerSlotQueuedInfo {
  readonly taskId: string;
  readonly routeKey: string;
  readonly priority: 'user_followup' | 'normal';
  readonly queuedAt: number;
  readonly activeCount: number;
  readonly limit: number;
}

export interface WorkerRouteSlotInfo {
  readonly routeKey: string;
  readonly limit: number | null;
  readonly runningTaskIds: readonly string[];
  readonly reservedTaskIds: readonly string[];
  readonly queued: readonly WorkerSlotQueuedInfo[];
}

export interface WorkerSlotStatusSource {
  revision(): number;
  queuedFor(taskId: string): WorkerSlotQueuedInfo | null;
  snapshot(): readonly WorkerRouteSlotInfo[];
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
