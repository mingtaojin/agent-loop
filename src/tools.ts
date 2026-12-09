import { z } from 'zod';
import {
  businessLifecycleChangeSchema,
  businessSourceSelectorSchema,
  businessTaskIdSchema,
  epochMillisecondsSchema,
  idSchema,
  projectRoleSchema,
  recordRequestSchema,
  recordScopeSchema,
  textSchema,
  versionSchema,
  type ProjectRole,
  type RecordScope,
} from './domain.js';
import { executionProfileSchema } from './execution.js';

export { idSchema, projectRoleSchema, recordRequestSchema, recordScopeSchema, textSchema, versionSchema, type ProjectRole, type RecordScope };

const workerRecordScopeSchema = z.strictObject({ kind: z.literal('task'), taskId: idSchema });

const statusSectionSchema = z.enum(['overview', 'issues', 'comments', 'records', 'tasks', 'messages', 'business_tasks']);
const sharedActionSchemas = [
  z.strictObject({
    action: z.literal('status'),
    section: statusSectionSchema.optional(),
    offset: versionSchema.optional(),
    limit: z.number().int().min(1).max(100).optional(),
  }),
  z.strictObject({ action: z.literal('schedule_reminder'), requestId: idSchema, dueAt: epochMillisecondsSchema, text: textSchema }),
  z.strictObject({ action: z.literal('cancel_reminder'), requestId: idSchema, reminderId: idSchema }),
] as const;

export const workerActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  z.strictObject({ action: z.literal('open_group'), requestId: idSchema, taskId: idSchema.optional() }),
  z.strictObject({
    action: z.literal('record'),
    requestId: idSchema,
    key: idSchema,
    text: textSchema,
    expectedVersion: versionSchema,
    scope: workerRecordScopeSchema.optional(),
  }),
]);

export const coordinatorActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  z.strictObject({
    action: z.literal('dispatch'),
    requestId: idSchema,
    prompt: textSchema,
    source: businessSourceSelectorSchema.optional(),
    businessTaskId: businessTaskIdSchema.optional(),
    predecessorTaskId: idSchema.optional(),
    issueId: idSchema.optional(),
    role: z.literal('worker').default('worker'),
    execution: executionProfileSchema,
  }),
  z.strictObject({
    action: z.literal('set_business_task_lifecycle'),
    requestId: idSchema,
    businessTaskId: businessTaskIdSchema,
    expectedVersion: versionSchema,
    lifecycle: businessLifecycleChangeSchema,
  }),
  z.strictObject({
    action: z.literal('complete_task'),
    requestId: idSchema,
    taskId: idSchema,
    outcome: z.enum(['delivered', 'terminated']),
    summary: textSchema,
    deliveryReferences: z.array(textSchema),
  }),
  z.strictObject({ action: z.literal('open_group'), requestId: idSchema, taskId: idSchema }),
  recordRequestSchema.extend({ action: z.literal('record') }),
]);

export const projectActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  z.strictObject({
    action: z.literal('dispatch'),
    requestId: idSchema,
    prompt: textSchema,
    source: businessSourceSelectorSchema.optional(),
    businessTaskId: businessTaskIdSchema.optional(),
    predecessorTaskId: idSchema.optional(),
    issueId: idSchema.optional(),
    role: z.literal('worker').default('worker'),
    execution: executionProfileSchema,
  }),
  z.strictObject({
    action: z.literal('set_business_task_lifecycle'),
    requestId: idSchema,
    businessTaskId: businessTaskIdSchema,
    expectedVersion: versionSchema,
    lifecycle: businessLifecycleChangeSchema,
  }),
  z.strictObject({
    action: z.literal('complete_task'),
    requestId: idSchema,
    taskId: idSchema,
    outcome: z.enum(['delivered', 'terminated']),
    summary: textSchema,
    deliveryReferences: z.array(textSchema),
  }),
  z.strictObject({ action: z.literal('open_group'), requestId: idSchema, taskId: idSchema.optional() }),
  recordRequestSchema.extend({ action: z.literal('record') }),
]);

export type WorkerAction = z.infer<typeof workerActionSchema>;
export type CoordinatorAction = z.infer<typeof coordinatorActionSchema>;
export type ProjectAction = z.infer<typeof projectActionSchema>;

export const agentMessageMaxChars = 1_500;
const agentMessageTextSchema = z.string()
  .max(agentMessageMaxChars, `Agent message text must be at most ${agentMessageMaxChars} characters; keep send_agent_message to a 300-500 character structured summary and write detailed reports or logs to a file referenced by path`)
  .refine(value => value.trim().length > 0, 'Text must not be blank');

export const agentMessageSchema = z.strictObject({
  requestId: idSchema,
  taskId: idSchema,
  text: agentMessageTextSchema,
  references: z.array(z.union([
    textSchema,
    z.strictObject({ messageId: idSchema, chatId: idSchema, senderId: idSchema }),
  ])).max(100).optional(),
});

export const groupMessageSchema = z.strictObject({
  requestId: idSchema,
  text: textSchema,
});

export const workerToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: workerActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
]);

export const coordinatorToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: coordinatorActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
]);

export const projectToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: projectActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
]);

export type ProjectToolCall = z.infer<typeof projectToolCallSchema>;
export type AgentMessageArgs = z.infer<typeof agentMessageSchema>;
export type GroupMessageArgs = z.infer<typeof groupMessageSchema>;

export const hostToolNames = ['project_action', 'send_agent_message', 'send_group_message'] as const;
export type HostToolName = typeof hostToolNames[number];

export const projectActionDescriptions: Record<ProjectRole, string> = {
  coordinator: 'Query project status, dispatch a Worker with optional business task source, update business task lifecycle, open a Worker group, complete a task, record project facts, or schedule and cancel self-wakeup reminders. Keep requestId stable for identical retries. This tool grants no additional engineering permissions.',
  worker: 'Query your visible project status, open your own task group, record task facts, or schedule and cancel self-wakeup reminders. Keep requestId stable for identical retries. This tool grants no additional engineering permissions.',
};

export const messageToolDescriptions: Record<ProjectRole, Record<Exclude<HostToolName, 'project_action'>, string>> = {
  coordinator: {
    send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to one of your Workers for explicit instructions, decisions, scope changes, or answers to blockers—never repeat long known checklists or send bare acknowledgements. Write lengthy materials to a file and reference its path. taskId is the recipient Worker. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
    send_group_message: 'Send text for people to your currently bound project group. This does not deliver an Agent input. Coordinator replies to users require this tool. Returns the original output ID and its current delivery state. Keep requestId stable for identical retries.',
  },
  worker: {
    send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to your project coordinator for completed deliverables, blockers, decisions, or scope changes—never paste full reports/logs or send bare acknowledgements. Write detailed reports to an artifact file and reference its path. taskId must be your coordinator taskId. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
    send_group_message: 'Send explicit text for people to your currently bound task group. This does not deliver an Agent input. Ordinary Worker replies already appear in its task group. Returns the original output ID and its current delivery state. Keep requestId stable for identical retries.',
  },
};

export function toolDescription(role: ProjectRole, tool: HostToolName): string {
  return tool === 'project_action' ? projectActionDescriptions[role] : messageToolDescriptions[role][tool];
}
