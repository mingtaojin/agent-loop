import type { AgentOutput, AgentInput, ApprovalAction, Attachment, CollectionRepository, ExecutionSnapshot, IncomingMessage, PendingRequest, Source, SourceComment } from './domain.js';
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

export interface GitHubPort {
  list(repository: CollectionRepository): AsyncIterable<Source>;
  get(repository: string, number: number): Promise<Source>;
  comments(repository: string, number: number): AsyncIterable<SourceComment>;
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

export interface ExecutionHistoryPort {
  readHistory(threadId: string, options?: { taskId?: string; backend?: string }): Promise<ExecutionHistory>;
}

export interface ExecutionPort extends ExecutionHistoryPort {
  readonly backend?: ExecutionBackend;
  readonly capabilities?: ExecutionCapabilities;
  summarizeTitle?(input: { taskId: string; cwd: string; text: string; signal?: AbortSignal }): Promise<string>;
  setObservationResetHandler?(handler: () => void): void;
  setEventHandler?(handler: (event: ExecutionEvent) => void): void;
  createThread(input: { taskId?: string; cwd: string; instructions: string; role?: ProjectRole; model?: string; reasoningEffort?: ReasoningEffort }): Promise<string>;
  inspect(threadId: string, instructions?: string, model?: string, reasoningEffort?: ReasoningEffort, taskId?: string, role?: ProjectRole): Promise<ExecutionSnapshot>;
  executionUse?(threadId: string): Promise<'idle' | 'busy' | 'unknown'>;
  assertThreadCompletionAllowed?(threadId: string): void;
  activity(threadId: string, instructions?: string, model?: string, reasoningEffort?: ReasoningEffort, taskId?: string, role?: ProjectRole): Promise<Activity>;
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

export type CodexPort = ExecutionPort;

export class CodexProviderMismatchError extends Error {
  constructor(readonly threadProvider: string, readonly currentProvider: string) {
    super(`Codex Thread provider ${threadProvider} does not match current provider ${currentProvider}`);
  }
}
