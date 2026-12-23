import { z } from 'zod';
import {
  businessLifecycleChangeSchema,
  businessSourceSelectorSchema,
  businessTaskIdSchema,
  decisionBriefSchema,
  decisionEscalationReasonSchema,
  decisionInterruptSchema,
  decisionKindSchema,
  decisionOptionSchema,
  decisionReviewStageSchema,
  dispatchBriefSchema,
  epochMillisecondsSchema,
  idSchema,
  projectRoleSchema,
  recordRequestBaseSchema,
  recordRequestSchema,
  recordScopeSchema,
  refineRecordRequest,
  textSchema,
  versionSchema,
  workerAccessModeSchema,
  type ProjectRole,
  type RecordScope,
} from './domain.js';
import { executionProfileSchema } from './execution.js';

export { idSchema, projectRoleSchema, recordRequestSchema, recordScopeSchema, textSchema, versionSchema, type ProjectRole, type RecordScope };

const workerRecordScopeSchema = z.strictObject({ kind: z.literal('task'), taskId: idSchema });

const statusSectionSchema = z.enum(['overview', 'issues', 'comments', 'records', 'tasks', 'messages', 'business_tasks', 'decisions']);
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

const requestDecisionActionSchema = z.strictObject({
  action: z.literal('request_decision'),
  requestId: idSchema,
  businessTaskId: businessTaskIdSchema.optional().describe('Existing active businessTaskId; omit and pass source to register or reuse a business task before dispatching a Worker.'),
  source: businessSourceSelectorSchema.optional().describe('Optional business source (issue, input, or project-record) to register or reuse a business task atomically when requesting a decision prior to dispatch.'),
  kind: decisionKindSchema,
  reviewStage: decisionReviewStageSchema.optional(),
  title: decisionInterruptSchema.shape.title,
  summary: decisionInterruptSchema.shape.summary.optional().describe('Concise plain-language summary of what needs human judgment. When brief is omitted or partial, the control plane automatically projects a structured SBAR decision card from title, summary, options, and recommendation.'),
  brief: decisionBriefSchema.optional().describe('Optional structured SBAR brief. You may supply full SBAR fields for rich cards or omit/partially fill it—the control plane fills missing SBAR projection fields automatically without rejecting your call.'),
  recommendation: decisionInterruptSchema.shape.recommendation.optional().describe('Optional concise recommended action and core tradeoff.'),
  options: z.array(decisionOptionSchema).max(32).optional().describe('Optional candidate options. Keep option titles concise; optional description / businessConsequence / engineeringConsequence are projected automatically when omitted.'),
  artifacts: decisionInterruptSchema.shape.artifacts.optional(),
  replaceExisting: z.boolean().optional(),
  escalationReason: decisionEscalationReasonSchema.optional().describe('Required when escalating a skipped review on trustLevel=auto; stored separately from summary and surfaced in Layer 2 audit drawer.'),
}).superRefine((data, ctx) => {
  const hasSummary = Boolean(data.summary?.trim());
  const hasBriefLead = Boolean(
    data.brief?.headline?.trim()
    || data.brief?.situation?.observedPhenomenon?.trim()
    || data.brief?.ibis?.issue?.trim()
    || data.brief?.contrastiveRootCause?.divergence?.trim(),
  );
  if (!hasSummary && !hasBriefLead) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'request_decision requires either a non-blank summary or a brief with headline/situation/ibis',
      path: ['summary'],
    });
  }
});

const completeTaskActionSchema = z.strictObject({
  action: z.literal('complete_task'),
  requestId: idSchema,
  taskId: idSchema,
  outcome: z.enum(['delivered', 'terminated']),
  deliveryReady: z.boolean().optional().describe(
    'Set true ONLY when this Worker completed actual code fixes and required verification and is ready to enter the pending batch verification / PR queue. Leave false (default) for read-only investigation, handoff, memory release, wait-for-slot, or non-PR closures. Forbidden when outcome is "terminated".',
  ),
  summary: textSchema,
  deliveryReferences: z.array(textSchema),
}).superRefine((data, ctx) => {
  if (data.outcome === 'terminated' && data.deliveryReady === true) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'deliveryReady cannot be true when outcome is "terminated"',
      path: ['deliveryReady'],
    });
  }
});

const cancelDecisionActionSchema = z.strictObject({
  action: z.literal('cancel_decision'),
  requestId: idSchema,
  decisionId: idSchema,
  reason: textSchema,
});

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

const coordinatorRecordActionSchema = recordRequestBaseSchema
  .extend({ action: z.literal('record') })
  .superRefine(refineRecordRequest);

export const coordinatorActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  z.strictObject({
    action: z.literal('dispatch'),
    requestId: idSchema,
    title: z.string().trim().min(1).max(120).optional().describe('Concise human-readable goal title for this Worker assignment (recommended under 40 chars), shown directly in the workbench instead of truncating the raw prompt.'),
    prompt: textSchema,
    brief: dispatchBriefSchema.optional().describe('Optional structured delegation brief (goal, acceptanceCriteria, boundaries, artifactPaths) assembled into the Worker initial mailbox message alongside primary issue/user/predecessor context.'),
    accessMode: workerAccessModeSchema.optional().describe('Optional workspace access guardrail for this Worker: "read-write" (default) or "read-only" (read-only workspace sandbox while retaining coordinator reporting tools).'),
    source: businessSourceSelectorSchema.optional(),
    businessTaskId: businessTaskIdSchema.optional(),
    predecessorTaskId: idSchema.optional(),
    issueId: idSchema.optional(),
    role: z.literal('worker').default('worker'),
    execution: executionProfileSchema,
    attachmentInputIds: z.array(idSchema).max(20).optional().describe('Optional saved coordinator input IDs whose image attachments should be forwarded to the Worker (in addition to images on a manual input business source).'),
  }),
  z.strictObject({
    action: z.literal('set_business_task_lifecycle'),
    requestId: idSchema,
    businessTaskId: businessTaskIdSchema,
    expectedVersion: versionSchema,
    lifecycle: businessLifecycleChangeSchema,
  }),
  completeTaskActionSchema,
  z.strictObject({ action: z.literal('open_group'), requestId: idSchema, taskId: idSchema }),
  requestDecisionActionSchema,
  cancelDecisionActionSchema,
  coordinatorRecordActionSchema,
]);

export const projectActionSchema = z.discriminatedUnion('action', [
  ...sharedActionSchemas,
  z.strictObject({
    action: z.literal('dispatch'),
    requestId: idSchema,
    title: z.string().trim().min(1).max(120).optional().describe('Concise human-readable goal title for this Worker assignment (recommended under 40 chars), shown directly in the workbench instead of truncating the raw prompt.'),
    prompt: textSchema,
    brief: dispatchBriefSchema.optional().describe('Optional structured delegation brief (goal, acceptanceCriteria, boundaries, artifactPaths) assembled into the Worker initial mailbox message alongside primary issue/user/predecessor context.'),
    accessMode: workerAccessModeSchema.optional().describe('Optional workspace access guardrail for this Worker: "read-write" (default) or "read-only" (read-only workspace sandbox while retaining coordinator reporting tools).'),
    source: businessSourceSelectorSchema.optional(),
    businessTaskId: businessTaskIdSchema.optional(),
    predecessorTaskId: idSchema.optional(),
    issueId: idSchema.optional(),
    role: z.literal('worker').default('worker'),
    execution: executionProfileSchema,
    attachmentInputIds: z.array(idSchema).max(20).optional().describe('Optional saved coordinator input IDs whose image attachments should be forwarded to the Worker (in addition to images on a manual input business source).'),
  }),
  z.strictObject({
    action: z.literal('set_business_task_lifecycle'),
    requestId: idSchema,
    businessTaskId: businessTaskIdSchema,
    expectedVersion: versionSchema,
    lifecycle: businessLifecycleChangeSchema,
  }),
  completeTaskActionSchema,
  z.strictObject({ action: z.literal('open_group'), requestId: idSchema, taskId: idSchema.optional() }),
  requestDecisionActionSchema,
  cancelDecisionActionSchema,
  coordinatorRecordActionSchema,
]);

export type WorkerAction = z.infer<typeof workerActionSchema>;
export type CoordinatorAction = z.infer<typeof coordinatorActionSchema>;
export type ProjectAction = z.infer<typeof projectActionSchema>;

export const agentMessageMaxChars = 1_500;
export const agentMessageHardMaxChars = 65_536;
const agentMessageTextSchema = z.string()
  .max(agentMessageHardMaxChars, `Agent message text must be at most ${agentMessageHardMaxChars} characters`)
  .refine(value => value.trim().length > 0, 'Text must not be blank');

export const agentMessageSchema = z.strictObject({
  requestId: idSchema,
  taskId: idSchema,
  text: agentMessageTextSchema,
  references: z.array(z.union([
    textSchema,
    z.strictObject({ messageId: idSchema, chatId: idSchema, senderId: idSchema }),
  ])).max(100).optional(),
  attachmentInputIds: z.array(idSchema).max(20).optional().describe('Optional saved input IDs from your mailbox whose image attachments should be forwarded to the recipient.'),
});

export const coordinatorAgentMessageSchema = agentMessageSchema.extend({
  interruptCurrentTurn: z.boolean().optional().describe('Legacy optional flag; normal running AGY and Codex targets support native mid-turn steer without interrupting tools.'),
});

export const coordinatorGroupMessageMaxChars = 1_000;
export const coordinatorGroupMessageHardMaxChars = 32_768;
const coordinatorGroupMessageTextSchema = z.string()
  .max(
    coordinatorGroupMessageHardMaxChars,
    `Coordinator send_group_message text must be at most ${coordinatorGroupMessageHardMaxChars} characters`,
  )
  .refine(value => value.trim().length > 0, 'Text must not be blank');

export const groupMessageSchema = z.strictObject({
  requestId: idSchema,
  text: textSchema,
});

export const coordinatorGroupMessageSchema = z.strictObject({
  requestId: idSchema,
  text: coordinatorGroupMessageTextSchema,
});

export const workerToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: workerActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
]);

export const coordinatorToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: coordinatorActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: coordinatorAgentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: coordinatorGroupMessageSchema }),
]);

export const projectToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('project_action'), arguments: projectActionSchema }),
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: coordinatorAgentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
]);

export type ProjectToolCall = z.infer<typeof projectToolCallSchema>;
export type AgentMessageArgs = z.infer<typeof coordinatorAgentMessageSchema>;
export type GroupMessageArgs = z.infer<typeof groupMessageSchema>;

export const hostToolNames = ['project_action', 'send_agent_message', 'send_group_message'] as const;
export type HostToolName = typeof hostToolNames[number];

export const projectActionDescriptions: Record<ProjectRole, string> = {
  coordinator: 'Query project status (including section decisions and business_tasks), dispatch a Worker with optional business task source, structured brief (goal, acceptanceCriteria, boundaries, artifactPaths), and accessMode ("read-write" default or "read-only" for read-only workspace investigation/review), request or cancel structured human decisions (request_decision / cancel_decision; mandatory SBAR Endsley L1/L2/L3 brief with category, situation, contrastiveRootCause, ibis, neutral option titles without （推荐） suffixes, L3 businessConsequence/engineeringConsequence, zero cross-field duplication, sink escalation/code symbols/commit hashes/test names/side effects into escalationReason + brief.audit, and on trustLevel=auto skip routine reviews and supply escalationReason separately only when human judgment is strictly required), update business task lifecycle (including optional active deliveryState: "none" | "queued" | "dispatched"), open a Worker group, complete a task (pass deliveryReady: true ONLY when actual code fixes & verification are ready for batch verification/PR; keep false for investigation, handoff, or memory release), record project facts (supports pinned:true for protected durable rule slots up to 6 and archived:true to retire obsolete keys; keep entries <= 2000 chars and avoid per-issue status or manual queue logs because automatic context already includes the active business tasks & concurrency index), or schedule and cancel self-wakeup reminders. Keep requestId stable for identical retries. This tool grants no additional engineering permissions.',
  worker: 'Query your visible project status, open your own task group, record task facts, or schedule and cancel self-wakeup reminders. Keep requestId stable for identical retries. This tool grants no additional engineering permissions.',
};

export const messageToolDescriptions: Record<ProjectRole, Record<Exclude<HostToolName, 'project_action'>, string>> = {
  coordinator: {
    send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to one of your Workers for explicit instructions, decisions, scope changes, or answers to blockers—never repeat long known checklists or send bare acknowledgements. Write lengthy materials to a file and reference its path. taskId is the recipient Worker. Check the returned receipt: if deliveredNow is false, the Worker is mid-turn on a backend without mid-turn steer and has NOT seen this message yet—never tell the user it already pivoted; either pass interruptCurrentTurn: true for an urgent override or terminate and dispatch a dedicated parallel Worker. Keep requestId stable for identical retries.`,
    send_group_message: `Send concise text (hard limit ${coordinatorGroupMessageMaxChars} chars) for people to your currently bound project group. For reviews, approvals, or questions with detailed context, save details to a managed artifact file and call project_action(request_decision) instead. This does not deliver an Agent input. Returns the original output ID and its current delivery state. Keep requestId stable for identical retries.`,
  },
  worker: {
    send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to your project coordinator for completed deliverables, blockers, decisions, or scope changes—never paste full reports/logs or send bare acknowledgements. Write detailed reports to an artifact file and reference its path. taskId must be your coordinator taskId. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
    send_group_message: 'Send explicit text for people to your currently bound task group. This does not deliver an Agent input. Ordinary Worker replies already appear in its task group. Returns the original output ID and its current delivery state. Keep requestId stable for identical retries.',
  },
};

export function toolDescription(role: ProjectRole, tool: HostToolName): string {
  return tool === 'project_action' ? projectActionDescriptions[role] : messageToolDescriptions[role][tool];
}
