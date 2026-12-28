import type {
  BusinessTask,
  BusinessTaskClosureOutcome,
  BusinessTaskOpenStatus,
  BusinessTaskWaitingCategory,
  Deliverable,
  DeliverableInput,
  ProjectDecision,
  ProjectNoteKind,
  ProjectRecord,
  Task,
} from '../domain.js';
import type { ReasoningEffort } from '../execution.js';
import type { DashboardExecutionIdentity } from './reader.js';

export type WorkbenchCommandStatusCode = 400 | 403 | 404 | 409 | 503;

export class WorkbenchCommandError extends Error {
  constructor(
    readonly statusCode: WorkbenchCommandStatusCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'WorkbenchCommandError';
  }
}

export type ApprovalDecision = 'approve' | 'reject';

export interface WorkbenchApprovalInput {
  taskId: string;
  requestId: string;
  threadId: string;
  turnId: string;
  epoch: string;
  decision: ApprovalDecision;
  idempotencyKey: string;
}

export interface WorkbenchApprovalResult {
  accepted: true;
  duplicate: boolean;
  taskId: string;
  requestId: string;
  decision: ApprovalDecision;
  status: string;
  approvalActionId?: string;
}

export type WorkbenchControlAction = 'release_uncertain' | 'resume' | 'pause' | 'interrupt';

export interface WorkbenchControlInput {
  taskId: string;
  action: WorkbenchControlAction;
  reason?: string;
  idempotencyKey: string;
}

export interface WorkbenchControlResult {
  ok: true;
  taskId: string;
  action: WorkbenchControlAction;
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  releasedCount?: number;
  resumedHeldCount?: number;
}

export type WorkbenchBusinessLifecycleChange =
  | {
      kind: 'close';
      outcome: BusinessTaskClosureOutcome;
      summary: string;
      deliverables?: (Deliverable | DeliverableInput)[];
      addDeliverables?: (Deliverable | DeliverableInput)[];
      autoFinishWorkers?: boolean;
      dismissOpenDecisionsReason?: string;
    }
  | {
      kind: 'reopen';
      status?: BusinessTaskOpenStatus;
      waitingCategory?: BusinessTaskWaitingCategory;
      waitingSummary?: string;
      summary: string;
      statusNote?: string;
    };

export interface WorkbenchBusinessLifecycleInput {
  businessTaskId: string;
  expectedVersion: number;
  lifecycle: WorkbenchBusinessLifecycleChange;
  requestId: string;
  mirrorToFeishu: boolean;
}

export interface WorkbenchBusinessLifecycleResult {
  ok: true;
  businessTask: BusinessTask;
  mirrored: boolean;
  mirrorOutputId?: string | null;
}

export interface WorkbenchSendMessageInput {
  projectId: string;
  businessTaskId?: string;
  text: string;
  idempotencyKey: string;
  mirrorToFeishu: boolean;
  interruptCurrentTurn: boolean;
}

export interface WorkbenchSendMessageResult {
  accepted: true;
  duplicate: boolean;
  projectId: string;
  coordinatorTaskId: string;
  businessTaskId: string | null;
  inputId: string;
  status: string;
  interrupted: boolean;
  mirrored: boolean;
  mirrorOutputId?: string | null;
}

export interface WorkbenchSendWorkerMessageInput {
  taskId: string;
  text: string;
  idempotencyKey: string;
  mirrorToFeishu: boolean;
  interruptCurrentTurn: boolean;
}

export interface WorkbenchSendWorkerMessageResult {
  accepted: true;
  duplicate: boolean;
  projectId: string;
  taskId: string;
  businessTaskId: string | null;
  inputId: string;
  status: string;
  interrupted: boolean;
  mirrored: boolean;
}

export interface WorkbenchRespondDecisionInput {
  projectId: string;
  decisionId: string;
  outcome: 'resolved' | 'dismissed';
  selectedOptionId?: string;
  note?: string;
  idempotencyKey: string;
  mirrorToFeishu: boolean;
  interruptCurrentTurn: boolean;
}

export interface WorkbenchRespondDecisionResult {
  accepted: true;
  duplicate: boolean;
  projectId: string;
  coordinatorTaskId: string;
  decision: ProjectDecision;
  inputId: string | null;
  interrupted: boolean;
  mirrored: boolean;
  mirrorOutputId?: string | null;
}

export interface WorkbenchUpdateReasoningEffortInput {
  taskId: string;
  reasoningEffort: ReasoningEffort;
  idempotencyKey: string;
}

export interface WorkbenchUpdateReasoningEffortResult {
  ok: true;
  taskId: string;
  role: 'coordinator' | 'worker';
  execution: DashboardExecutionIdentity & { allowedEfforts: readonly ReasoningEffort[] };
  appliesOn: 'next_turn' | 'next_interaction';
}

export type WorkbenchProjectRuleScope = 'project' | 'coordinator';

export interface WorkbenchUpsertProjectRuleInput {
  projectId: string;
  key: string;
  kind: ProjectNoteKind;
  scope: WorkbenchProjectRuleScope;
  text: string;
  idempotencyKey: string;
}

export interface WorkbenchUpsertProjectRuleResult {
  ok: true;
  duplicate: boolean;
  projectId: string;
  record: ProjectRecord;
}

export interface WorkbenchArchiveProjectRuleInput {
  projectId: string;
  key: string;
  scope: WorkbenchProjectRuleScope;
  reason?: string;
  idempotencyKey: string;
}

export interface WorkbenchArchiveProjectRuleResult {
  ok: true;
  duplicate: boolean;
  projectId: string;
  record: ProjectRecord;
}

export interface WorkbenchCommands {
  respondApproval(input: WorkbenchApprovalInput): Promise<WorkbenchApprovalResult>;
  controlActor(input: WorkbenchControlInput): Promise<WorkbenchControlResult>;
  setBusinessTaskLifecycle(input: WorkbenchBusinessLifecycleInput): Promise<WorkbenchBusinessLifecycleResult>;
  sendCoordinatorMessage(input: WorkbenchSendMessageInput): Promise<WorkbenchSendMessageResult>;
  sendWorkerMessage(input: WorkbenchSendWorkerMessageInput): Promise<WorkbenchSendWorkerMessageResult>;
  respondDecision(input: WorkbenchRespondDecisionInput): Promise<WorkbenchRespondDecisionResult>;
  updateReasoningEffort(input: WorkbenchUpdateReasoningEffortInput): Promise<WorkbenchUpdateReasoningEffortResult>;
  upsertProjectRule(input: WorkbenchUpsertProjectRuleInput): Promise<WorkbenchUpsertProjectRuleResult>;
  archiveProjectRule(input: WorkbenchArchiveProjectRuleInput): Promise<WorkbenchArchiveProjectRuleResult>;
}
