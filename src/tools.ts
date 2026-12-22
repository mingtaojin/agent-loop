import { z } from 'zod';
import {
  businessLifecycleChangeSchema,
  businessSourceSelectorSchema,
  businessTaskIdSchema,
  decisionIdSchema,
  decisionOptionSchema,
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

const workerRecordScopeSchema = z.strictObject({
  kind: z.literal('task'),
  taskId: idSchema.describe('Your own Worker taskId.'),
});

const statusSectionSchema = z.enum(['overview', 'issues', 'comments', 'records', 'tasks', 'messages', 'business_tasks', 'decisions'])
  .describe('Status partition to query. Use business_tasks for business task versions, decisions for structured human decisions, messages for actual delivery state, or records/tasks/issues/comments for paginated history.');
const sharedActionSchemas = [
  z.strictObject({
    action: z.literal('status'),
    section: statusSectionSchema.optional(),
    offset: versionSchema.describe('Zero-based pagination offset.').optional(),
    limit: z.number().int().min(1).max(100).describe('Maximum items to return (1-100).').optional(),
  }).describe('Query project state, active tasks, business tasks, delivery receipts, or records.'),
  z.strictObject({
    action: z.literal('schedule_reminder'),
    requestId: idSchema.describe('Stable idempotency key for this reminder.'),
    dueAt: epochMillisecondsSchema.describe('Epoch timestamp in milliseconds when the one-shot self-wakeup reminder should fire.'),
    text: textSchema.describe('Reminder payload delivered back to your mailbox when due.'),
  }).describe('Schedule a one-shot self-wakeup reminder.'),
  z.strictObject({
    action: z.literal('cancel_reminder'),
    requestId: idSchema.describe('Stable idempotency key for this cancellation.'),
    reminderId: idSchema.describe('Scheduled reminder ID from current context.'),
  }).describe('Cancel a previously scheduled self-wakeup reminder.'),
] as const;

export const workerActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  z.strictObject({
    action: z.literal('record'),
    requestId: idSchema.describe('Stable idempotency key.'),
    key: idSchema.describe('Logical record key.'),
    text: textSchema.describe('Durable factual note or decision.'),
    expectedVersion: versionSchema.describe('Current project record version for optimistic concurrency control.'),
    scope: workerRecordScopeSchema.describe('Task-scoped record target (defaults to your own task).').optional(),
  }).describe('Append a durable task-scoped record.'),
]);

const dispatchActionSchema = z.strictObject({
  action: z.literal('dispatch'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  title: z.string().trim().min(1).max(120).optional().describe('Concise human-readable goal title for this Worker assignment (recommended under 40 chars), shown directly in the workbench instead of truncating the raw prompt.'),
  prompt: textSchema.describe('Self-contained delegation brief: goal, necessary background, scope and prohibitions, existing decisions, verifiable acceptance criteria, and delivery expectations.'),
  source: businessSourceSelectorSchema.describe('Original source selector (input, issue, or coordinator-authored project-record) to atomically register or reuse a business task.').optional(),
  businessTaskId: businessTaskIdSchema.describe('Existing active business task ID to attach a follow-up Worker to.').optional(),
  predecessorTaskId: idSchema.describe('Completed Worker taskId whose verified handoff precedes this Worker.').optional(),
  issueId: idSchema.describe('Tracked project issueId; must agree with source when both are supplied.').optional(),
  role: z.literal('worker').default('worker'),
  execution: executionProfileSchema.describe('One complete execution profile chosen from the coordinator runtime worker allowlist.'),
}).describe('Dispatch a new Worker and optionally register or link a business task atomically.');

const setBusinessTaskLifecycleActionSchema = z.strictObject({
  action: z.literal('set_business_task_lifecycle'),
  requestId: idSchema.describe('Stable idempotency key.'),
  businessTaskId: businessTaskIdSchema.describe('Target business task ID from status section business_tasks.'),
  expectedVersion: versionSchema.describe('Current business task version for optimistic concurrency control.'),
  lifecycle: businessLifecycleChangeSchema.describe('Target lifecycle: archive as historical (delivered/terminated) or reopen as active. Lead summary with a concise 1-2 sentence conclusion and key verification evidence for human acceptance review.'),
}).describe('Explicitly archive or reopen a business task lifecycle.');

const completeTaskActionSchema = z.strictObject({
  action: z.literal('complete_task'),
  requestId: idSchema.describe('Stable idempotency key.'),
  taskId: idSchema.describe('Owned Worker taskId to mark completed.'),
  outcome: z.enum(['delivered', 'terminated']).describe('Completion outcome for the Worker assignment.'),
  summary: textSchema.describe('Concise 1-2 sentence verified conclusion and key evidence shown directly to the human owner for acceptance review.'),
  deliveryReferences: z.array(textSchema).describe('Verifiable delivery references such as artifact paths, commits, or PR links.'),
}).describe('Record formal completion for an owned Worker without deleting files.');

const requestDecisionActionSchema = z.strictObject({
  action: z.literal('request_decision'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  title: z.string().trim().min(1).max(240).describe('Concise decision question shown to the user.'),
  summary: textSchema.describe('Self-contained decision brief: background, impact/risks, tradeoffs across options, and recommendation rationale so the owner can decide without reading logs.'),
  options: z.array(decisionOptionSchema).min(1).max(6).refine(
    opts => new Set(opts.map(o => o.id)).size === opts.length,
    'Duplicate decision option id',
  ).describe('1 to 6 selectable options with unique ids; include concise option description and mark recommended when appropriate.'),
  businessTaskId: businessTaskIdSchema.describe('Related business task ID (provide whenever this decision belongs to a specific business task).').optional(),
  mirrorToFeishu: z.boolean().default(true).describe('Whether to mirror the decision notice to the project Feishu group.'),
}).describe('Register a self-contained structured human decision awaiting user confirmation and optionally mirror it to Feishu.');

const resolveDecisionActionSchema = z.strictObject({
  action: z.literal('resolve_decision'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  decisionId: decisionIdSchema.describe('Target open decision ID.'),
  outcome: z.enum(['resolved', 'dismissed']).describe('Close outcome: resolved with user reply or dismissed as obsolete.'),
  selectedOptionId: idSchema.describe('Selected option ID when outcome is resolved.').optional(),
  note: z.string().trim().min(1).max(16_384).describe('Resolution note or dismissal reason.'),
}).describe('Close an open human decision when answered via Feishu group or no longer needed (decisions answered on the workbench are already closed automatically).');

export const coordinatorActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  dispatchActionSchema,
  setBusinessTaskLifecycleActionSchema,
  completeTaskActionSchema,
  requestDecisionActionSchema,
  resolveDecisionActionSchema,
  recordRequestSchema.extend({ action: z.literal('record') }).describe('Append a durable project, coordinator, or task-scoped record.'),
]);

export const projectActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  dispatchActionSchema,
  setBusinessTaskLifecycleActionSchema,
  completeTaskActionSchema,
  requestDecisionActionSchema,
  resolveDecisionActionSchema,
  recordRequestSchema.extend({ action: z.literal('record') }),
]);

export type WorkerAction = z.infer<typeof workerActionSchema>;
export type CoordinatorAction = z.infer<typeof coordinatorActionSchema>;
export type ProjectAction = z.infer<typeof projectActionSchema>;

export const agentMessageMaxChars = 1_500;
const agentMessageTextSchema = z.string()
  .max(agentMessageMaxChars, `Agent message text must be at most ${agentMessageMaxChars} characters; keep send_agent_message to a 300-500 character structured summary and write detailed reports or logs to a file referenced by path`)
  .refine(value => value.trim().length > 0, 'Text must not be blank')
  .describe(`Concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars); write full reports or logs to a file and reference its path.`);

export const agentMessageSchema = z.strictObject({
  requestId: idSchema.describe('Stable idempotency key; retries must keep identical content.'),
  taskId: idSchema.describe('Recipient actor taskId (owned Worker for coordinator; coordinator taskId for Worker).'),
  text: agentMessageTextSchema,
  references: z.array(z.union([
    textSchema.describe('Supporting factual reference such as an artifact path, commit, or run identifier.'),
    z.strictObject({ messageId: idSchema, chatId: idSchema, senderId: idSchema })
      .describe('Exact saved owner group message identifier verified against your inbox.'),
  ])).max(100).describe('Optional supporting factual references or verified owner message identifiers.').optional(),
});

export const groupMessageSchema = z.strictObject({
  requestId: idSchema.describe('Stable idempotency key; retries must keep identical content.'),
  text: textSchema.describe('Visible message text for people in your currently bound project group.'),
});

export const workerToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: workerActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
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

export const coordinatorHostToolNames = ['project_action', 'send_agent_message', 'send_group_message'] as const;
export const workerHostToolNames = ['project_action', 'send_agent_message'] as const;
export const hostToolNames = coordinatorHostToolNames;
export type CoordinatorHostToolName = typeof coordinatorHostToolNames[number];
export type WorkerHostToolName = typeof workerHostToolNames[number];
export type HostToolName = typeof hostToolNames[number];

const coordinatorHostToolNameSet = new Set<string>(coordinatorHostToolNames);
const workerHostToolNameSet = new Set<string>(workerHostToolNames);

export function isHostToolNameForRole(role: ProjectRole, name: string): name is HostToolName {
  return role === 'coordinator' ? coordinatorHostToolNameSet.has(name) : workerHostToolNameSet.has(name);
}

export const projectActionDescriptions: Record<ProjectRole, string> = {
  coordinator: 'Query project status, dispatch a Worker with optional business task source, update business task lifecycle, complete a task, request and resolve structured human decisions, record project facts, or schedule and cancel self-wakeup reminders. Keep requestId stable for identical retries. This tool grants no additional engineering permissions.',
  worker: 'Query your visible project status, record task facts, or schedule and cancel self-wakeup reminders. Keep requestId stable for identical retries. This tool grants no additional engineering permissions.',
};

export const messageToolDescriptions: {
  coordinator: Record<Exclude<CoordinatorHostToolName, 'project_action'>, string>;
  worker: Record<Exclude<WorkerHostToolName, 'project_action'>, string>;
} = {
  coordinator: {
    send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to one of your Workers for explicit instructions, decisions, scope changes, or answers to blockers—never repeat long known checklists or send bare acknowledgements. Write lengthy materials to a file and reference its path. taskId is the recipient Worker. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
    send_group_message: 'Send text for people to your currently bound project group. This does not deliver an Agent input. Coordinator replies to users require this tool. Returns the original output ID and its current delivery state. Keep requestId stable for identical retries.',
  },
  worker: {
    send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to your project coordinator for completed deliverables, blockers, decisions, or scope changes—never paste full reports/logs or send bare acknowledgements. Write detailed reports to an artifact file and reference its path. taskId must be your coordinator taskId. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
  },
};

export function toolDescription(role: 'coordinator', tool: CoordinatorHostToolName): string;
export function toolDescription(role: 'worker', tool: WorkerHostToolName): string;
export function toolDescription(role: ProjectRole, tool: HostToolName): string;
export function toolDescription(role: ProjectRole, tool: HostToolName): string {
  if (tool === 'project_action') return projectActionDescriptions[role];
  if (role === 'coordinator') return messageToolDescriptions.coordinator[tool];
  if (tool === 'send_agent_message') return messageToolDescriptions.worker.send_agent_message;
  throw new Error(`Unsupported host tool "${tool}" for role "${role}"`);
}
