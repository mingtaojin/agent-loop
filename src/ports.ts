import type { AgentOutput, AgentInput, ApprovalAction, Attachment, CollectionRepository, ExecutionSnapshot, IncomingMessage, PendingRequest, Source, SourceComment } from './domain.js';
import type { ExecutionEvent, ExecutionHistory } from './execution-events.js';
import type { ProjectRole, ProjectToolCallInput } from './tools.js';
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
  call: ProjectToolCallInput;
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
  constructor(readonly status: number, readonly resetAtMs: number, message?: string) {
    super(message ?? `GitHub rate limit exceeded (HTTP ${status}); retry after ${new Date(resetAtMs).toISOString()}`);
    this.name = 'GitHubRateLimitError';
  }
}

export interface GitHubPort {
  list(repository: CollectionRepository, options?: GitHubListOptions): AsyncIterable<Source>;
  get(repository: string, number: number): Promise<Source>;
  comments(repository: string, number: number, options?: GitHubCommentsOptions): AsyncIterable<SourceComment>;
  repositoryComments?(repository: string, options: { since: string }): AsyncIterable<GitHubRepositoryComment>;
}

export interface FeishuPort {
  ensureGroup(input: { taskId: string; title: string; sourceUrl: string; generation?: number; reconcileOnly?: boolean }): Promise<string>;
  verifyGroup(chatId: string): Promise<void>;
  dissolveGroup(chatId: string): Promise<void>;
  send(input: { chatId: string; text: string; id: string }): Promise<{ messageId: string } | void>;
  download(input: { messageId: string; attachment: Attachment; destination: string; maxBytes: number }): Promise<void>;
  history(input: { chatId: string; since: number }): Promise<IncomingMessage[]>;
  start(
    onMessage: (message: IncomingMessage) => Promise<void>,
    onError: (error: unknown) => void,
    onAction?: (action: ApprovalAction) => Promise<void>,
    onReconnect?: (event: FeishuReconnectEvent) => void,
  ): Promise<void>;
  sendApproval(input: { chatId: string; id: string; taskId: string; request: PendingRequest }): Promise<FeishuCardDelivery | void>;
  updateCard?(input: { cardId: string; sequence: number; uuid: string; content: string; closed?: boolean }): Promise<void>;
  close(): Promise<void>;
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
  promptGuidanceForRole?(role: ProjectRole): string;
  readonly titleTimeoutMs?: number;
  summarizeTitle?(input: { taskId: string; cwd: string; text: string; signal?: AbortSignal }): Promise<string>;
  setObservationResetHandler?(handler: () => void): void;
  setEventHandler?(handler: (event: ExecutionEvent) => void): void;
  createThread(input: { taskId?: string; cwd: string; instructions: string; role?: ProjectRole; model?: string; reasoningEffort?: ReasoningEffort }): Promise<string>;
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
