import { z } from 'zod';
import {
  businessTaskClosureOutcomeSchema,
  businessTaskIdSchema,
  businessTaskOpenStatusSchema,
  businessTaskWaitingCategorySchema,
  businessTaskWaitingSummaryInputSchema,
  decisionIdSchema,
  decisionOptionSchema,
  deliverableInputSchema,
  epochMillisecondsSchema,
  externalWatchRefInputSchema,
  idSchema,
  projectNoteKindSchema,
  projectNoteStatusSchema,
  projectRoleSchema,
  recordScopeSchema,
  textSchema,
  versionSchema,
  workerAuthorizationSchema,
  workerFinishOutcomeSchema,
  type ProjectRole,
  type RecordScope,
} from './domain.js';
import {
  executionNodeNameSchema,
  reasoningEffortSchema,
  workerNodePoolSchema,
  workerQueuePrioritySchema,
} from './execution.js';

export { idSchema, projectRoleSchema, recordScopeSchema, textSchema, versionSchema, type ProjectRole, type RecordScope };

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

export const manageReminderArgsSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('schedule'),
    requestId: idSchema.describe('Stable idempotency key for this reminder.'),
    dueAt: epochMillisecondsSchema.describe('Epoch timestamp in milliseconds when the one-shot self-wakeup reminder should fire.'),
    text: textSchema.describe('Reminder payload delivered back to your mailbox when due.'),
  }).describe('Schedule a one-shot self-wakeup reminder.'),
  z.strictObject({
    action: z.literal('cancel'),
    requestId: idSchema.describe('Stable idempotency key for this cancellation.'),
    reminderId: idSchema.describe('Scheduled reminder ID from current context.'),
  }).describe('Cancel a previously scheduled self-wakeup reminder.'),
]);

export const coordinatorProjectBoardArgsSchema = z.strictObject({
  view: z.enum(['active', 'triage_issues', 'task_detail', 'archived', 'issues', 'comments', 'messages', 'rules'])
    .default('active')
    .describe('Read-only board view to query. Defaults to "active".'),
  businessTaskId: businessTaskIdSchema.describe('Target business task ID (required when view is "task_detail").').optional(),
  closureOutcome: businessTaskClosureOutcomeSchema.describe('Optional closure outcome filter when view is "archived".').optional(),
  query: z.string().trim().min(1).max(200).describe('Optional keyword filter for views "archived", "issues", or "rules".').optional(),
  kind: projectNoteKindSchema.describe('Optional kind filter ("rule" or "note") when view is "rules".').optional(),
  status: projectNoteStatusSchema.default('active').describe('Optional status filter ("active" or "archived", default "active") when view is "rules".'),
  scope: z.enum(['project', 'coordinator', 'task']).describe('Optional scope filter when view is "rules".').optional(),
  offset: versionSchema.default(0).describe('Zero-based pagination offset (default 0).'),
  limit: z.number().int().min(1).max(100).default(20).describe('Maximum items to return (1-100, default 20).'),
}).superRefine((value, ctx) => {
  if (value.view === 'task_detail' && !value.businessTaskId) {
    ctx.addIssue({
      code: 'custom',
      path: ['businessTaskId'],
      message: 'businessTaskId is required when view is "task_detail"',
    });
  }
});

export const workerProjectBoardArgsSchema = z.strictObject({
  view: z.enum(['my_task', 'issues', 'comments', 'messages'])
    .default('my_task')
    .describe('Read-only view to query. Defaults to "my_task".'),
  offset: versionSchema.default(0).describe('Zero-based pagination offset (default 0).'),
  limit: z.number().int().min(1).max(100).default(20).describe('Maximum items to return (1-100, default 20).'),
});

export const projectBoardArgsSchema = z.union([
  coordinatorProjectBoardArgsSchema,
  workerProjectBoardArgsSchema,
]);

export const businessTaskSourceInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('issue'),
    issueId: idSchema.describe('Tracked project GitHub issueId.'),
  }),
  z.strictObject({
    kind: z.literal('user_input'),
    inputId: idSchema.describe('Coordinator inbox user message inputId.'),
  }),
  z.strictObject({
    kind: z.literal('worker_report'),
    inputId: idSchema.describe('Coordinator inbox worker report inputId.'),
  }),
  z.strictObject({
    kind: z.literal('manual'),
  }),
]);

const waitingCategoryArgSchema = businessTaskWaitingCategorySchema
  .describe('Required when status is "waiting": structured wait category — "dependency" (waiting on prerequisite task(s)), "resource" (waiting on test device/environment/concurrency slot), "merge_batch" (verified and waiting to join a batch/release PR), "external" (waiting on upstream fix, colleague, or external reply), or "other" (other explicit wait condition).')
  .optional();

const waitingSummaryArgSchema = businessTaskWaitingSummaryInputSchema
  .describe('Required when status is "waiting": concise one-line wait condition (<= 80 chars) stating ONLY what or whom is being waited on (e.g. "等 test-perf 实机两轮验收", "等 OpenTest#2052 修复合入"). Put completed progress in "summary" and optional extra wait details in "statusNote".')
  .optional();

const watchRefsArgSchema = z.array(externalWatchRefInputSchema).max(50);

const createBusinessTaskActionSchema = z.strictObject({
  action: z.literal('create'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  title: z.string().trim().min(1).max(200).describe('Concise, human-readable business task title (1-200 chars).'),
  goal: z.string().max(131_072).describe('Optional objective, scope, and acceptance criteria.').optional(),
  status: businessTaskOpenStatusSchema.default('open').describe('Initial declared status ("open", "waiting", or "blocked"). Defaults to "open".'),
  waitingCategory: waitingCategoryArgSchema,
  waitingSummary: waitingSummaryArgSchema,
  statusNote: z.string().max(16_384).describe('Required when status is "blocked": explains what is blocking progress. Optional supplementary detail when status is "waiting".').optional(),
  summary: z.string().max(16_384).describe('Optional one-sentence current progress summary for the owner.').optional(),
  deliverables: z.array(deliverableInputSchema).max(200).describe('Optional initial structured deliverables (kind + ref + label/url/meta).').optional(),
  issueIds: z.array(idSchema).max(100).describe('Optional tracked project GitHub issueIds referenced by this task (many-to-many).').optional(),
  watchRefs: watchRefsArgSchema.describe('Optional external GitHub Issue/PR references (colleague-owned issues, PRs, cross-repo items) to watch for state changes and comments (accepts "owner/repo#123", GitHub issue/PR URL, or { repository, number }). Omit tracked issues already linked via source/issueIds; they are synced automatically.').optional(),
  waitForTaskIds: z.array(businessTaskIdSchema).max(50).describe('Optional business task IDs that must close before this task resumes (valid only when status is "waiting").').optional(),
  source: businessTaskSourceInputSchema.default({ kind: 'manual' }).describe('Provenance record for this task (not unique identity). Defaults to manual.'),
}).superRefine((value, ctx) => {
  if (value.status !== 'waiting') {
    if (value.waitingCategory !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory can only be set when status is "waiting"',
      });
    }
    if (value.waitingSummary !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary can only be set when status is "waiting"',
      });
    }
  }
  if (value.status === 'waiting') {
    if (value.waitingCategory === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory is required when status is "waiting"',
      });
    }
    if (value.waitingSummary === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary is required when status is "waiting"',
      });
    }
  }
  if (value.status === 'blocked' && !value.statusNote?.trim()) {
    ctx.addIssue({
      code: 'custom',
      path: ['statusNote'],
      message: 'statusNote is required when status is "blocked"',
    });
  }
  if ((value.waitForTaskIds?.length ?? 0) > 0 && value.status !== 'waiting') {
    ctx.addIssue({
      code: 'custom',
      path: ['waitForTaskIds'],
      message: 'waitForTaskIds can only be set when status is "waiting"',
    });
  }
}).describe('Create a new business task.');

const updateBusinessTaskActionSchema = z.strictObject({
  action: z.literal('update'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  businessTaskId: businessTaskIdSchema.describe('Target non-closed business task ID.'),
  title: z.string().trim().min(1).max(200).describe('Updated business task title.').optional(),
  goal: z.string().max(131_072).describe('Updated objective and acceptance scope.').optional(),
  status: businessTaskOpenStatusSchema.describe('Updated declared status ("open", "waiting", or "blocked").').optional(),
  waitingCategory: waitingCategoryArgSchema,
  waitingSummary: waitingSummaryArgSchema,
  statusNote: z.string().max(16_384).describe('Required when effective status is "blocked". Optional supplementary detail when status is "waiting".').optional(),
  summary: z.string().max(16_384).describe('Updated one-sentence progress summary for the owner.').optional(),
  deliverables: z.array(deliverableInputSchema).max(200).describe('Replace full structured deliverables list (mutually exclusive with addDeliverables).').optional(),
  addDeliverables: z.array(deliverableInputSchema).max(200).describe('Append unique structured deliverables (mutually exclusive with deliverables).').optional(),
  issueIds: z.array(idSchema).max(100).describe('Replace referenced issueIds list (mutually exclusive with addIssueIds).').optional(),
  addIssueIds: z.array(idSchema).max(100).describe('Append unique tracked issueIds (mutually exclusive with issueIds).').optional(),
  watchRefs: watchRefsArgSchema.describe('Replace external GitHub Issue/PR watch references (mutually exclusive with addWatchRefs/removeWatchRefs); omit tracked issues already linked to this task via source/issueIds.').optional(),
  addWatchRefs: watchRefsArgSchema.describe('Append unique external GitHub Issue/PR watch references (mutually exclusive with watchRefs); omit tracked issues already linked to this task via source/issueIds.').optional(),
  removeWatchRefs: watchRefsArgSchema.describe('Remove matching external GitHub Issue/PR watch references (mutually exclusive with watchRefs).').optional(),
  waitForTaskIds: z.array(businessTaskIdSchema).max(50).describe('Replace active prerequisite business task IDs (non-empty requires effective status "waiting"; must not create cycles).').optional(),
}).superRefine((value, ctx) => {
  if (value.deliverables !== undefined && value.addDeliverables !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['addDeliverables'],
      message: 'Specify either deliverables or addDeliverables, not both',
    });
  }
  if (value.issueIds !== undefined && value.addIssueIds !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['addIssueIds'],
      message: 'Specify either issueIds or addIssueIds, not both',
    });
  }
  if (value.watchRefs !== undefined && (value.addWatchRefs !== undefined || value.removeWatchRefs !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: [value.addWatchRefs !== undefined ? 'addWatchRefs' : 'removeWatchRefs'],
      message: 'Specify either watchRefs or addWatchRefs/removeWatchRefs, not both',
    });
  }
  if (value.status !== undefined && value.status !== 'waiting') {
    if (value.waitingCategory !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory can only be set when status is "waiting"',
      });
    }
    if (value.waitingSummary !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary can only be set when status is "waiting"',
      });
    }
  }
  if (value.status === 'waiting') {
    if (value.waitingCategory === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory is required when setting status to "waiting"',
      });
    }
    if (value.waitingSummary === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary is required when setting status to "waiting"',
      });
    }
  }
  if (value.status === 'blocked' && value.statusNote !== undefined && !value.statusNote.trim()) {
    ctx.addIssue({
      code: 'custom',
      path: ['statusNote'],
      message: 'statusNote must be non-empty when status is "blocked"',
    });
  }
  if ((value.waitForTaskIds?.length ?? 0) > 0 && value.status !== undefined && value.status !== 'waiting') {
    ctx.addIssue({
      code: 'custom',
      path: ['waitForTaskIds'],
      message: 'waitForTaskIds can only be set when status is "waiting"',
    });
  }
}).describe('Update a non-closed business task.');

const closeBusinessTaskActionSchema = z.strictObject({
  action: z.literal('close'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  businessTaskId: businessTaskIdSchema.describe('Target business task ID to close.'),
  outcome: businessTaskClosureOutcomeSchema.describe('Required closure outcome: delivered, handed_off, not_needed, or abandoned.'),
  summary: z.string().trim().min(1).max(16_384).describe('Required concise closure conclusion and verification evidence for the owner.'),
  deliverables: z.array(deliverableInputSchema).max(200).describe('Replace final structured deliverables list (mutually exclusive with addDeliverables).').optional(),
  addDeliverables: z.array(deliverableInputSchema).max(200).describe('Append unique final structured deliverables (mutually exclusive with deliverables).').optional(),
  autoFinishWorkers: z.boolean().default(false).describe('When true, atomically finish stopped active workers under this task; running or approval-pending workers still block closure.'),
  dismissOpenDecisionsReason: z.string().trim().min(1).max(4_096).describe('When provided, atomically dismiss open human decisions bound to this task with this reason.').optional(),
}).superRefine((value, ctx) => {
  if (value.deliverables !== undefined && value.addDeliverables !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['addDeliverables'],
      message: 'Specify either deliverables or addDeliverables, not both',
    });
  }
}).describe('Close a business task with strict consistency checks.');

const reopenBusinessTaskActionSchema = z.strictObject({
  action: z.literal('reopen'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  businessTaskId: businessTaskIdSchema.describe('Target closed business task ID to reopen.'),
  status: businessTaskOpenStatusSchema.default('open').describe('Target declared status after reopening ("open", "waiting", or "blocked"). Defaults to "open".'),
  waitingCategory: waitingCategoryArgSchema,
  waitingSummary: waitingSummaryArgSchema,
  summary: z.string().trim().min(1).max(16_384).describe('Required reason for reopening the business task.'),
  statusNote: z.string().max(16_384).describe('Required when status is "blocked". Optional supplementary detail when status is "waiting".').optional(),
  watchRefs: watchRefsArgSchema.describe('Optional external GitHub Issue/PR watch references to replace existing watches on reopen; omit to keep existing watches and re-arm non-merged targets.').optional(),
  waitForTaskIds: z.array(businessTaskIdSchema).max(50).describe('Optional prerequisite business task IDs (valid only when status is "waiting").').optional(),
}).superRefine((value, ctx) => {
  if (value.status !== 'waiting') {
    if (value.waitingCategory !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory can only be set when status is "waiting"',
      });
    }
    if (value.waitingSummary !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary can only be set when status is "waiting"',
      });
    }
  }
  if (value.status === 'waiting') {
    if (value.waitingCategory === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory is required when status is "waiting"',
      });
    }
    if (value.waitingSummary === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary is required when status is "waiting"',
      });
    }
  }
  if (value.status === 'blocked' && !value.statusNote?.trim()) {
    ctx.addIssue({
      code: 'custom',
      path: ['statusNote'],
      message: 'statusNote is required when status is "blocked"',
    });
  }
  if ((value.waitForTaskIds?.length ?? 0) > 0 && value.status !== 'waiting') {
    ctx.addIssue({
      code: 'custom',
      path: ['waitForTaskIds'],
      message: 'waitForTaskIds can only be set when status is "waiting"',
    });
  }
}).describe('Explicitly reopen a closed business task.');

export const manageBusinessTaskArgsSchema = z.discriminatedUnion('action', [
  createBusinessTaskActionSchema,
  updateBusinessTaskActionSchema,
  closeBusinessTaskActionSchema,
  reopenBusinessTaskActionSchema,
]);

const dispatchNewTaskSchema = z.strictObject({
  title: z.string().trim().min(1).max(200).describe('Concise title for the newly created business task (1-200 chars).'),
  goal: z.string().max(131_072).describe('Optional objective and acceptance scope.').optional(),
  summary: z.string().max(16_384).describe('Optional initial one-sentence summary.').optional(),
  issueIds: z.array(idSchema).max(100).describe('Optional tracked project GitHub issueIds referenced by this task.').optional(),
  watchRefs: watchRefsArgSchema.describe('Optional external GitHub Issue/PR references (colleague-owned issues, PRs, cross-repo items) to watch for state changes and comments. Omit tracked issues already linked via source/issueIds; they are synced automatically.').optional(),
  source: businessTaskSourceInputSchema.default({ kind: 'manual' }).describe('Provenance record for the new business task. Defaults to manual.'),
});

export const workerDispatchExecutionSchema = z.strictObject({
  backend: z.string().trim().min(1),
  node: executionNodeNameSchema.optional(),
  model: z.string().trim().min(1),
  reasoningEffort: reasoningEffortSchema,
});
export type WorkerDispatchExecution = z.infer<typeof workerDispatchExecutionSchema>;

const dispatchWorkerActionSchema = z.strictObject({
  action: z.literal('dispatch'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  title: z.string().trim().min(1).max(120).describe('Concise human-readable goal title for this Worker assignment (1-120 chars).'),
  prompt: textSchema.describe('Self-contained delegation brief: goal, necessary background, scope and prohibitions, existing decisions, verifiable acceptance criteria, and delivery expectations.'),
  execution: workerDispatchExecutionSchema.describe('Worker capability profile chosen from workerExecutionProfiles (backend, model, reasoningEffort). Omit node to schedule across the project default nodePool, or specify node as a single-node narrowing shortcut.'),
  priority: workerQueuePrioritySchema.default('normal').describe('Optional queue priority: "high", "normal" (default), or "low".'),
  candidateNodes: workerNodePoolSchema.describe('Optional ordered subset of projectNodePool to narrow candidate execution nodes for this Worker. Omit to inherit projectNodePool.').optional(),
  businessTaskId: businessTaskIdSchema.describe('Existing non-closed business task ID to attach this Worker to (provide exactly one of businessTaskId or newTask).').optional(),
  newTask: dispatchNewTaskSchema.describe('Create a new open business task atomically for this Worker (provide exactly one of businessTaskId or newTask).').optional(),
  supersedeWorkerId: idSchema.describe('Optional existing worker taskId in the SAME business task to atomically mark superseded and hand off from.').optional(),
  predecessorWorkerId: idSchema.describe('Optional completed worker taskId in this project whose completion summary is passed as handoff context without changing its status.').optional(),
  authorization: workerAuthorizationSchema.describe('Optional explicit authorization reference (resolved decision or verified user message) recorded on the worker assignment.').optional(),
}).superRefine((value, ctx) => {
  const hasExisting = value.businessTaskId !== undefined;
  const hasNew = value.newTask !== undefined;
  if (hasExisting === hasNew) {
    ctx.addIssue({
      code: 'custom',
      path: ['businessTaskId'],
      message: 'Provide exactly one of businessTaskId or newTask',
    });
  }
  if (value.execution.node !== undefined && value.candidateNodes !== undefined) {
    if (value.candidateNodes.length !== 1 || value.candidateNodes[0] !== value.execution.node) {
      ctx.addIssue({
        code: 'custom',
        path: ['candidateNodes'],
        message: 'When both execution.node and candidateNodes are specified, candidateNodes must match [execution.node]',
      });
    }
  }
  if (value.supersedeWorkerId !== undefined && hasNew) {
    ctx.addIssue({
      code: 'custom',
      path: ['supersedeWorkerId'],
      message: 'supersedeWorkerId requires businessTaskId (cannot supersede a worker while creating a brand-new task)',
    });
  }
  if (
    value.supersedeWorkerId !== undefined
    && value.predecessorWorkerId !== undefined
    && value.supersedeWorkerId === value.predecessorWorkerId
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['predecessorWorkerId'],
      message: 'supersedeWorkerId and predecessorWorkerId must refer to different workers',
    });
  }
}).describe('Dispatch a new Worker attached to an existing or atomically created business task.');

const updateQueuedWorkerActionSchema = z.strictObject({
  action: z.literal('update_queued'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  workerTaskId: idSchema.describe('Owned queued unbound Worker taskId to update before it binds to a physical node.'),
  priority: workerQueuePrioritySchema.describe('Updated queue priority ("high", "normal", or "low").').optional(),
  prompt: textSchema.describe('Updated delegation brief delivered when this Worker starts its first turn.').optional(),
  candidateNodes: workerNodePoolSchema.nullable().describe('Updated candidate node pool (ordered subset of projectNodePool), or null to inherit projectNodePool.').optional(),
  hold: z.boolean().describe('Set true to hold (pause) the queued Worker out of the queue, or false to resume queueing at current time.').optional(),
}).superRefine((value, ctx) => {
  if (
    value.priority === undefined
    && value.prompt === undefined
    && value.candidateNodes === undefined
    && value.hold === undefined
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['workerTaskId'],
      message: 'update_queued requires at least one of priority, prompt, candidateNodes, or hold',
    });
  }
}).describe('Update priority, prompt, candidateNodes, or hold status of a queued unbound Worker before node binding.');

const finishWorkerTaskUpdateSchema = z.strictObject({
  status: businessTaskOpenStatusSchema.describe('Updated business task status ("open", "waiting", or "blocked").').optional(),
  waitingCategory: waitingCategoryArgSchema,
  waitingSummary: waitingSummaryArgSchema,
  summary: z.string().max(16_384).describe('Updated business task summary.').optional(),
  statusNote: z.string().max(16_384).describe('Required when status is "blocked". Optional supplementary detail when status is "waiting".').optional(),
  addDeliverables: z.array(deliverableInputSchema).max(200).describe('Optional structured deliverables to append to the business task.').optional(),
  watchRefs: watchRefsArgSchema.describe('Replace external GitHub Issue/PR watch references (mutually exclusive with addWatchRefs/removeWatchRefs); omit tracked issues already linked to this task via source/issueIds.').optional(),
  addWatchRefs: watchRefsArgSchema.describe('Append unique external GitHub Issue/PR watch references (mutually exclusive with watchRefs); omit tracked issues already linked to this task via source/issueIds.').optional(),
  removeWatchRefs: watchRefsArgSchema.describe('Remove matching external GitHub Issue/PR watch references (mutually exclusive with watchRefs).').optional(),
  waitForTaskIds: z.array(businessTaskIdSchema).max(50).describe('Optional prerequisite business task IDs (non-empty requires effective status "waiting").').optional(),
}).superRefine((value, ctx) => {
  if (value.watchRefs !== undefined && (value.addWatchRefs !== undefined || value.removeWatchRefs !== undefined)) {
    ctx.addIssue({
      code: 'custom',
      path: [value.addWatchRefs !== undefined ? 'addWatchRefs' : 'removeWatchRefs'],
      message: 'Specify either watchRefs or addWatchRefs/removeWatchRefs, not both',
    });
  }
  if (value.status !== undefined && value.status !== 'waiting') {
    if (value.waitingCategory !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory can only be set when status is "waiting"',
      });
    }
    if (value.waitingSummary !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary can only be set when status is "waiting"',
      });
    }
  }
  if (value.status === 'waiting') {
    if (value.waitingCategory === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory is required when setting status to "waiting"',
      });
    }
    if (value.waitingSummary === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary is required when setting status to "waiting"',
      });
    }
  }
  if (value.status === 'blocked' && value.statusNote !== undefined && !value.statusNote.trim()) {
    ctx.addIssue({
      code: 'custom',
      path: ['statusNote'],
      message: 'statusNote must be non-empty when status is "blocked"',
    });
  }
  if ((value.waitForTaskIds?.length ?? 0) > 0 && value.status !== undefined && value.status !== 'waiting') {
    ctx.addIssue({
      code: 'custom',
      path: ['waitForTaskIds'],
      message: 'waitForTaskIds can only be set when status is "waiting"',
    });
  }
});

const finishWorkerCloseTaskSchema = z.strictObject({
  outcome: businessTaskClosureOutcomeSchema.describe('Closure outcome for the owning business task.'),
  summary: z.string().trim().min(1).max(16_384).describe('Optional closure summary (defaults to the worker finish summary).').optional(),
  deliverables: z.array(deliverableInputSchema).max(200).describe('Replace final structured deliverables list (mutually exclusive with addDeliverables).').optional(),
  addDeliverables: z.array(deliverableInputSchema).max(200).describe('Append unique final structured deliverables (mutually exclusive with deliverables).').optional(),
  autoFinishWorkers: z.boolean().default(false).describe('When true, also auto-finish any other stopped active workers on the same business task.'),
  dismissOpenDecisionsReason: z.string().trim().min(1).max(4_096).describe('When provided, dismiss open decisions bound to the business task with this reason.').optional(),
}).superRefine((value, ctx) => {
  if (value.deliverables !== undefined && value.addDeliverables !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['addDeliverables'],
      message: 'Specify either deliverables or addDeliverables, not both',
    });
  }
});

const finishWorkerActionSchema = z.strictObject({
  action: z.literal('finish'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  workerTaskId: idSchema.describe('Owned Worker taskId to mark finished.'),
  outcome: workerFinishOutcomeSchema.describe('Formal worker assignment outcome: "delivered" or "terminated".'),
  summary: z.string().trim().min(1).max(16_384).describe('Concise 1-2 sentence verified conclusion and key evidence.'),
  deliverables: z.array(deliverableInputSchema).max(200).default([]).describe('Structured delivery references (kind + ref + label/url/meta).'),
  taskUpdate: finishWorkerTaskUpdateSchema.describe('Optional atomic update to the owning business task (mutually exclusive with closeTask).').optional(),
  closeTask: finishWorkerCloseTaskSchema.describe('Optional atomic closure of the owning business task after finishing this worker (mutually exclusive with taskUpdate).').optional(),
}).superRefine((value, ctx) => {
  if (value.taskUpdate !== undefined && value.closeTask !== undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['closeTask'],
      message: 'Specify at most one of taskUpdate or closeTask',
    });
  }
}).describe('Finish an owned Worker assignment and optionally update or close its business task atomically.');

const reopenWorkerActionSchema = z.strictObject({
  action: z.literal('reopen'),
  requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
  workerTaskId: idSchema.describe('Owned Worker taskId to explicitly reopen back to active.'),
  reason: z.string().trim().min(1).max(4_096).describe('Required reason for explicitly reopening the finished worker.'),
}).describe('Explicitly reopen a finished Worker assignment (only allowed when its business task is not closed).');

export const manageWorkerArgsSchema = z.discriminatedUnion('action', [
  dispatchWorkerActionSchema,
  updateQueuedWorkerActionSchema,
  finishWorkerActionSchema,
  reopenWorkerActionSchema,
]);

export const manageDecisionArgsSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('request'),
    requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
    title: z.string().trim().min(1).max(240).describe('Concise decision question shown to the owner (recommended <= 80 chars).'),
    summary: textSchema.describe('Self-contained decision brief: background, impact/risks, tradeoffs across options, and recommendation rationale so the owner can decide without reading logs.'),
    options: z.array(decisionOptionSchema).min(1).max(6).refine(
      opts => new Set(opts.map(o => o.id)).size === opts.length,
      'Duplicate decision option id',
    ).describe('1 to 6 selectable options with unique ids; include concise option description and mark recommended when appropriate.'),
    businessTaskId: businessTaskIdSchema.describe('Related business task ID (provide whenever this decision belongs to a specific business task).').optional(),
    mirrorToFeishu: z.boolean().default(true).describe('Defaults to true. Automatically posts the full decision notice (title, summary, and options) to the project Feishu group; do not call send_group_message for the same decision when true. Set to false only when sending a single combined custom group message.'),
  }).describe('Register a self-contained structured human decision awaiting owner confirmation.'),
  z.strictObject({
    action: z.literal('resolve'),
    requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
    decisionId: decisionIdSchema.describe('Target open decision ID.'),
    outcome: z.enum(['resolved', 'dismissed']).describe('Close outcome: resolved with user reply or dismissed as obsolete.'),
    selectedOptionId: idSchema.describe('Selected option ID when outcome is resolved.').optional(),
    note: z.string().trim().min(1).max(16_384).describe('Resolution note or dismissal reason.'),
  }).describe('Close an open human decision when answered via Feishu group or no longer needed.'),
]);

export const projectRuleScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.literal('coordinator') }),
]);

export const manageProjectRuleArgsSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('upsert'),
    requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
    key: idSchema.describe('Logical rule or note key.'),
    kind: projectNoteKindSchema.describe('"rule" for persistent policies injected into hot context, or "note" for on-demand reference notes.'),
    scope: projectRuleScopeSchema.describe('Visibility scope: "project" (visible to coordinator and workers) or "coordinator" (coordinator-only).'),
    text: textSchema.describe('Durable rule or note content.'),
  }).describe('Create or overwrite a project rule or reference note by key without global version locking.'),
  z.strictObject({
    action: z.literal('archive'),
    requestId: idSchema.describe('Stable idempotency key; retries must use identical arguments.'),
    key: idSchema.describe('Existing rule or note key to archive.'),
    scope: projectRuleScopeSchema.describe('Scope of the existing rule or note.'),
    reason: z.string().trim().min(1).max(4_096).describe('Optional reason for archiving this rule or note.').optional(),
  }).describe('Archive an outdated rule or note so it exits hot context while retaining version history.'),
]);

export const workerToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('manage_reminder'), arguments: manageReminderArgsSchema }),
  z.strictObject({ tool: z.literal('project_board'), arguments: workerProjectBoardArgsSchema }),
]);

export const coordinatorToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
  z.strictObject({ tool: z.literal('manage_reminder'), arguments: manageReminderArgsSchema }),
  z.strictObject({ tool: z.literal('project_board'), arguments: coordinatorProjectBoardArgsSchema }),
  z.strictObject({ tool: z.literal('manage_business_task'), arguments: manageBusinessTaskArgsSchema }),
  z.strictObject({ tool: z.literal('manage_worker'), arguments: manageWorkerArgsSchema }),
  z.strictObject({ tool: z.literal('manage_decision'), arguments: manageDecisionArgsSchema }),
  z.strictObject({ tool: z.literal('manage_project_rule'), arguments: manageProjectRuleArgsSchema }),
]);

export const projectToolCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('send_agent_message'), arguments: agentMessageSchema }),
  z.strictObject({ tool: z.literal('send_group_message'), arguments: groupMessageSchema }),
  z.strictObject({ tool: z.literal('manage_reminder'), arguments: manageReminderArgsSchema }),
  z.strictObject({ tool: z.literal('project_board'), arguments: projectBoardArgsSchema }),
  z.strictObject({ tool: z.literal('manage_business_task'), arguments: manageBusinessTaskArgsSchema }),
  z.strictObject({ tool: z.literal('manage_worker'), arguments: manageWorkerArgsSchema }),
  z.strictObject({ tool: z.literal('manage_decision'), arguments: manageDecisionArgsSchema }),
  z.strictObject({ tool: z.literal('manage_project_rule'), arguments: manageProjectRuleArgsSchema }),
]);

export type AgentMessageArgs = z.infer<typeof agentMessageSchema>;
export type GroupMessageArgs = z.infer<typeof groupMessageSchema>;
export type ManageReminderArgs = z.infer<typeof manageReminderArgsSchema>;
export type CoordinatorProjectBoardArgs = z.infer<typeof coordinatorProjectBoardArgsSchema>;
export type WorkerProjectBoardArgs = z.infer<typeof workerProjectBoardArgsSchema>;
export type ProjectBoardArgs = z.infer<typeof projectBoardArgsSchema>;
export type BusinessTaskSourceInput = z.infer<typeof businessTaskSourceInputSchema>;
export type ManageBusinessTaskArgs = z.infer<typeof manageBusinessTaskArgsSchema>;
export type ManageWorkerArgs = z.infer<typeof manageWorkerArgsSchema>;
export type ManageDecisionArgs = z.infer<typeof manageDecisionArgsSchema>;
export type ProjectRuleScope = z.infer<typeof projectRuleScopeSchema>;
export type ManageProjectRuleArgs = z.infer<typeof manageProjectRuleArgsSchema>;
export type WorkerToolCall = z.infer<typeof workerToolCallSchema>;
export type CoordinatorToolCall = z.infer<typeof coordinatorToolCallSchema>;
export type CoordinatorToolCallInput = z.input<typeof coordinatorToolCallSchema>;
export type ProjectToolCall = z.infer<typeof projectToolCallSchema>;
export type ProjectToolCallInput = z.input<typeof projectToolCallSchema>;

export const coordinatorHostToolNames = [
  'send_agent_message',
  'send_group_message',
  'manage_reminder',
  'project_board',
  'manage_business_task',
  'manage_worker',
  'manage_decision',
  'manage_project_rule',
] as const;

export const workerHostToolNames = [
  'send_agent_message',
  'manage_reminder',
  'project_board',
] as const;

export const hostToolNames = coordinatorHostToolNames;
export type CoordinatorHostToolName = typeof coordinatorHostToolNames[number];
export type WorkerHostToolName = typeof workerHostToolNames[number];
export type HostToolName = typeof hostToolNames[number];

const coordinatorHostToolNameSet = new Set<string>(coordinatorHostToolNames);
const workerHostToolNameSet = new Set<string>(workerHostToolNames);

export function isHostToolName(name: string): name is HostToolName {
  return coordinatorHostToolNameSet.has(name);
}

const HOST_TOOL_MIRROR_PATTERN = /^\$?\s*MCP Tool\s+([A-Za-z0-9_]+)\s*$/;

export function extractHostToolMirrorName(text: string): HostToolName | null {
  const match = HOST_TOOL_MIRROR_PATTERN.exec(text.trim());
  const candidate = match?.[1];
  return candidate && isHostToolName(candidate) ? candidate : null;
}

export function isHostToolNameForRole(role: ProjectRole, name: string): name is HostToolName {
  return role === 'coordinator' ? coordinatorHostToolNameSet.has(name) : workerHostToolNameSet.has(name);
}

const coordinatorToolDescriptions: Readonly<Record<CoordinatorHostToolName, string>> = {
  send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to one of your Workers for explicit instructions, decisions, scope changes, or answers to blockers—never repeat long known checklists or send bare acknowledgements. Write lengthy materials to a file and reference its path. taskId is the recipient Worker. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
  send_group_message: 'Send text for people to your currently bound project group. This does not deliver an Agent input. Coordinator replies to users require this tool, except manage_decision(action="request") which already mirrors to the project group by default unless mirrorToFeishu=false. Returns the original output ID and its current delivery state. Keep requestId stable for identical retries.',
  manage_reminder: 'Schedule or cancel a one-shot self-wakeup reminder delivered back to your mailbox when due. Keep requestId stable for identical retries.',
  project_board: 'Read-only query over authoritative project state: active board, untriaged open GitHub issues, single business task detail, archived tasks, issues, comments, message delivery receipts, or rules/notes. Grants no write permissions.',
  manage_business_task: 'Create, update, close, or reopen business tasks—the single authoritative work unit. Maintain explicit title, goal, declared status (open/waiting/blocked/closed), waiting/blocking statusNote, prerequisite waitForTaskIds, summary, deliverables, linked GitHub issueIds, and explicit external GitHub Issue/PR watchRefs (watchRefs/addWatchRefs/removeWatchRefs). Keep requestId stable for identical retries.',
  manage_worker: 'Dispatch, update_queued, finish, or explicitly reopen Worker assignments. Every dispatched Worker must belong to an existing or atomically created business task (which may include watchRefs), may atomically supersede a prior Worker on the same task, and binds lazily across the project candidate nodePool (optionally narrowed via candidateNodes and prioritized via high/normal/low); queued unbound Workers can be adjusted or held with update_queued before binding. Finishing a Worker can atomically update (including watchRefs) or close its business task. Keep requestId stable for identical retries.',
  manage_decision: 'Request or resolve structured human decisions awaiting owner confirmation. Action "request" defaults to mirrorToFeishu=true and automatically mirrors the full decision notice (title, summary, and options) to the project Feishu group. Do not duplicate via send_group_message unless mirrorToFeishu=false is explicitly passed. Bind decisions to a businessTaskId whenever applicable and keep titles concise. Keep requestId stable for identical retries.',
  manage_project_rule: 'Upsert or archive persistent project rules (injected into hot context) and reference notes (queried on demand) by key without global version locking. Do not use rules/notes to duplicate active task ledgers. Keep requestId stable for identical retries.',
};

const workerToolDescriptions: Readonly<Record<WorkerHostToolName, string>> = {
  send_agent_message: `Send a concise structured summary (target 300-500 chars, hard limit ${agentMessageMaxChars} chars) and optional factual references to your project coordinator for completed deliverables, blockers, decisions, or scope changes—never paste full reports/logs or send bare acknowledgements. Write detailed reports to an artifact file and reference its path. taskId must be your coordinator taskId. Delivery is durable and starts promptly, without waiting for your turn to end. Returns the original input ID and its current delivery state. Keep requestId stable for identical retries.`,
  manage_reminder: 'Schedule or cancel your own one-shot self-wakeup reminder delivered back to your mailbox when due. Keep requestId stable for identical retries.',
  project_board: 'Read-only view of your assigned business task (title, goal, status, summary, linked issues, resolved decisions, project-scoped rules) as well as your visible issues, comments, and message receipts. Grants no write permissions.',
};

export function toolDescription(role: 'coordinator', tool: CoordinatorHostToolName): string;
export function toolDescription(role: 'worker', tool: WorkerHostToolName): string;
export function toolDescription(role: ProjectRole, tool: HostToolName): string;
export function toolDescription(role: ProjectRole, tool: HostToolName): string {
  if (role === 'coordinator') return coordinatorToolDescriptions[tool];
  if (tool === 'send_agent_message' || tool === 'manage_reminder' || tool === 'project_board') {
    return workerToolDescriptions[tool];
  }
  throw new Error(`Unsupported host tool "${tool}" for role "${role}"`);
}
