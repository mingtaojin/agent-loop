import { z } from 'zod';
import { workerExecutionIdentitySchema } from './execution.js';

export const criteriaSchema = z.object({
  states: z.array(z.enum(['open', 'closed'])).default(['open']),
  assigneesAny: z.array(z.string()).default([]),
  taskTypes: z.array(z.string().trim().min(1)).nullable().default(['bug']),
  labelsAll: z.array(z.string()).default([]),
  labelsAny: z.array(z.string()).default([]),
  labelsNone: z.array(z.string()).default([]),
  nativeTypes: z.record(z.string(), z.string().trim().min(1)).default({ Bug: 'bug', Feature: 'feature' }),
  typeLabels: z.record(z.string(), z.string().trim().min(1)).default({ bug: 'bug', enhancement: 'feature' }),
});
export type Criteria = z.infer<typeof criteriaSchema>;

export const collectionRepositorySchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  criteria: criteriaSchema.default(() => criteriaSchema.parse({})),
});
export type CollectionRepository = z.infer<typeof collectionRepositorySchema>;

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

export function sourceType(source: Source, criteria: Criteria): string | null {
  const labelTypes = new Set(source.labels.flatMap(label => criteria.typeLabels[label] ? [criteria.typeLabels[label]] : []));
  const native = source.nativeType === null ? undefined : criteria.nativeTypes[source.nativeType];
  if (labelTypes.size > 1 || (native && [...labelTypes].some(type => type !== native))) return null;
  return native ?? [...labelTypes][0] ?? null;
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
const reminderFields = {
  id: z.string().min(1), projectId: z.string().min(1), taskId: z.string().min(1), requestId: z.string().min(1),
  fingerprint: z.string().min(1), dueAt: epochMillisecondsSchema, text: z.string().min(1).max(131_072), createdAt: epochMillisecondsSchema,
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
  z.strictObject({ kind: z.literal('dispatch'), projectId: z.string().min(1), prompt: z.string().min(1), dispatchedAt: z.number() }),
]);
export type TaskSource = z.infer<typeof taskSourceSchema>;

export function presentTaskSource(source: TaskSource, maxLength: number): { title: string; label: string; url: string | null } {
  const normalized = source.prompt.replace(/\s+/g, ' ').trim().slice(0, maxLength);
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
  chatId: z.string().nullable(), threadId: z.string().nullable(), threadBackend: z.string().nullable().optional(), turnId: z.string().nullable(),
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

export const approvalActionSchema = z.object({
  id: z.string(), taskId: z.string(), threadId: z.string(), turnId: z.string(), requestId: z.string(),
  decision: z.enum(['approve', 'reject']), chatId: z.string(), senderId: z.string(), epoch: z.string(),
  cardId: z.string().optional(), messageId: z.string().optional(),
});
export type ApprovalAction = z.infer<typeof approvalActionSchema>;

export const feishuCardRecordSchema = z.strictObject({
  id: z.string().min(1), kind: z.literal('native_approval'),
  requestId: z.string().min(1), taskId: z.string().min(1),
  chatId: z.string().min(1), ownerId: z.string().min(1),
  cardId: z.string().min(1).nullable(), messageId: z.string().min(1).nullable(),
  sequence: z.number().int().nonnegative(), uuid: z.string().min(1),
  status: z.enum(['pending', 'processing', 'confirmed', 'rejected', 'expired', 'failed', 'uncertain', 'closed']),
  expiresAt: z.number().int().nonnegative(), fingerprint: z.string().min(1),
  receipt: z.string().nullable(), updatedAt: z.number().int().nonnegative(),
});
export type FeishuCardRecord = z.infer<typeof feishuCardRecordSchema>;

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
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
