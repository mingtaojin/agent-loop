import type {
  AgentInput,
  AgentOutput,
  ApprovalAction,
  Attachment,
  BusinessTask,
  BusinessTaskId,
  CollectionRepository,
  DecisionDelivery,
  DecisionInterrupt,
  DecisionResolutionAction,
  DecisionSubmission,
  ExecutionSnapshot,
  IncomingMessage,
  PendingRequest,
  ResolveDecisionResult,
  Source,
  SourceComment,
  Task,
  TrustLevel,
  WorkerAccessMode,
} from './domain.js';
import type { ExecutionEvent, ExecutionHistory } from './execution-events.js';
import type { ProjectRole, ProjectToolCall } from './tools.js';
import type { ExecutionBackend, ExecutionCapabilities, ReasoningEffort } from './execution.js';

export type Activity = { kind: 'reconcile' } | RunningActivity;
export interface RunningActivity {
  kind: 'running';
  threadId: string;
  turnId: string;
  connectionEpoch: string;
  requests: PendingRequest[];
  outputs: AgentOutput[];
}
export type TurnIdentity = Pick<RunningActivity, 'threadId' | 'turnId' | 'connectionEpoch'>;

export interface ProjectRequest {
  threadId: string;
  turnId: string;
  callId: string;
  call: ProjectToolCall;
  connectionEpoch: string;
}

export interface GitHubListOptions {
  since?: string;
}

export interface GitHubCommentsOptions {
  sourceId?: string;
  since?: string;
}

export interface GitHubRepositoryComment {
  id: string;
  repository: string;
  issueNumber: number;
  url: string;
  author: string;
  body: string;
  createdAt: string;
  updatedAt: string;
}

export class GitHubRateLimitError extends Error {
  readonly status: number;
  readonly retryAtMs: number;
  constructor(status: number, retryAtMs: number, detail?: string) {
    const suffix = detail ? ` (${detail})` : ' (rate limited)';
    super(`GitHub request failed with HTTP ${status}${suffix}`);
    this.name = 'GitHubRateLimitError';
    this.status = status;
    this.retryAtMs = retryAtMs;
  }
}

export interface GitHubAssignee {
  login: string;
  name?: string | null;
  avatarUrl?: string | null;
}

export interface GitHubPort {
  list(repository: CollectionRepository, options?: GitHubListOptions): AsyncIterable<Source>;
  get(repository: string, number: number): Promise<Source>;
  comments(repository: string, number: number, options?: GitHubCommentsOptions): AsyncIterable<SourceComment>;
  repositoryComments?(repository: string, options: { since: string }): AsyncIterable<GitHubRepositoryComment>;
  listAssignees?(repository: string): Promise<GitHubAssignee[]>;
  reassignIssue?(repository: string, number: number, input: { assignees: string[] }): Promise<Source>;
}

export type FeishuSendRenderMode = 'auto' | 'plain';

export interface FeishuDecisionCallbackAction {
  decisionId: string;
  expectedVersion: number;
  action: DecisionResolutionAction;
  optionId?: string;
  note?: string;
  chatId: string;
  senderId: string;
  messageId?: string;
  cardId?: string;
}

export interface FeishuDecisionCallbackResponse {
  toastType: 'info' | 'success' | 'warning' | 'error';
  toastContent: string;
}

export interface FeishuDecisionCardDelivery {
  cardId: string;
  messageId: string;
  sequence: number;
  uuid: string;
}

export interface DecisionChannelTarget {
  targetKey: string;
}

export interface DecisionChannelDeliveryResult {
  externalCardId: string;
  externalMessageId: string;
  sequence: number;
}

export interface DecisionChannelAdapter {
  readonly channel: string;
  isEnabled(): boolean;
  resolveTarget(decision: DecisionInterrupt): Promise<DecisionChannelTarget | null>;
  deliver(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<DecisionChannelDeliveryResult>;
  closeDelivery(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<void>;
}

export interface NativeApprovalCommandInput {
  taskId: string;
  requestId: string;
  epoch: string;
  threadId: string;
  turnId: string;
  decision: 'approve' | 'reject';
  channel: 'local_web' | 'mobile_app' | (string & {});
  actorIdentity: string;
}

export interface UpdateTrustCommandInput {
  businessTaskId: BusinessTaskId;
  trustLevel: TrustLevel;
  channel: string;
  actorIdentity: string;
}

export interface SendActorMessageInput {
  taskId: string;
  text: string;
  channel: string;
  actorIdentity: string;
  idempotencyKey?: string;
  interruptCurrentTurn?: boolean;
}

export interface SendActorMessageReceipt {
  inputId: string;
  taskId: string;
  accepted: boolean;
  queuedAt: number;
  interrupted?: boolean;
  queuedBehindRunningTurn?: boolean;
  deferredByNativeRequest?: boolean;
  pendingQueueCount?: number;
}

export interface ControlActorInput {
  taskId: string;
  action: 'pause' | 'resume';
  reason?: string;
  channel: string;
  actorIdentity: string;
}

export interface ControlActorReceipt {
  ok: true;
  taskId: string;
  action: 'pause' | 'resume';
  status: Task['status'];
  executionStatus: Task['executionStatus'];
}

export interface SideThreadMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  streaming?: boolean;
  createdAt: number;
}

export interface SideThreadSnapshot {
  id: string;
  scopeKey: string;
  projectId: string | null;
  anchorLabel: string;
  status: 'idle' | 'running' | 'error';
  error: string | null;
  backend: ExecutionBackend | null;
  model: string | null;
  reasoningEffort: ReasoningEffort | null;
  readOnly: true;
  createdAt: number;
  updatedAt: number;
  messages: SideThreadMessage[];
}

export interface CreateSideThreadInput {
  scopeKey: string;
  taskId?: string;
  projectId?: string;
  anchorLabel: string;
  contextSummary: string;
  initialMessage?: string;
  channel: string;
  actorIdentity: string;
}

export interface SendSideThreadMessageInput {
  sideThreadId: string;
  text: string;
  channel: string;
  actorIdentity: string;
}

export interface RecoverActorInput {
  taskId: string;
  clearUncertainThread?: boolean;
  channel: string;
  actorIdentity: string;
}

export interface RecoverActorReceipt {
  taskId: string;
  clearedOperations: number;
}

export type TriggerDeliveryActionInput =
  | {
      kind: 'trigger_batch';
      projectId: string;
      repository?: string;
      businessTaskIds?: string[];
      channel: string;
      actorIdentity: string;
      idempotencyKey?: string;
    }
  | {
      kind: 'split_single';
      projectId: string;
      businessTaskId: string;
      channel: string;
      actorIdentity: string;
      idempotencyKey?: string;
    };

export interface TriggerDeliveryActionReceipt {
  ok: true;
  inputId: string;
  coordinatorTaskId: string;
  accepted: boolean;
  queuedAt: number;
  summary: string;
}

export type BugToAutotestStageGoal = 'spec_pr' | 'spec_and_implement' | 'local_branch';

export interface TriggerBugToAutotestInput {
  projectId: string;
  issueNumbers: number[];
  issueSummaries?: Array<{
    issueNumber: number;
    title: string;
    lane?: string;
    action?: string;
    module?: string;
    vdevGapIssue?: number | null;
  }>;
  stageGoal: BugToAutotestStageGoal;
  waveSize?: number;
  maxParallelWaves?: number;
  syncStaleLedger?: boolean;
  staleCaseIds?: string[];
  syncLabels?: boolean;
  preferredNode?: 'auto' | 'local' | string;
  note?: string;
  channel: string;
  actorIdentity: string;
  idempotencyKey?: string;
}

export interface TriggerBugToAutotestReceipt {
  ok: true;
  inputId: string;
  coordinatorTaskId: string;
  accepted: boolean;
  queuedAt: number;
  summary: string;
}

export type RemoteSkillSyncStatus = 'synced' | 'drifted' | 'missing_remote' | 'missing_local';

export interface RemoteSkillStatusItem {
  skill: string;
  status: RemoteSkillSyncStatus;
  localHash: string | null;
  remoteHash: string | null;
  localFileCount: number;
  remoteFileCount: number;
  localLatestMtimeMs: number | null;
  remoteLatestMtimeMs: number | null;
}

export interface RemoteSkillsCheckResult {
  ok: boolean;
  nodeName: string;
  sshTarget: string;
  checkedAt: number;
  latencyMs: number;
  summary: {
    total: number;
    synced: number;
    drifted: number;
    missingRemote: number;
    missingLocal: number;
  };
  skills: RemoteSkillStatusItem[];
  error?: string;
}

export interface RemoteSkillsSyncResult {
  ok: boolean;
  nodeName: string;
  sshTarget: string;
  syncedAt: number;
  latencyMs: number;
  syncedSkills: string[];
  skippedSkills: string[];
  failedSkills: Array<{ skill: string; error: string }>;
  check: RemoteSkillsCheckResult;
  note: string;
}

export interface UpdateActorReasoningEffortInput {
  taskId: string;
  reasoningEffort: ReasoningEffort;
  channel: string;
  actorIdentity: string;
}

export interface UpdateActorReasoningEffortReceipt {
  ok: true;
  taskId: string;
  role: 'coordinator' | 'worker';
  execution: {
    backend: ExecutionBackend;
    node: string;
    model: string;
    reasoningEffort: ReasoningEffort;
    allowedEfforts: ReasoningEffort[];
  };
  appliesOn: 'next_turn' | 'next_interaction';
}

export class ActorCommandError extends Error {
  constructor(readonly statusCode: 400 | 403 | 404 | 409 | 503, message: string) {
    super(message);
    this.name = 'ActorCommandError';
  }
}

export interface ReassignWorkerInput {
  taskId: string;
  targetNode: string;
  targetBackend?: ExecutionBackend;
  targetModel?: string;
  targetReasoningEffort?: ReasoningEffort;
  carryHandoffBundle?: boolean;
  reason?: string;
  channel: string;
  actorIdentity: string;
}

export interface ReassignWorkerReceipt {
  ok: true;
  previousTaskId: string;
  newTaskId: string;
  targetNode: string;
  targetBackend: ExecutionBackend;
  targetModel: string;
  targetReasoningEffort: ReasoningEffort;
  carriedHandoffBundle: boolean;
}

export interface ListGitHubAssigneesInput {
  projectId?: string;
  repository?: string;
  refresh?: boolean;
}

export interface ListGitHubAssigneesResult {
  repository: string | null;
  assignees: GitHubAssignee[];
  syncedAt: number;
  source: 'github' | 'cache' | 'local_fallback';
}

export interface ReassignDecisionIssueInput {
  decisionId: string;
  expectedVersion: number;
  assignee: string;
  note?: string;
  customPlan?: string;
  resolveDecision?: boolean;
  channel: string;
  actorIdentity: string;
  idempotencyKey?: string;
}

export interface ReassignDecisionIssueReceipt {
  ok: true;
  decisionId: string;
  assignee: string;
  repository: string | null;
  issueNumber: number | null;
  syncedToGitHub: boolean;
  resolved: boolean;
}

export interface CommandPort {
  resolveDecision(input: DecisionSubmission): Promise<ResolveDecisionResult>;
  resolveNativeApproval(input: NativeApprovalCommandInput): Promise<void>;
  updateBusinessTaskTrust(input: UpdateTrustCommandInput): Promise<BusinessTask>;
  sendActorMessage?(input: SendActorMessageInput): Promise<SendActorMessageReceipt>;
  controlActor?(input: ControlActorInput): Promise<ControlActorReceipt>;
  updateActorReasoningEffort?(input: UpdateActorReasoningEffortInput): Promise<UpdateActorReasoningEffortReceipt>;
  recoverActor?(input: RecoverActorInput): Promise<RecoverActorReceipt>;
  reassignWorker?(input: ReassignWorkerInput): Promise<ReassignWorkerReceipt>;
  listGitHubAssignees?(input: ListGitHubAssigneesInput): Promise<ListGitHubAssigneesResult>;
  reassignDecisionIssue?(input: ReassignDecisionIssueInput): Promise<ReassignDecisionIssueReceipt>;
  triggerDeliveryAction?(input: TriggerDeliveryActionInput): Promise<TriggerDeliveryActionReceipt>;
  triggerBugToAutotest?(input: TriggerBugToAutotestInput): Promise<TriggerBugToAutotestReceipt>;
  listSideThreads?(scopeKey?: string): SideThreadSnapshot[];
  createSideThread?(input: CreateSideThreadInput): Promise<SideThreadSnapshot>;
  sendSideThreadMessage?(input: SendSideThreadMessageInput): Promise<SideThreadSnapshot>;
  deleteSideThread?(sideThreadId: string): Promise<boolean>;
}

export interface FeishuPort {
  ensureGroup(input: { taskId: string; title: string; sourceUrl: string; generation?: number; reconcileOnly?: boolean }): Promise<string>;
  verifyGroup(chatId: string): Promise<void>;
  dissolveGroup(chatId: string): Promise<void>;
  send(input: { chatId: string; text: string; id: string; renderMode?: FeishuSendRenderMode }): Promise<{ messageId: string } | void>;
  download(input: { messageId: string; attachment: Attachment; destination: string; maxBytes: number }): Promise<void>;
  history(input: { chatId: string; since: number }): Promise<IncomingMessage[]>;
  start(
    onMessage: (message: IncomingMessage) => Promise<void>,
    onError: (error: unknown) => void,
    onAction?: (action: ApprovalAction) => Promise<void>,
    onReconnect?: (event: FeishuReconnectEvent) => void,
    onDecisionAction?: (action: FeishuDecisionCallbackAction) => Promise<FeishuDecisionCallbackResponse>,
  ): Promise<void>;
  sendApproval(input: { chatId: string; id: string; taskId: string; request: PendingRequest }): Promise<FeishuCardDelivery | void>;
  updateCard?(input: { cardId: string; sequence: number; uuid: string; content: string; closed?: boolean }): Promise<void>;
  sendDecisionCard?(input: { chatId: string; decision: DecisionInterrupt; localUrl: string }): Promise<FeishuDecisionCardDelivery>;
  closeDecisionCard?(input: { cardId: string; sequence: number; uuid: string; decision: DecisionInterrupt; summaryText: string; localUrl?: string }): Promise<void>;
  createStatusCard?(input: { chatId: string; id: string; cardJson: string }): Promise<FeishuStatusCardDelivery>;
  updateStatusCard?(input: { cardId: string; sequence: number; uuid: string; cardJson: string }): Promise<void>;
  putChatTopNotice?(input: { chatId: string; messageId: string }): Promise<void>;
  close(): Promise<void>;
}

export interface FeishuStatusCardDelivery {
  cardId: string;
  messageId: string;
  uuid: string;
}

export interface FeishuCardDelivery {
  kind: 'native_approval';
  requestId: string;
  cardId: string;
  messageId: string;
  sequence: number;
  uuid: string;
}

export interface FeishuReconnectEvent {
  state: 'reconnecting' | 'reconnected';
  attempt: number;
  durationMs?: number;
}

export class FeishuApiError extends Error {
  constructor(readonly code: number, message: string) { super(`Feishu API error ${code}: ${message}`); }
}
export class FeishuRateLimitError extends FeishuApiError {
  constructor(code: number, message: string, readonly retryAfterMs: number | null) { super(code, message); }
}
export class StatusCardUnrecoverableError extends FeishuApiError {}
export class TopNoticePermissionError extends FeishuApiError {}
export class TaskGroupUnavailable extends FeishuApiError {}
export class GroupCreationRejected extends FeishuApiError {}
export class TaskGroupBindingChanged extends Error {}

export interface RemoteFilesPort {
  ensureDirectory(node: string, path: string): Promise<void>;
  stageFile(node: string, localPath: string, remotePath: string): Promise<void>;
}

export interface ExecutionHistoryPort {
  readHistory(threadId: string, options?: { taskId?: string; backend?: string; node?: string }): Promise<ExecutionHistory>;
  ownsCanonicalHistory?(backend?: string): boolean;
}

export interface ExecutionPort extends ExecutionHistoryPort {
  readonly backend?: ExecutionBackend;
  readonly capabilities?: ExecutionCapabilities;
  readonly promptGuidance?: string;
  readonly titleTimeoutMs?: number;
  summarizeTitle?(input: { taskId: string; cwd: string; text: string; signal?: AbortSignal }): Promise<string>;
  setObservationResetHandler?(handler: () => void): void;
  setEventHandler?(handler: (event: ExecutionEvent) => void): void;
  createThread(input: {
    taskId?: string;
    cwd: string;
    instructions: string;
    role?: ProjectRole;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    readOnly?: boolean;
    workspaceAccess?: WorkerAccessMode;
    ephemeral?: boolean;
  }): Promise<string>;
  inspect(threadId: string, instructions?: string, model?: string, reasoningEffort?: ReasoningEffort, taskId?: string, role?: ProjectRole, cwd?: string): Promise<ExecutionSnapshot>;
  executionUse?(threadId: string): Promise<'idle' | 'busy' | 'unknown'>;
  assertThreadCompletionAllowed?(threadId: string): void;
  activity(threadId: string, instructions?: string, model?: string, reasoningEffort?: ReasoningEffort, taskId?: string, role?: ProjectRole, cwd?: string): Promise<Activity>;
  releaseThread?(threadId: string): Promise<void>;
  isActiveTurn(identity: TurnIdentity): boolean;
  startTurn(input: { threadId: string; input: AgentInput[]; deliveryId: string; additionalDeliveryIds?: string[]; additionalContext?: string }): Promise<string>;
  steer(input: { threadId: string; turnId: string; input: AgentInput[]; deliveryId: string; additionalContext?: string }): Promise<void>;
  reply(input: { request: PendingRequest; text: string }): Promise<void>;
  respondApproval(input: { request: PendingRequest; decision: 'approve' | 'reject' }): Promise<'confirmed' | 'uncertain'>;
  setProjectHandler?(handler: (request: ProjectRequest) => Promise<unknown>): void;
  recover(): Promise<void>;
  interrupt(input: { threadId: string; turnId: string }): Promise<void>;
  close(): Promise<void>;
}
