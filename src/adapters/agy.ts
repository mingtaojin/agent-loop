import { type ChildProcessByStdio } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { resolveUserHome, spawnHidden, terminateProcessTree } from '../process-utils.js';
import { buildIsolatedAgentEnv, detectProviderRuntimeError, sanitizeSecretText } from '../security.js';
import {
  CleanCreationError,
  errorMessage,
  RejectedInputError,
  RetryableCreationError,
  SteerDeferredError,
  TurnChangedError,
  UncertainOperationError,
  type AgentInput,
  type AgentOutput,
  type ExecutionSnapshot,
  type PendingRequest,
  type WorkerAccessMode,
} from '../domain.js';
import {
  InvalidExecutionProfileError,
  resolveAgyModelProfile,
  type AgyReasoningEffort,
  type ExecutionCapabilities,
  type ReasoningEffort,
  type ResolvedAgyModelProfile,
} from '../execution.js';
import {
  buildStoredExecutionPlan,
  createPlanUpdateEvent,
  normalizeRawPlanSteps,
  parseStoredExecutionPlan,
  PLAN_EVENT_ITEM_ID,
  planEventLabel,
  serializeExecutionPlan,
  type ExecutionEvent,
  type ExecutionHistory,
  type StoredExecutionPlan,
} from '../execution-events.js';
import type { Activity, ExecutionPort, ProjectRequest, TurnIdentity } from '../ports.js';
import { coordinatorToolCallSchema, workerToolCallSchema, type ProjectRole } from '../tools.js';
import { taskTitleInput, taskTitleInstructions, taskTitleOutputSchema } from '../task-title.js';
import { AgyMcpBridge, type AgyMcpBridgeOptions, type AgyMcpToolCallInput } from './agy-mcp.js';
import { remoteExecCommand, remoteRemoveAgyConversationCommand, runSsh, sshArguments } from './ssh.js';

export type AgyPermissionMode = 'bypass' | 'default' | 'accept-edits' | 'auto';

export type AgyTransportSpec = { kind: 'local' } | { kind: 'ssh'; target: string; host?: string; args?: string[] };

export interface AgyReconfigureOptions {
  transport?: AgyTransportSpec;
  mcp?: { publicHost?: string };
  executable?: string;
  permissionMode?: AgyPermissionMode;
  sandbox?: boolean;
  includeDefaultCustomizations?: boolean;
  appDataDir?: string;
  anchorCwd?: string;
  requestTimeoutMs?: number;
  titleTimeoutMs?: number;
}

export interface AgyReconfigureResult {
  changed: boolean;
  transportReset: boolean;
  deferredReset: boolean;
  activeWorkCount: number;
}

export interface AgyOptions {
  transport?: AgyTransportSpec;
  mcp?: AgyMcpBridgeOptions;
  executable?: string;
  permissionMode?: AgyPermissionMode;
  sandbox?: boolean;
  includeDefaultCustomizations?: boolean;
  appDataDir?: string;
  anchorCwd: string;
  requestTimeoutMs: number;
  titleTimeoutMs?: number;
  titleModel?: string;
  env?: NodeJS.ProcessEnv;
  promptAckDelayMs?: number;
  transientRetryDelaysMs?: readonly number[];
}

export interface AgyTransportHandlers {
  message: (line: string) => void;
  error: (error: Error) => void;
  close?: (code: number | null, signal: NodeJS.Signals | null) => void;
}

export interface AgyTransport {
  send(line: string): Promise<void>;
  close(): Promise<void>;
}

export type AgyTransportFactory = (handlers: AgyTransportHandlers) => Promise<AgyTransport>;

export interface AgyTitleRunInput {
  taskId: string;
  cwd: string;
  text: string;
  model: string;
  effort: AgyReasoningEffort | null;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type AgyTitleRunner = (input: AgyTitleRunInput) => Promise<string>;

export interface AgyAppServerDeps {
  transportFactory?: AgyTransportFactory;
  titleRunner?: AgyTitleRunner;
  mcpBridge?: AgyMcpBridge;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

const defaultTitleModel = 'gemini-4-carbon-low';
const defaultTitleTimeoutMs = 60_000;
const defaultPromptAckDelayMs = 50;
const defaultTransientRetryDelaysMs: readonly number[] = [2_000, 5_000, 10_000];
const maxCapturedStderrLines = 50;

const rpcIdSchema = z.union([z.string(), z.number().int()]);
type RpcId = z.infer<typeof rpcIdSchema>;

const rpcMessageSchema = z.object({
  jsonrpc: z.literal('2.0').optional(),
  id: rpcIdSchema.optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({
    code: z.number(),
    message: z.string(),
    data: z.unknown().optional(),
  }).optional(),
});

const initializeResultSchema = z.object({
  agentInfo: z.object({
    name: z.string().optional(),
    version: z.string().optional(),
  }).passthrough().optional(),
}).passthrough();

const configOptionChoiceSchema = z.object({
  value: z.string(),
  name: z.string().optional(),
  description: z.string().optional(),
}).passthrough();

const configOptionSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  category: z.string().optional(),
  type: z.string().optional(),
  currentValue: z.string().optional(),
  options: z.array(configOptionChoiceSchema).optional(),
}).passthrough();

type ConfigOption = z.infer<typeof configOptionSchema>;

const sessionOpenResultSchema = z.object({
  sessionId: z.string().min(1).optional(),
  configOptions: z.array(configOptionSchema).optional(),
}).passthrough();

const setConfigOptionResultSchema = z.object({
  configOptions: z.array(configOptionSchema).optional(),
}).passthrough();

const promptResultSchema = z.object({
  stopReason: z.string().optional(),
}).passthrough();

const sessionUpdateParamsSchema = z.object({
  sessionId: z.string(),
  update: z.object({
    sessionUpdate: z.string(),
  }).passthrough(),
});

const permissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().optional(),
  kind: z.string().optional(),
}).passthrough();

const permissionRequestParamsSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object({
    toolCallId: z.string().optional(),
    name: z.string().optional(),
    kind: z.string().optional(),
    status: z.string().optional(),
    title: z.string().optional(),
    args: z.record(z.string(), z.unknown()).optional(),
    rawInput: z.unknown().optional(),
  }).passthrough(),
  options: z.array(permissionOptionSchema).min(1),
}).passthrough();

const elicitationChoiceSchema = z.object({
  const: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
}).passthrough();

const elicitationPropertySchema = z.object({
  type: z.string().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  enum: z.array(z.string()).optional(),
  oneOf: z.array(elicitationChoiceSchema).optional(),
  anyOf: z.array(elicitationChoiceSchema).optional(),
  items: z.object({
    type: z.string().optional(),
    enum: z.array(z.string()).optional(),
    oneOf: z.array(elicitationChoiceSchema).optional(),
    anyOf: z.array(elicitationChoiceSchema).optional(),
  }).passthrough().optional(),
}).passthrough();

const elicitationRequestParamsSchema = z.object({
  sessionId: z.string(),
  toolCallId: z.string().optional(),
  mode: z.string().optional(),
  message: z.string().optional(),
  requestedSchema: z.object({
    type: z.literal('object').optional(),
    properties: z.record(z.string(), elicitationPropertySchema).default({}),
    required: z.array(z.string()).optional(),
  }).passthrough().optional(),
}).passthrough();

const codexAnswersSchema = z.object({
  answers: z.record(z.string(), z.object({ answers: z.array(z.string()).min(1) }).strict()),
}).strict();

const inputIdsSchema = z.array(z.string());

const headlessTitleResponseSchema = z.object({
  conversation_id: z.string().optional(),
  status: z.string().optional(),
  response: z.string().optional(),
  structured_output: z.unknown().optional(),
}).passthrough();

class RpcTimeoutError extends UncertainOperationError {}

class RpcError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

class AgyModelCatalogUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgyModelCatalogUnavailableError';
  }
}

function isSessionNotFoundError(error: unknown): boolean {
  return error instanceof RpcError && error.code === -32002;
}

export function supportsConcurrentPromptVersion(version: string | undefined): boolean {
  if (!version) return true;
  const match = version.trim().match(/^v?(\d+)\.(\d+)/);
  if (!match) return true;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return true;
  return major > 1 || (major === 1 && minor >= 5);
}

function isSteerBlockedByPendingRequestError(error: unknown): boolean {
  return error instanceof RpcError
    && /waiting for a permission or question answer|pending permission|pending question|answer it or send session\/cancel/i.test(error.message);
}

function isSteerUnsupportedByServerError(error: unknown): boolean {
  return error instanceof RpcError
    && /already has an active prompt|prompt already in progress|session is busy|concurrent prompt.*not supported/i.test(error.message);
}

const permanentAuthErrorPattern = new RegExp(
  [
    '(?:http(?:/\\d(?:\\.\\d)?)?(?:\\s+status)?|status(?:\\s+code)?|http\\s+code|status_code)\\s*[:=]?\\s*(?<![-\\d])(?:401|403)\\b',
    '"code"\\s*:\\s*(?:401|403)\\b',
    '\\b(?:unauthorized|forbidden|permission_denied|unauthenticated|invalid\\s+credentials|invalid\\s+api\\s+key)\\b',
  ].join('|'),
  'i',
);

const transientCaseSensitiveStatusPattern = /"status"\s*:\s*"(?:RESOURCE_EXHAUSTED|UNAVAILABLE|DEADLINE_EXCEEDED|INTERNAL)"|\b(?:RESOURCE_EXHAUSTED|UNAVAILABLE|RATE_LIMIT_EXCEEDED)\b|\bcode\s*=\s*(?:ResourceExhausted|Unavailable|DeadlineExceeded|Internal)\b/;

const transientAgyErrorPattern = new RegExp(
  [
    'loadCodeAssist',
    'fetchAvailableModels',
    '\\bEOF\\b',
    '\\b(?:ECONNRESET|ETIMEDOUT|ECONNREFUSED|EPIPE|EAI_AGAIN|ENOTFOUND)\\b',
    'socket hang up',
    'fetch failed',
    'connection reset',
    'connection refused',
    'network error',
    'temporarily unavailable',
    'service unavailable',
    'bad gateway',
    'gateway timeout',
    'overloaded',
    'rate[\\s_-]?limit(?:ed|_exceeded)?',
    'too many requests',
    'resource[\\s_-]?(?:has\\s+been\\s+)?exhausted',
    '"code"\\s*:\\s*(?:429|50[0234])\\b',
    '(?:http(?:/\\d(?:\\.\\d)?)?(?:\\s+status)?|status(?:\\s+code)?|http\\s+code|status_code)\\s*[:=]?\\s*(?<![-\\d])(?:429|50[0234]|5xx)\\b',
    '(?<!exit\\s)\\bcode\\s*[:=]\\s*(?<![-\\d])(?:429|50[0234])\\b',
    '\\b(?:error\\s+(?:429|50[0234])|429\\s+too\\s+many|500\\s+internal|502\\s+bad\\s+gateway|503\\s+service|504\\s+gateway|5xx)\\b',
  ].join('|'),
  'i',
);

export function isTransientAgyError(error: unknown): boolean {
  if (
    error instanceof UncertainOperationError
    || error instanceof InvalidExecutionProfileError
    || error instanceof RejectedInputError
    || isSessionNotFoundError(error)
  ) {
    return false;
  }
  if (error instanceof AgyModelCatalogUnavailableError) return true;
  if (error instanceof RpcError && (error.code === 429 || (error.code >= 500 && error.code <= 599))) {
    return true;
  }
  const message = errorMessage(error);
  if (permanentAuthErrorPattern.test(message)) return false;
  return transientCaseSensitiveStatusPattern.test(message) || transientAgyErrorPattern.test(message);
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface ElicitationOption {
  readonly value: string;
  readonly label: string;
}

interface ElicitationQuestion {
  readonly key: string;
  readonly title: string;
  readonly multiSelect: boolean;
  readonly options: readonly ElicitationOption[];
  readonly otherKey: string | null;
}

type LiveRequestResponse =
  | { kind: 'approval'; toolCallId: string | null; allowOptionId: string; rejectOptionId: string }
  | { kind: 'question'; toolCallId: string | null; questions: readonly ElicitationQuestion[] }
  | { kind: 'unsupported' };

interface LiveRequest {
  rpcId: RpcId;
  request: PendingRequest;
  responseSent: boolean;
  waiters: Set<(confirmed: boolean) => void>;
  response: LiveRequestResponse;
}

type PendingCall = {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
};

type SessionLoadState =
  | { kind: 'unloaded' }
  | { kind: 'ready' }
  | { kind: 'pending'; request: Promise<void> }
  | { kind: 'failed'; error: Error };

interface PromptInvocation {
  readonly seq: number;
  readonly isSteer: boolean;
  readonly deliveryIds: string[];
  readonly additionalContextHash: string | null;
  settled: boolean;
  sawServerActivity: boolean;
  ackNotifiers: Set<(error?: Error) => void>;
}

interface ActiveTurnState {
  turnId: string;
  connectionEpoch: string;
  deliveryIds: string[];
  segmentIndex: number;
  currentText: string;
  hadToolActivity: boolean;
  turnSettled: boolean;
  hadCancelledStopReason: boolean;
  hadNormalStopReason: boolean;
  sawServerActivity: boolean;
  turnStartEmitted: boolean;
  additionalContextHash: string | null;
  nextPromptSeq: number;
  activePrompts: Map<number, PromptInvocation>;
  planToolCallIds: Set<string>;
  lastPlan: StoredExecutionPlan | null;
}

interface SessionEntry {
  sessionId: string;
  cwd: string;
  taskId: string | undefined;
  role: ProjectRole | undefined;
  instructions: string | undefined;
  model: string | undefined;
  reasoningEffort: ReasoningEffort | undefined;
  mcpToken: string | null;
  readOnly?: boolean;
  workspaceAccess?: WorkerAccessMode;
  load: SessionLoadState;
  untouched: boolean;
  activeTurn: ActiveTurnState | null;
  lastSnapshot: ExecutionSnapshot | null;
  deliveredAdditionalContextHash: string | null;
  seenInputIds: Set<string>;
  outputs: Map<string, AgentOutput>;
}

interface ReplayedUpdate {
  sessionUpdate: string;
  [key: string]: unknown;
}

type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

const imageMimeByExtension: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const safeConversationIdPattern = /^[A-Za-z0-9_-]+$/;
const embeddedEffortSuffixPattern = /^.+-(low|medium|high|xhigh)$/;

export function isUnrestrictedAgyMode(options: Pick<AgyOptions, 'permissionMode' | 'sandbox'>): boolean {
  return (options.permissionMode ?? 'default') === 'bypass' && options.sandbox !== true;
}

export function resolveAgySubprocessEnv(
  options: Pick<AgyOptions, 'transport' | 'permissionMode' | 'sandbox' | 'env'>,
): NodeJS.ProcessEnv {
  const baseEnv = options.env ?? process.env;
  if (options.transport?.kind === 'ssh' || isUnrestrictedAgyMode(options)) {
    return { ...baseEnv };
  }
  return buildIsolatedAgentEnv(baseEnv);
}

export function buildAgyAcpArgs(options: Pick<AgyOptions, 'permissionMode' | 'sandbox' | 'includeDefaultCustomizations' | 'appDataDir'>): string[] {
  const args = ['acp', '--process-per-session'];
  const permissionMode = options.permissionMode ?? 'default';
  if (permissionMode === 'bypass') args.push('--dangerously-skip-permissions');
  if (options.sandbox === true) args.push('--sandbox');
  if (options.includeDefaultCustomizations === false) args.push('--include-default-customizations=false');
  if (options.appDataDir) args.push('--app-data-dir', options.appDataDir);
  return args;
}

export interface AgyProcessLaunch {
  command: string;
  args: string[];
  localCwd: string | null;
}

export function buildAgyProcessLaunch(options: Pick<AgyOptions, 'transport' | 'executable' | 'anchorCwd'>, agyArgs: readonly string[]): AgyProcessLaunch {
  const executable = options.executable ?? 'agy';
  if (options.transport?.kind === 'ssh') {
    return {
      command: 'ssh',
      args: sshArguments(options.transport, remoteExecCommand(options.anchorCwd, [executable, ...agyArgs])),
      localCwd: null,
    };
  }
  return { command: executable, args: [...agyArgs], localCwd: options.anchorCwd };
}

export function extractDeliveryIdsFromText(text: string): string[] {
  const ids: string[] = [];
  for (const match of text.matchAll(/\[agent-loop-delivery:([^\]\r\n]+)\]/g)) {
    const raw = match[1];
    if (!raw) continue;
    try { ids.push(decodeURIComponent(raw)); }
    catch { ids.push(raw); }
  }
  for (const match of text.matchAll(/\[agent-loop-batch:([^\r\n]+?)\](?=\r?\n|$)/g)) {
    const raw = match[1];
    if (!raw) continue;
    let decoded = raw;
    try { decoded = decodeURIComponent(raw); } catch {}
    try {
      const parsed = inputIdsSchema.safeParse(JSON.parse(decoded));
      if (parsed.success) ids.push(...parsed.data);
    } catch {}
  }
  return ids;
}

function extractUpdateText(update: Record<string, unknown>): string {
  const content = update.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') {
          const record = part as { text?: unknown; content?: { text?: unknown } };
          if (typeof record.text === 'string') return record.text;
          if (typeof record.content?.text === 'string') return record.content.text;
        }
        return '';
      })
      .join('');
  }
  return typeof update.text === 'string' ? update.text : '';
}

function mapToolEventLabel(update: Record<string, unknown>): string {
  const kind = typeof update.kind === 'string' ? update.kind : '';
  const name = typeof update.name === 'string' ? update.name : '';
  const status = typeof update.status === 'string' ? update.status : 'unknown';
  if (kind === 'execute') return `命令 · ${status}`;
  if (kind === 'edit' || kind === 'write') return `文件变更 · ${status}`;
  return `${name || kind || 'tool'} · ${status}`;
}

function mapToolEventText(update: Record<string, unknown>): string {
  const kind = typeof update.kind === 'string' ? update.kind : '';
  const title = typeof update.title === 'string' ? update.title : '';
  const args = update.args && typeof update.args === 'object' && !Array.isArray(update.args)
    ? update.args as Record<string, unknown>
    : undefined;
  if (kind === 'execute') {
    const command = typeof args?.CommandLine === 'string' ? args.CommandLine : title;
    return command ? (command.startsWith('$ ') ? command : `$ ${command}`) : '';
  }
  if (kind === 'edit' || kind === 'write') {
    const locations = Array.isArray(update.locations) ? update.locations : [];
    const paths = locations
      .map(entry => (entry && typeof entry === 'object' && typeof (entry as { path?: unknown }).path === 'string')
        ? (entry as { path: string }).path
        : '')
      .filter(Boolean);
    if (paths.length) return paths.join('\n');
    if (typeof args?.Path === 'string') return args.Path;
    if (typeof args?.path === 'string') return args.path;
  }
  return title;
}

function isTerminalToolStatus(status: unknown): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlanToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim().toLowerCase();
  if (!trimmed) return false;
  return /(?:^|[:/.]|__)(?:update_steps|todo_write|todowrite|write_todos)$/.test(trimmed);
}

function parseRawInputObject(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) return value;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPlanToolCallUpdate(
  update: Record<string, unknown>,
  rawInputObj: Record<string, unknown> | null,
  knownPlanToolCallIds?: ReadonlySet<string>,
): boolean {
  if (isPlanToolName(update.name) || isPlanToolName(update.toolName) || isPlanToolName(update.title)) {
    return true;
  }
  if (update.kind === 'plan') return true;
  if (typeof update.toolCallId === 'string' && knownPlanToolCallIds?.has(update.toolCallId)) {
    return true;
  }
  if (rawInputObj && (isPlanToolName(rawInputObj.name) || isPlanToolName(rawInputObj.tool))) {
    return true;
  }
  return false;
}

function extractPlanCandidateFromUpdate(
  update: Record<string, unknown>,
  knownPlanToolCallIds?: ReadonlySet<string>,
): { steps: unknown; explanation?: unknown } | null {
  if (update.sessionUpdate === 'plan') {
    const steps = update.entries ?? update.steps ?? update.plan;
    if (steps === undefined) return null;
    return { steps, explanation: update.explanation };
  }
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const rawInputObj = parseRawInputObject(update.rawInput);
    if (!isPlanToolCallUpdate(update, rawInputObj, knownPlanToolCallIds)) return null;
    const argsObj = parseRawInputObject(update.args);
    const rawInputArgsObj = rawInputObj
      ? (parseRawInputObject(rawInputObj.args) ?? parseRawInputObject(rawInputObj.arguments))
      : null;
    const sources = [argsObj, rawInputObj, rawInputArgsObj].filter((obj): obj is Record<string, unknown> => obj !== null);
    let steps: unknown = undefined;
    let explanation: unknown = undefined;
    for (const source of sources) {
      if (steps === undefined) {
        const candidateSteps = source.steps ?? source.todos ?? source.plan ?? source.entries;
        if (normalizeRawPlanSteps(candidateSteps) !== null) {
          steps = candidateSteps;
        }
      }
      if (explanation === undefined && typeof source.explanation === 'string' && source.explanation.trim().length > 0) {
        explanation = source.explanation;
      }
    }
    if (steps === undefined) return null;
    return { steps, explanation };
  }
  return null;
}

function extractUpdateTimestamp(update: Record<string, unknown>, fallback: number): number {
  if (typeof update.timestamp === 'number' && Number.isFinite(update.timestamp)) {
    return Math.trunc(update.timestamp);
  }
  if (typeof update.createdAt === 'number' && Number.isFinite(update.createdAt)) {
    return Math.trunc(update.createdAt);
  }
  return fallback;
}

function extractReplayedLatestPlan(
  updates: readonly ReplayedUpdate[],
  latestTurnNumber: number,
  reconciledTurnId: string | null,
): { turnId: string | null; plan: StoredExecutionPlan } | null {
  let turnNumber = 0;
  let inUserChunk = false;
  let turnPlanToolCallIds = new Set<string>();
  let latestPlan: StoredExecutionPlan | null = null;
  let latestPlanTurnNumber = 0;
  const fallbackTime = Date.now();

  for (const update of updates) {
    if (update.sessionUpdate === 'user_message_chunk') {
      if (!inUserChunk) {
        inUserChunk = true;
        turnNumber += 1;
        turnPlanToolCallIds = new Set<string>();
      }
      continue;
    }
    inUserChunk = false;

    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const rawInputObj = parseRawInputObject(update.rawInput);
      if (
        typeof update.toolCallId === 'string'
        && update.toolCallId
        && isPlanToolCallUpdate(update, rawInputObj, turnPlanToolCallIds)
      ) {
        turnPlanToolCallIds.add(update.toolCallId);
      }
    }

    const candidate = extractPlanCandidateFromUpdate(update, turnPlanToolCallIds);
    if (!candidate) continue;
    const steps = normalizeRawPlanSteps(candidate.steps);
    if (!steps) continue;
    const explanation = typeof candidate.explanation === 'string' ? candidate.explanation : null;
    const updatedAt = extractUpdateTimestamp(update, fallbackTime);
    const previous = latestPlanTurnNumber === turnNumber ? latestPlan : null;
    latestPlan = buildStoredExecutionPlan({ steps, explanation, updatedAt }, previous);
    latestPlanTurnNumber = turnNumber;
  }

  if (!latestPlan) return null;
  const turnId = latestTurnNumber > 0 && latestPlanTurnNumber === latestTurnNumber && reconciledTurnId
    ? reconciledTurnId
    : `reconciled:${latestPlanTurnNumber}`;
  return { turnId, plan: latestPlan };
}

function resolveRequestedProfile(model: string, reasoningEffort: ReasoningEffort | undefined): ResolvedAgyModelProfile {
  if (reasoningEffort !== undefined) {
    return resolveAgyModelProfile(model, reasoningEffort);
  }
  const suffix = embeddedEffortSuffixPattern.exec(model.trim());
  const inferred: ReasoningEffort = suffix ? (suffix[1] as AgyReasoningEffort) : 'default';
  return resolveAgyModelProfile(model, inferred);
}

function resolveTitleProfile(titleModel: string): ResolvedAgyModelProfile {
  return resolveRequestedProfile(titleModel, undefined);
}

function parseElicitationQuestions(
  requestedSchema: z.infer<typeof elicitationRequestParamsSchema>['requestedSchema'],
): ElicitationQuestion[] {
  const properties = requestedSchema?.properties ?? {};
  const keys = Object.keys(properties);
  const keySet = new Set(keys);
  const questions: ElicitationQuestion[] = [];

  for (const key of keys) {
    if (key.endsWith('_other') && keySet.has(key.slice(0, -'_other'.length))) continue;
    const prop = properties[key];
    if (!prop) continue;
    const multiSelect = prop.type === 'array';
    const rawChoices = multiSelect
      ? (prop.items?.anyOf ?? prop.items?.oneOf)
      : (prop.oneOf ?? prop.anyOf);
    const rawEnum = multiSelect ? prop.items?.enum : prop.enum;
    const options: ElicitationOption[] = rawChoices
      ? rawChoices.map(choice => ({ value: choice.const, label: choice.title ?? choice.const }))
      : (rawEnum ?? []).map(value => ({ value, label: value }));
    const otherCandidate = `${key}_other`;
    questions.push({
      key,
      title: prop.title ?? prop.description ?? key,
      multiSelect,
      options,
      otherKey: keySet.has(otherCandidate) ? otherCandidate : null,
    });
  }
  return questions;
}

function formatElicitationPrompt(message: string | undefined, questions: readonly ElicitationQuestion[]): string {
  const parts: string[] = [];
  if (message?.trim()) parts.push(message.trim());
  for (const question of questions) {
    const lines = [`${question.key}: ${question.title}${question.multiSelect ? ' (multi-select)' : ''}`];
    for (const option of question.options) {
      lines.push(option.value === option.label ? `- ${option.label}` : `- [${option.value}] ${option.label}`);
    }
    if (question.otherKey) lines.push('(or provide a custom free-form answer)');
    parts.push(lines.join('\n'));
  }
  return parts.join('\n\n') || 'Agent requested structured input.';
}

function matchElicitationOption(raw: string, options: readonly ElicitationOption[]): ElicitationOption | null {
  const trimmed = raw.trim();
  const exactConst = options.find(option => option.value === trimmed);
  if (exactConst) return exactConst;
  const lower = trimmed.toLowerCase();
  return options.find(option => option.label.toLowerCase() === lower) ?? null;
}

function assignQuestionAnswer(
  question: ElicitationQuestion,
  rawAnswer: string | string[],
  content: Record<string, string | string[]>,
  explicitOther?: string,
): void {
  if (question.multiSelect) {
    const values = (Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer])
      .map(value => value.trim())
      .filter(Boolean);
    if (!values.length && !explicitOther?.trim()) {
      throw new RejectedInputError(`Answer for ${question.key} must not be empty`);
    }
    const selected: string[] = [];
    const freeform: string[] = [];
    for (const value of values) {
      if (question.options.length > 0) {
        const matched = matchElicitationOption(value, question.options);
        if (matched) {
          if (!selected.includes(matched.value)) selected.push(matched.value);
        } else {
          freeform.push(value);
        }
      } else {
        selected.push(value);
      }
    }
    if (freeform.length > 0) {
      if (!question.otherKey) {
        throw new RejectedInputError(`Invalid option for ${question.key}: ${freeform.join(', ')}`);
      }
      const mergedOther = [explicitOther?.trim(), ...freeform].filter(Boolean).join(', ');
      if (selected.length > 0) content[question.key] = selected;
      content[question.otherKey] = mergedOther;
      return;
    }
    if (selected.length > 0) content[question.key] = selected;
    if (question.otherKey) content[question.otherKey] = explicitOther?.trim() ?? '';
    return;
  }

  const values = Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer];
  if (values.length > 1) {
    throw new RejectedInputError(`Question ${question.key} accepts only a single answer`);
  }
  const single = (values[0] ?? '').trim();
  if (!single) {
    if (question.otherKey && explicitOther?.trim()) {
      content[question.otherKey] = explicitOther.trim();
      return;
    }
    throw new RejectedInputError(`Answer for ${question.key} must not be blank`);
  }
  if (question.options.length > 0) {
    const matched = matchElicitationOption(single, question.options);
    if (matched) {
      content[question.key] = matched.value;
      if (question.otherKey) content[question.otherKey] = explicitOther?.trim() ?? '';
      return;
    }
    if (question.otherKey) {
      content[question.otherKey] = explicitOther?.trim() ? `${explicitOther.trim()}, ${single}` : single;
      return;
    }
    throw new RejectedInputError(`Invalid option "${single}" for ${question.key}`);
  }
  content[question.key] = single;
  if (question.otherKey) content[question.otherKey] = explicitOther?.trim() ?? '';
}

export function buildElicitationResponseContent(
  questions: readonly ElicitationQuestion[],
  text: string,
): Record<string, string | string[]> {
  if (questions.length === 0) {
    throw new RejectedInputError('Elicitation request has no answerable questions');
  }
  const trimmed = text.trim();
  if (!trimmed) throw new RejectedInputError('Question reply must not be blank');

  const content: Record<string, string | string[]> = {};
  if (questions.length === 1 && !trimmed.startsWith('{')) {
    const only = questions[0]!;
    if (only.multiSelect) {
      let parts: string[];
      if (trimmed.startsWith('[')) {
        let parsed: unknown;
        try { parsed = JSON.parse(trimmed); }
        catch (error) { throw new RejectedInputError(`Invalid JSON array reply: ${errorMessage(error)}`); }
        const arrayResult = z.array(z.string()).min(1).safeParse(parsed);
        if (!arrayResult.success) throw new RejectedInputError('Multi-select JSON array must contain non-empty strings');
        parts = arrayResult.data;
      } else {
        parts = trimmed.split(/[\n,，]+/).map(item => item.trim()).filter(Boolean);
      }
      assignQuestionAnswer(only, parts, content);
    } else {
      assignQuestionAnswer(only, trimmed, content);
    }
    return content;
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(trimmed);
  } catch (error) {
    throw new RejectedInputError(`Structured JSON reply is required: ${errorMessage(error)}`);
  }
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    throw new RejectedInputError('Reply must be a JSON object mapping question IDs to answers');
  }

  const codexFormatted = codexAnswersSchema.safeParse(parsedJson);
  if (codexFormatted.success) {
    const map = codexFormatted.data.answers;
    const validKeys = new Set(questions.map(question => question.key));
    for (const key of Object.keys(map)) {
      if (!validKeys.has(key)) throw new RejectedInputError(`Unknown question ID "${key}"`);
    }
    for (const question of questions) {
      const entry = map[question.key];
      if (!entry) throw new RejectedInputError('Answer every question using its exact question ID');
      assignQuestionAnswer(question, entry.answers, content);
    }
    return content;
  }

  const record = parsedJson as Record<string, unknown>;
  const allowedKeys = new Set<string>();
  for (const question of questions) {
    allowedKeys.add(question.key);
    if (question.otherKey) allowedKeys.add(question.otherKey);
  }
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) throw new RejectedInputError(`Unknown question key "${key}"`);
  }

  for (const question of questions) {
    const rawValue = record[question.key];
    const rawOther = question.otherKey ? record[question.otherKey] : undefined;
    if (rawOther !== undefined && typeof rawOther !== 'string') {
      throw new RejectedInputError(`Write-in answer for ${question.otherKey} must be a string`);
    }
    if (rawValue === undefined) {
      if (question.otherKey && typeof rawOther === 'string' && rawOther.trim()) {
        content[question.otherKey] = rawOther.trim();
        continue;
      }
      throw new RejectedInputError('Answer every question using its exact question ID');
    }
    if (typeof rawValue === 'string') {
      assignQuestionAnswer(question, rawValue, content, rawOther);
      continue;
    }
    const arrayParsed = z.array(z.string()).safeParse(rawValue);
    if (arrayParsed.success) {
      assignQuestionAnswer(question, arrayParsed.data, content, rawOther);
      continue;
    }
    throw new RejectedInputError(`Answer for ${question.key} must be a string or string array`);
  }
  return content;
}

export function reconcileReplayedUpdates(
  sessionId: string,
  updates: readonly ReplayedUpdate[],
): { snapshot: ExecutionSnapshot; outputs: AgentOutput[]; latestPlan: { turnId: string | null; plan: StoredExecutionPlan } | null } {
  const seenInputIds = new Set<string>();
  const userMessageIndices: number[] = [];
  let userTurnCount = 0;
  let lastUserBuffer = '';
  let inUserChunk = false;

  for (let index = 0; index < updates.length; index++) {
    const update = updates[index]!;
    if (update.sessionUpdate === 'user_message_chunk') {
      const text = extractUpdateText(update);
      if (!inUserChunk) {
        inUserChunk = true;
        userTurnCount += 1;
        lastUserBuffer = text;
        userMessageIndices.push(index);
      } else {
        lastUserBuffer += text;
        userMessageIndices[userMessageIndices.length - 1] = index;
      }
    } else if (inUserChunk) {
      for (const id of extractDeliveryIdsFromText(lastUserBuffer)) seenInputIds.add(id);
      inUserChunk = false;
    }
  }
  if (inUserChunk) {
    for (const id of extractDeliveryIdsFromText(lastUserBuffer)) seenInputIds.add(id);
  }

  if (userMessageIndices.length === 0) {
    return {
      snapshot: {
        threadId: sessionId,
        turnId: null,
        status: 'idle',
        statusSource: 'replayed_heuristic',
        requests: [],
        seenInputIds: [...seenInputIds],
        outputs: [],
        error: null,
      },
      outputs: [],
      latestPlan: extractReplayedLatestPlan(updates, 0, null),
    };
  }

  const lastUserIndex = userMessageIndices[userMessageIndices.length - 1]!;
  const tail = updates.slice(lastUserIndex + 1);
  const digest = createHash('sha256')
    .update(JSON.stringify({ sessionId, userTurnCount, lastUserBuffer, tailCount: tail.length }))
    .digest('hex')
    .slice(0, 16);
  const reconciledTurnId = `reconciled:${userTurnCount}:${digest}`;
  const latestPlan = extractReplayedLatestPlan(updates, userTurnCount, reconciledTurnId);

  let lastFailedOrCancelledToolIndex = -1;
  let lastToolIndex = -1;
  let lastAgentIndex = -1;
  let syntheticToolSeq = 0;
  const toolStatuses = new Map<string, string>();

  for (let index = 0; index < tail.length; index++) {
    const update = tail[index]!;
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      lastToolIndex = index;
      const toolKey = typeof update.toolCallId === 'string' && update.toolCallId
        ? update.toolCallId
        : (update.sessionUpdate === 'tool_call' ? `anon:${++syntheticToolSeq}` : `anon:${syntheticToolSeq}`);
      const status = typeof update.status === 'string' ? update.status : 'in_progress';
      toolStatuses.set(toolKey, status);
      if (status === 'failed' || status === 'cancelled') lastFailedOrCancelledToolIndex = index;
    } else if (update.sessionUpdate === 'agent_message_chunk' && extractUpdateText(update).length > 0) {
      lastAgentIndex = index;
    }
  }

  const hasUnfinishedTool = [...toolStatuses.values()].some(status => !isTerminalToolStatus(status));
  const outputs: AgentOutput[] = [];
  const interruptedByTool = hasUnfinishedTool
    || (lastFailedOrCancelledToolIndex >= 0 && lastFailedOrCancelledToolIndex > lastAgentIndex);

  if (interruptedByTool) {
    const progressText = tail
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(extractUpdateText)
      .join('');
    if (progressText) {
      outputs.push({
        id: `${sessionId}:${reconciledTurnId}:progress`,
        threadId: sessionId,
        turnId: reconciledTurnId,
        phase: 'progress',
        text: progressText,
      });
    }
    return {
      snapshot: {
        threadId: sessionId,
        turnId: reconciledTurnId,
        status: 'interrupted',
        statusSource: 'replayed_heuristic',
        requests: [],
        seenInputIds: [...seenInputIds],
        outputs,
        error: 'Tool execution failed or was interrupted before turn completed',
      },
      outputs,
      latestPlan,
    };
  }

  if (lastAgentIndex >= 0 || toolStatuses.size > 0) {
    const finalStart = lastToolIndex >= 0 ? lastToolIndex + 1 : 0;
    const finalText = tail
      .slice(finalStart)
      .filter(update => update.sessionUpdate === 'agent_message_chunk')
      .map(extractUpdateText)
      .join('');
    const providerErr = detectProviderRuntimeError(finalText, { hadToolActivity: toolStatuses.size > 0 });
    if (providerErr) {
      if (finalText) {
        outputs.push({
          id: `${sessionId}:${reconciledTurnId}:progress`,
          threadId: sessionId,
          turnId: reconciledTurnId,
          phase: 'progress',
          text: finalText,
        });
      }
      return {
        snapshot: {
          threadId: sessionId,
          turnId: reconciledTurnId,
          status: 'failed',
          statusSource: 'replayed_heuristic',
          requests: [],
          seenInputIds: [...seenInputIds],
          outputs,
          error: `上游代理配额耗尽（${providerErr.code}）：${providerErr.message}`,
        },
        outputs,
        latestPlan,
      };
    }
    if (finalText) {
      outputs.push({
        id: `${sessionId}:${reconciledTurnId}:final`,
        threadId: sessionId,
        turnId: reconciledTurnId,
        phase: 'final',
        text: finalText,
      });
    }
    return {
      snapshot: {
        threadId: sessionId,
        turnId: reconciledTurnId,
        status: 'completed',
        statusSource: 'replayed_heuristic',
        requests: [],
        seenInputIds: [...seenInputIds],
        outputs,
        error: null,
      },
      outputs,
      latestPlan,
    };
  }

  return {
    snapshot: {
      threadId: sessionId,
      turnId: reconciledTurnId,
      status: 'interrupted',
      statusSource: 'replayed_heuristic',
      requests: [],
      seenInputIds: [...seenInputIds],
      outputs: [],
      error: 'Persisted user input has no completed agent response',
    },
    outputs: [],
    latestPlan,
  };
}

function parseHeadlessTitleOutput(stdout: string): { title: string; conversationId: string | null } {
  const parsed = headlessTitleResponseSchema.parse(JSON.parse(stdout.trim()));
  const conversationId = typeof parsed.conversation_id === 'string' && safeConversationIdPattern.test(parsed.conversation_id)
    ? parsed.conversation_id
    : null;
  if (parsed.structured_output !== undefined) {
    return { title: taskTitleOutputSchema.parse(parsed.structured_output).title, conversationId };
  }
  if (typeof parsed.response === 'string' && parsed.response.trim()) {
    return { title: taskTitleOutputSchema.parse(JSON.parse(parsed.response.trim())).title, conversationId };
  }
  throw new Error('agy headless title response did not contain a valid JSON title');
}

async function cleanupHeadlessConversation(env: NodeJS.ProcessEnv, appDataDir: string | undefined, conversationId: string | null): Promise<void> {
  const userHome = resolveUserHome(env);
  if (!conversationId || !userHome) return;
  const appDirName = appDataDir ?? 'antigravity-cli';
  const appRoot = join(userHome, '.gemini', appDirName);
  const targets = [
    join(appRoot, 'conversations', `${conversationId}.db`),
    join(appRoot, 'conversations', `${conversationId}.db-wal`),
    join(appRoot, 'conversations', `${conversationId}.db-shm`),
    join(appRoot, 'brain', conversationId),
  ];
  await Promise.allSettled(targets.map(target => rm(target, { recursive: true, force: true })));
}

function createSpawnAgyTransportFactory(getOptions: () => AgyOptions): AgyTransportFactory {
  return async handlers => {
    const options = getOptions();
    const launch = buildAgyProcessLaunch(options, buildAgyAcpArgs(options));
    if (launch.localCwd) mkdirSync(launch.localCwd, { recursive: true });
    const env = resolveAgySubprocessEnv(options);
    const child: ChildProcessByStdio<Writable, Readable, Readable> = spawnHidden(launch.command, launch.args, {
      ...(launch.localCwd ? { cwd: launch.localCwd } : {}),
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let closing = false;
    let exited = false;
    let stdoutBuffer = '';
    let stderrBuffer = '';
    const stderrTail: string[] = [];

    const recordStderr = (line: string) => {
      if (!line) return;
      stderrTail.push(line);
      if (stderrTail.length > maxCapturedStderrLines) stderrTail.shift();
    };

    const formatExitReason = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
      const tail = stderrTail.length ? `\n${sanitizeSecretText(stderrTail.join('\n'))}` : '';
      return `agy acp process exited unexpectedly (${detail})${tail}`;
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuffer += chunk;
      let newlineIndex = stdoutBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        const line = stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '');
        stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
        if (line.trim()) handlers.message(line);
        newlineIndex = stdoutBuffer.indexOf('\n');
      }
    });
    child.stdout.on('end', () => {
      const remaining = stdoutBuffer.trim();
      stdoutBuffer = '';
      if (remaining) handlers.message(remaining);
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk;
      let newlineIndex = stderrBuffer.indexOf('\n');
      while (newlineIndex !== -1) {
        recordStderr(stderrBuffer.slice(0, newlineIndex).replace(/\r$/, ''));
        stderrBuffer = stderrBuffer.slice(newlineIndex + 1);
        newlineIndex = stderrBuffer.indexOf('\n');
      }
    });
    child.stderr.on('end', () => {
      if (stderrBuffer.trim()) recordStderr(stderrBuffer.trim());
      stderrBuffer = '';
    });

    let resolveExit: (() => void) | undefined;
    const exitPromise = new Promise<void>(resolve => { resolveExit = resolve; });

    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.off('error', onEarlyError);
        resolve();
      };
      const onEarlyError = (error: Error) => {
        child.off('spawn', onSpawn);
        reject(error);
      };
      child.once('spawn', onSpawn);
      child.once('error', onEarlyError);
    });

    child.on('error', error => {
      if (!closing) handlers.error(error);
    });
    child.on('exit', (code, signal) => {
      exited = true;
      resolveExit?.();
      handlers.close?.(code, signal);
      if (!closing) handlers.error(new UncertainOperationError(formatExitReason(code, signal)));
    });

    return {
      send: line => new Promise<void>((resolve, reject) => {
        if (closing || exited || child.stdin.destroyed) {
          reject(new UncertainOperationError('agy acp transport is closed'));
          return;
        }
        const payload = `${line}\n`;
        const canContinue = child.stdin.write(payload, 'utf8', error => {
          if (error) reject(error);
          else if (canContinue) resolve();
        });
        if (!canContinue) {
          const onDrain = () => {
            child.stdin.off('error', onError);
            resolve();
          };
          const onError = (error: Error) => {
            child.stdin.off('drain', onDrain);
            reject(error);
          };
          child.stdin.once('drain', onDrain);
          child.stdin.once('error', onError);
        }
      }),
      close: async () => {
        closing = true;
        if (exited) return;
        try { child.stdin.end(); } catch {}
        const waitWithTimeout = async (ms: number): Promise<boolean> => {
          let timer: NodeJS.Timeout | undefined;
          try {
            return await Promise.race([
              exitPromise.then(() => true),
              new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        };
        if (await waitWithTimeout(3_000)) return;
        await terminateProcessTree(child, { graceMs: 2_000, exitPromise });
      },
    };
  };
}

function createDefaultTitleRunner(getOptions: () => AgyOptions): AgyTitleRunner {
  return async input => {
    const options = getOptions();
    input.signal?.throwIfAborted();
    const env = options.transport?.kind === 'ssh'
      ? (options.env ?? process.env)
      : buildIsolatedAgentEnv(options.env ?? process.env);
    const { $schema: _schema, ...titleSchema } = z.toJSONSchema(taskTitleOutputSchema, { io: 'input' }) as Record<string, unknown>;
    const promptBody = taskTitleInput(input.text).map(part => part.kind === 'text' ? part.text : '').join('\n');
    const args = [
      '--model', input.model,
      ...(input.effort ? ['--effort', input.effort] : []),
      '--mode', 'plan',
      '--sandbox',
      '--disable-slash-commands',
      '--output-format', 'json',
      '--json-schema', JSON.stringify(titleSchema),
      ...(options.includeDefaultCustomizations === false ? ['--include-default-customizations=false'] : []),
      ...(options.appDataDir ? ['--app-data-dir', options.appDataDir] : []),
      `-p=${taskTitleInstructions}\n\n${promptBody}`,
    ];
    const launch = buildAgyProcessLaunch(options, args);
    if (launch.localCwd) mkdirSync(launch.localCwd, { recursive: true });

    let conversationId: string | null = null;
    try {
      const stdout = await new Promise<string>((resolve, reject) => {
        const child = spawnHidden(launch.command, launch.args, {
          ...(launch.localCwd ? { cwd: launch.localCwd } : {}),
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let out = '';
        let err = '';
        let settled = false;
        const finish = (outcome: { ok: true; value: string } | { ok: false; error: Error }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', onAbort);
          if (outcome.ok) resolve(outcome.value);
          else reject(outcome.error);
        };
        const terminateChild = () => {
          void terminateProcessTree(child, { graceMs: 1_000 });
        };
        const onAbort = () => {
          terminateChild();
          finish({ ok: false, error: new Error('agy title summary aborted') });
        };
        const timer = setTimeout(() => {
          terminateChild();
          finish({ ok: false, error: new Error(`agy title summary timed out after ${input.timeoutMs}ms`) });
        }, input.timeoutMs);

        input.signal?.addEventListener('abort', onAbort, { once: true });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => { out += chunk; });
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk: string) => { err += chunk; });
        child.on('error', error => finish({ ok: false, error }));
        child.on('exit', (code, signal) => {
          if (code === 0) finish({ ok: true, value: out });
          else finish({ ok: false, error: new Error(`agy title summary failed (${signal ? `signal ${signal}` : `exit ${code}`}): ${err.trim()}`) });
        });
      });

      const parsed = parseHeadlessTitleOutput(stdout);
      conversationId = parsed.conversationId;
      return parsed.title;
    } finally {
      if (options.transport?.kind === 'ssh') {
        if (conversationId) {
          await runSsh(options.transport, remoteRemoveAgyConversationCommand(options.appDataDir, conversationId), { env }).catch(() => undefined);
        }
      } else {
        await cleanupHeadlessConversation(env, options.appDataDir, conversationId);
      }
    }
  };
}

function digestAdditionalContext(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function buildPromptBlocks(
  input: AgentInput[],
  deliveryId: string,
  additionalDeliveryIds: string[] = [],
  additionalContext?: string,
): Promise<AcpPromptBlock[]> {
  const batch = additionalDeliveryIds.length
    ? `\n[agent-loop-batch:${encodeURIComponent(JSON.stringify(additionalDeliveryIds))}]`
    : '';
  const blocks: AcpPromptBlock[] = [
    { type: 'text', text: `[agent-loop-delivery:${encodeURIComponent(deliveryId)}]${batch}` },
  ];
  for (const item of input) {
    switch (item.kind) {
      case 'text':
        blocks.push({ type: 'text', text: item.text });
        break;
      case 'image': {
        try {
          const data = await readFile(item.path);
          if (data.byteLength > 0) {
            const mimeType = imageMimeByExtension[extname(item.path).toLowerCase()] ?? 'image/png';
            blocks.push({ type: 'image', data: data.toString('base64'), mimeType });
          } else {
            blocks.push({ type: 'text', text: `[Image: ${item.path}]` });
          }
        } catch {
          blocks.push({ type: 'text', text: `[Image: ${item.path}]` });
        }
        break;
      }
      case 'skill':
        blocks.push({ type: 'text', text: `Skill: ${item.name} (${item.path})` });
        break;
    }
  }
  if (additionalContext !== undefined) {
    blocks.push({ type: 'text', text: `[agent-loop-project-records]\n${additionalContext}` });
  }
  return blocks;
}

export class AgyAppServer implements ExecutionPort {
  readonly backend = 'agy' as const;
  private midTurnSteerSupported = true;
  get capabilities(): ExecutionCapabilities {
    return {
      backend: 'agy',
      supportsMidTurnSteer: this.midTurnSteerSupported,
      defersSteerDuringNativeRequest: true,
      supportsNativeApprovals: true,
      supportsNativeQuestions: true,
      supportsStatelessTitle: true,
      ownsCanonicalHistory: false,
    };
  }
  readonly promptGuidance = 'The orchestrator provides project_action, send_agent_message, and send_group_message directly as MCP tools; invoke them directly rather than shell fallback scripts. Do not create background daemon schedules that outlive the current turn.';
  titleTimeoutMs: number;
  readonly mcpBridge: AgyMcpBridge;

  private options: AgyOptions;
  private permissionMode: AgyPermissionMode;
  private readonly promptAckDelayMs: number;
  private readonly transientRetryDelaysMs: readonly number[];
  private readonly transportFactory: AgyTransportFactory;
  private readonly titleRunner: AgyTitleRunner;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;

  private epoch = randomUUID();
  private retryAbort = new AbortController();
  private sequence = 0;
  private transport: AgyTransport | undefined;
  private initialized: Promise<void> | undefined;
  private failure: Error | undefined;
  private recovery: Promise<void> | undefined;
  private closing: Promise<void> | undefined;
  private transportClosed: Promise<void> = Promise.resolve();
  private closed = false;

  private readonly calls = new Map<RpcId, PendingCall>();
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly activeTurns = new Map<string, string>();
  private readonly requests = new Map<string, LiveRequest>();
  private readonly seenRequestIds = new Set<string>();
  private readonly replayCollectors = new Map<string, ReplayedUpdate[]>();

  private projectHandler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0] | undefined;
  private observationReset: (() => void) | undefined;
  private eventHandler: ((event: ExecutionEvent) => void) | undefined;

  constructor(options: AgyOptions, deps: AgyAppServerDeps = {}) {
    if (!Number.isFinite(options.requestTimeoutMs) || options.requestTimeoutMs <= 0) {
      throw new Error('Positive agy requestTimeoutMs is required');
    }
    if (!options.anchorCwd.trim()) {
      throw new Error('agy anchorCwd is required');
    }
    if (options.titleTimeoutMs !== undefined && (!Number.isFinite(options.titleTimeoutMs) || options.titleTimeoutMs <= 0)) {
      throw new Error('Positive agy titleTimeoutMs is required');
    }
    if (options.promptAckDelayMs !== undefined && (!Number.isFinite(options.promptAckDelayMs) || options.promptAckDelayMs < 0)) {
      throw new Error('Non-negative agy promptAckDelayMs is required');
    }
    if (options.transientRetryDelaysMs !== undefined) {
      for (const delayMs of options.transientRetryDelaysMs) {
        if (!Number.isFinite(delayMs) || delayMs < 0) {
          throw new Error('Non-negative finite agy transientRetryDelaysMs entries are required');
        }
      }
    }
    if (options.transport?.kind === 'ssh' && !deps.mcpBridge && !options.mcp?.publicHost) {
      throw new Error('Remote agy over SSH requires an MCP publicHost reachable from the remote node');
    }

    this.options = {
      ...options,
      ...(options.transport ? { transport: structuredClone(options.transport) } : {}),
      ...(options.mcp ? { mcp: { ...options.mcp } } : {}),
    };
    this.permissionMode = options.permissionMode ?? 'default';
    this.titleTimeoutMs = options.titleTimeoutMs ?? defaultTitleTimeoutMs;
    this.promptAckDelayMs = options.promptAckDelayMs ?? defaultPromptAckDelayMs;
    this.transientRetryDelaysMs = options.transientRetryDelaysMs !== undefined
      ? [...options.transientRetryDelaysMs]
      : defaultTransientRetryDelaysMs;
    this.transportFactory = deps.transportFactory ?? createSpawnAgyTransportFactory(() => this.options);
    this.titleRunner = deps.titleRunner ?? createDefaultTitleRunner(() => this.options);
    this.sleep = deps.sleep ?? defaultSleep;
    this.mcpBridge = deps.mcpBridge ?? new AgyMcpBridge(undefined, options.mcp);
    this.mcpBridge.setToolHandler(call => this.handleMcpToolCall(call));
  }

  hasActiveWork(): boolean {
    return this.activeTurns.size > 0 || this.requests.size > 0;
  }

  activeWorkCount(): number {
    return this.activeTurns.size + this.requests.size;
  }

  currentMcpListeningPort(): number | null {
    return this.mcpBridge.listeningPort();
  }

  ensureMcpBridgeListening(): Promise<number> {
    return this.mcpBridge.ensureBridgeListening();
  }

  async reconfigure(next: AgyReconfigureOptions): Promise<AgyReconfigureResult> {
    if (this.closed) {
      throw new Error('Cannot reconfigure closed agy backend');
    }
    if (next.requestTimeoutMs !== undefined && (!Number.isFinite(next.requestTimeoutMs) || next.requestTimeoutMs <= 0)) {
      throw new Error('Positive agy requestTimeoutMs is required');
    }
    if (next.anchorCwd !== undefined && !next.anchorCwd.trim()) {
      throw new Error('agy anchorCwd is required');
    }
    if (next.titleTimeoutMs !== undefined && (!Number.isFinite(next.titleTimeoutMs) || next.titleTimeoutMs <= 0)) {
      throw new Error('Positive agy titleTimeoutMs is required');
    }

    const nextTransport = next.transport !== undefined ? structuredClone(next.transport) : this.options.transport;
    const nextPublicHost = next.mcp?.publicHost !== undefined ? next.mcp.publicHost.trim() : this.options.mcp?.publicHost;
    if (nextTransport?.kind === 'ssh' && !nextPublicHost) {
      throw new Error('Remote agy over SSH requires an MCP publicHost reachable from the remote node');
    }

    let mcpHostChanged = false;
    if (next.mcp?.publicHost !== undefined) {
      mcpHostChanged = this.mcpBridge.setPublicHost(next.mcp.publicHost);
    }

    const prev = this.options;
    const updated: AgyOptions = {
      ...prev,
      ...(next.transport !== undefined ? { transport: structuredClone(next.transport) } : {}),
      ...(next.executable !== undefined ? { executable: next.executable } : {}),
      ...(next.permissionMode !== undefined ? { permissionMode: next.permissionMode } : {}),
      ...(next.sandbox !== undefined ? { sandbox: next.sandbox } : {}),
      ...(next.includeDefaultCustomizations !== undefined ? { includeDefaultCustomizations: next.includeDefaultCustomizations } : {}),
      ...(next.appDataDir !== undefined ? { appDataDir: next.appDataDir } : {}),
      ...(next.anchorCwd !== undefined ? { anchorCwd: next.anchorCwd } : {}),
      ...(next.requestTimeoutMs !== undefined ? { requestTimeoutMs: next.requestTimeoutMs } : {}),
      ...(next.titleTimeoutMs !== undefined ? { titleTimeoutMs: next.titleTimeoutMs } : {}),
      ...(next.mcp?.publicHost !== undefined ? { mcp: { ...prev.mcp, publicHost: next.mcp.publicHost.trim() } } : {}),
    };
    if ('appDataDir' in next && next.appDataDir === undefined) {
      delete updated.appDataDir;
    }

    const connectionChanged = !isDeepStrictEqual(prev.transport, updated.transport)
      || prev.executable !== updated.executable
      || prev.permissionMode !== updated.permissionMode
      || prev.sandbox !== updated.sandbox
      || prev.includeDefaultCustomizations !== updated.includeDefaultCustomizations
      || prev.appDataDir !== updated.appDataDir
      || prev.anchorCwd !== updated.anchorCwd
      || mcpHostChanged;
    const timeoutChanged = prev.requestTimeoutMs !== updated.requestTimeoutMs
      || prev.titleTimeoutMs !== updated.titleTimeoutMs;
    const changed = connectionChanged || timeoutChanged;

    this.options = updated;
    this.permissionMode = updated.permissionMode ?? 'default';
    this.titleTimeoutMs = updated.titleTimeoutMs ?? defaultTitleTimeoutMs;

    if (!connectionChanged) {
      return { changed, transportReset: false, deferredReset: false, activeWorkCount: this.activeWorkCount() };
    }

    const activeCount = this.activeWorkCount();
    if (activeCount > 0) {
      return { changed: true, transportReset: false, deferredReset: true, activeWorkCount: activeCount };
    }

    if (this.transport || this.initialized || this.failure) {
      await this.resetConnectionForReconfigure();
      return { changed: true, transportReset: true, deferredReset: false, activeWorkCount: 0 };
    }
    return { changed: true, transportReset: false, deferredReset: false, activeWorkCount: 0 };
  }

  private async resetConnectionForReconfigure(): Promise<void> {
    this.epoch = randomUUID();
    const error = new UncertainOperationError('agy connection reconfigured');
    for (const call of this.calls.values()) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(error);
    }
    this.calls.clear();
    this.seenRequestIds.clear();
    this.replayCollectors.clear();
    this.mcpBridge.revokeAll();
    for (const entry of this.sessions.values()) {
      entry.load = { kind: 'unloaded' };
      entry.activeTurn = null;
      entry.mcpToken = null;
      entry.deliveredAdditionalContextHash = null;
    }
    const transport = this.transport;
    this.transport = undefined;
    this.initialized = undefined;
    this.failure = undefined;
    this.midTurnSteerSupported = true;
    this.transportClosed = transport ? transport.close().then(() => undefined, () => undefined) : Promise.resolve();
    await this.transportClosed;
  }

  setObservationResetHandler(handler: () => void): void { this.observationReset = handler; }
  setEventHandler(handler: (event: ExecutionEvent) => void): void { this.eventHandler = handler; }
  setProjectHandler(handler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0]): void { this.projectHandler = handler; }

  async readHistory(_threadId: string, _options?: { taskId?: string; backend?: string; node?: string }): Promise<ExecutionHistory> {
    return [];
  }

  isActiveTurn(identity: TurnIdentity): boolean {
    return !this.failure
      && !this.closed
      && identity.connectionEpoch === this.epoch
      && this.activeTurns.get(identity.threadId) === identity.turnId;
  }

  assertThreadCompletionAllowed(threadId: string): void {
    if (this.closed || this.failure || !this.initialized || !this.transport || this.sessions.get(threadId)?.load.kind !== 'ready') {
      throw new Error('Native request state is unavailable');
    }
    if ([...this.requests.values()].some(live => live.request.threadId === threadId)) {
      throw new Error('Reconcile unresolved native requests before completion');
    }
  }

  async executionUse(threadId: string): Promise<'idle' | 'busy' | 'unknown'> {
    await this.ready();
    if (this.activeTurns.has(threadId)) return 'busy';
    if ([...this.requests.values()].some(live => live.request.threadId === threadId)) return 'busy';
    return this.sessions.get(threadId)?.load.kind === 'ready' ? 'idle' : 'unknown';
  }

  async createThread(input: {
    taskId?: string;
    cwd: string;
    instructions: string;
    role?: ProjectRole;
    model?: string;
    reasoningEffort?: ReasoningEffort;
    readOnly?: boolean;
    workspaceAccess?: WorkerAccessMode;
    ephemeral?: boolean;
  }): Promise<string> {
    if (input.model !== undefined) {
      try {
        resolveRequestedProfile(input.model, input.reasoningEffort);
      } catch (error) {
        if (error instanceof InvalidExecutionProfileError) {
          throw new InvalidExecutionProfileError(error.message, { cause: error, cleanCreation: true });
        }
        throw error;
      }
    }
    try {
      await this.ready();
    } catch (error) {
      if (this.closed || this.closing) {
        throw error instanceof UncertainOperationError
          ? error
          : new UncertainOperationError(errorMessage(error), { cause: error });
      }
      throw new RetryableCreationError(errorMessage(error), { cause: error });
    }
    const epoch = this.epoch;
    const signal = this.retryAbort.signal;
    const readOnly = input.readOnly === true;
    const workspaceAccess: WorkerAccessMode = input.workspaceAccess ?? (readOnly ? 'read-only' : 'read-write');
    const workspaceReadOnly = readOnly || workspaceAccess === 'read-only';

    const connectionChangedError = (fallback: string, cause?: unknown): UncertainOperationError => {
      if (this.failure instanceof UncertainOperationError) return this.failure;
      const underlying = this.failure ?? cause;
      return new UncertainOperationError(
        this.failure ? errorMessage(this.failure) : fallback,
        underlying !== undefined ? { cause: underlying } : undefined,
      );
    };

    for (let attempt = 0; attempt <= this.transientRetryDelaysMs.length; attempt++) {
      if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
        throw connectionChangedError('agy connection changed during session creation');
      }

      let mcp: Awaited<ReturnType<AgyMcpBridge['issueSessionServer']>> | null = null;
      if (!readOnly) {
        try {
          mcp = await this.mcpBridge.issueSessionServer({
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            ...(input.role !== undefined ? { role: input.role } : {}),
            connectionEpoch: epoch,
          });
        } catch (error) {
          if (attempt === 0 && !this.closed && !this.closing && epoch === this.epoch && !this.failure) {
            throw new RetryableCreationError(errorMessage(error), { cause: error });
          }
          throw error instanceof UncertainOperationError
            ? error
            : connectionChangedError(errorMessage(error), error);
        }
      }

      let sessionId: string;
      let initialConfigOptions: ConfigOption[] | undefined;
      try {
        const response = sessionOpenResultSchema.parse(await this.rpc('session/new', {
          cwd: input.cwd,
          mcpServers: mcp ? [mcp.config] : [],
          _meta: { antigravity: { systemPrompt: { append: input.instructions } } },
        }));
        if (!response.sessionId) {
          throw new UncertainOperationError('agy session/new response did not include sessionId');
        }
        if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
          throw connectionChangedError('agy connection changed during session creation');
        }
        sessionId = response.sessionId;
        initialConfigOptions = response.configOptions;
      } catch (error) {
        if (mcp) this.mcpBridge.revokeSession(mcp.token);
        if (error instanceof UncertainOperationError || epoch !== this.epoch || this.failure || this.closed || this.closing) {
          throw error instanceof UncertainOperationError
            ? error
            : connectionChangedError(errorMessage(error), error);
        }
        if (error instanceof RpcError) {
          if (isTransientAgyError(error)) {
            if (attempt < this.transientRetryDelaysMs.length) {
              await this.waitRetryDelay(this.transientRetryDelaysMs[attempt]!, epoch, signal);
              if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
                throw connectionChangedError('agy connection changed during session creation retry');
              }
              continue;
            }
            throw new RetryableCreationError(error.message, { cause: error });
          }
          throw new CleanCreationError(error.message, { retryable: false, cause: error });
        }
        throw error;
      }

      if (mcp) this.mcpBridge.bindSession(mcp.token, sessionId, input.taskId);
      try {
        await this.applyAndVerifyConfig(sessionId, initialConfigOptions, input.model, input.reasoningEffort, workspaceReadOnly);
        if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
          throw connectionChangedError('agy connection changed during session creation');
        }
      } catch (error) {
        if (mcp) this.mcpBridge.revokeSession(mcp.token);
        const closedCleanly = await this.closeSessionCleanly(sessionId, epoch);
        if (!closedCleanly) {
          throw error instanceof UncertainOperationError
            ? error
            : new UncertainOperationError(`Failed to confirm cleanup of agy session ${sessionId}: ${errorMessage(error)}`, { cause: error });
        }
        if (error instanceof UncertainOperationError) {
          throw error;
        }
        if (error instanceof InvalidExecutionProfileError) {
          throw new InvalidExecutionProfileError(error.message, { cause: error, cleanCreation: true });
        }
        if (isTransientAgyError(error)) {
          if (attempt < this.transientRetryDelaysMs.length) {
            await this.waitRetryDelay(this.transientRetryDelaysMs[attempt]!, epoch, signal);
            if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
              throw connectionChangedError('agy connection changed during session creation retry');
            }
            continue;
          }
          throw new RetryableCreationError(errorMessage(error), { cause: error });
        }
        throw new CleanCreationError(errorMessage(error), { retryable: false, cause: error });
      }

      const entry: SessionEntry = {
        sessionId,
        cwd: input.cwd,
        taskId: input.taskId,
        role: input.role,
        instructions: input.instructions,
        model: input.model,
        reasoningEffort: input.reasoningEffort,
        mcpToken: mcp ? mcp.token : null,
        ...(readOnly ? { readOnly: true } : {}),
        ...(workspaceAccess === 'read-only' ? { workspaceAccess: 'read-only' } : {}),
        load: { kind: 'ready' },
        untouched: true,
        activeTurn: null,
        lastSnapshot: {
          threadId: sessionId,
          turnId: null,
          status: 'idle',
          requests: [],
          seenInputIds: [],
          outputs: [],
          error: null,
        },
        deliveredAdditionalContextHash: null,
        seenInputIds: new Set(),
        outputs: new Map(),
      };
      this.sessions.set(sessionId, entry);
      return sessionId;
    }

    throw new RetryableCreationError('agy session creation exhausted transient retries');
  }

  async inspect(
    threadId: string,
    instructions?: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    taskId?: string,
    role?: ProjectRole,
    cwd?: string,
  ): Promise<ExecutionSnapshot> {
    await this.ready();
    const existing = this.sessions.get(threadId);
    if (existing?.activeTurn && existing.activeTurn.connectionEpoch === this.epoch) {
      const turnId = existing.activeTurn.turnId;
      return {
        threadId,
        turnId,
        status: 'running',
        requests: this.requestsForTurn(threadId, turnId),
        seenInputIds: [...existing.seenInputIds],
        outputs: [...existing.outputs.values()],
        error: null,
      };
    }

    if (
      existing
      && existing.load.kind === 'ready'
      && this.matchesRequestedConfig(existing, instructions, model, reasoningEffort)
      && (role === undefined || existing.role === role)
      && (cwd === undefined || existing.cwd === cwd)
      && existing.lastSnapshot !== null
    ) {
      if (taskId !== undefined && existing.taskId !== taskId) {
        existing.taskId = taskId;
        if (existing.mcpToken) this.mcpBridge.bindSession(existing.mcpToken, threadId, taskId);
      }
      return {
        ...existing.lastSnapshot,
        requests: [...existing.lastSnapshot.requests],
        seenInputIds: [...existing.seenInputIds],
        outputs: [...existing.outputs.values()],
      };
    }

    const reconciled = await this.attachSession(threadId, 'load', { instructions, model, reasoningEffort, taskId, role, cwd });
    return reconciled!;
  }

  async activity(
    threadId: string,
    instructions?: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    taskId?: string,
    role?: ProjectRole,
    cwd?: string,
  ): Promise<Activity> {
    await this.ready();
    const existing = this.sessions.get(threadId);
    if (existing?.activeTurn && existing.activeTurn.connectionEpoch === this.epoch && !this.failure && !this.closed) {
      if (taskId !== undefined && existing.taskId !== taskId) {
        existing.taskId = taskId;
        if (existing.mcpToken) this.mcpBridge.bindSession(existing.mcpToken, threadId, taskId);
      }
      const turnId = existing.activeTurn.turnId;
      return {
        kind: 'running',
        threadId,
        turnId,
        connectionEpoch: this.epoch,
        requests: this.requestsForTurn(threadId, turnId),
        outputs: [...existing.outputs.values()].filter(output => output.turnId === turnId),
      };
    }
    if (
      existing
      && existing.load.kind === 'ready'
      && (!this.matchesRequestedConfig(existing, instructions, model, reasoningEffort)
        || (role !== undefined && existing.role !== role)
        || (cwd !== undefined && existing.cwd !== cwd))
    ) {
      existing.load = { kind: 'unloaded' };
    }
    return { kind: 'reconcile' };
  }

  async startTurn(input: Parameters<ExecutionPort['startTurn']>[0]): Promise<string> {
    await this.ready();
    const existing = this.sessions.get(input.threadId);
    if (existing?.activeTurn && existing.activeTurn.connectionEpoch === this.epoch) {
      throw new RejectedInputError('agy session already has an active turn; wait for turn end before sending new input');
    }
    if (!existing || existing.load.kind !== 'ready') {
      await this.attachSession(input.threadId, 'resume', {});
    }
    const entry = this.sessions.get(input.threadId);
    if (!entry || entry.load.kind !== 'ready') {
      throw new UncertainOperationError(`agy session ${input.threadId} is not ready for prompt execution`);
    }

    const deliveryIds = [input.deliveryId, ...(input.additionalDeliveryIds ?? [])];
    const candidateContextHash = input.additionalContext !== undefined
      ? digestAdditionalContext(input.additionalContext)
      : null;
    const shouldSendAdditionalContext = candidateContextHash !== null
      && entry.deliveredAdditionalContextHash !== candidateContextHash;
    const sentContextHash = shouldSendAdditionalContext ? candidateContextHash : null;
    const promptBlocks = await buildPromptBlocks(
      input.input,
      input.deliveryId,
      input.additionalDeliveryIds,
      shouldSendAdditionalContext ? input.additionalContext : undefined,
    );
    return await this.dispatchPromptTurn(entry, deliveryIds, promptBlocks, true, sentContextHash);
  }

  private async dispatchPromptTurn(
    entry: SessionEntry,
    deliveryIds: string[],
    promptBlocks: AcpPromptBlock[],
    allowSessionReload: boolean,
    additionalContextHash: string | null,
  ): Promise<string> {
    const epoch = this.epoch;
    if (this.sessions.get(entry.sessionId) !== entry || entry.load.kind !== 'ready' || this.failure || this.closed) {
      throw this.failure ?? new UncertainOperationError('agy connection changed before prompt dispatch');
    }
    if (entry.activeTurn && entry.activeTurn.connectionEpoch === epoch) {
      throw new RejectedInputError('agy session already has an active turn; wait for turn end before sending new input');
    }

    const turnId = randomUUID();
    const initialInvocation: PromptInvocation = {
      seq: 1,
      isSteer: false,
      deliveryIds: [...deliveryIds],
      additionalContextHash,
      settled: false,
      sawServerActivity: false,
      ackNotifiers: new Set(),
    };
    const activeTurn: ActiveTurnState = {
      turnId,
      connectionEpoch: epoch,
      deliveryIds: [...deliveryIds],
      segmentIndex: 0,
      currentText: '',
      hadToolActivity: false,
      turnSettled: false,
      hadCancelledStopReason: false,
      hadNormalStopReason: false,
      sawServerActivity: false,
      turnStartEmitted: false,
      additionalContextHash,
      nextPromptSeq: 1,
      activePrompts: new Map([[1, initialInvocation]]),
      planToolCallIds: new Set(),
      lastPlan: null,
    };
    entry.untouched = false;
    entry.activeTurn = activeTurn;
    this.activeTurns.set(entry.sessionId, turnId);

    type PromptAckOutcome = { kind: 'ack' } | { kind: 'error'; error: Error; reloadSession?: boolean };
    let ackSettled = false;
    let settleAck!: (outcome: PromptAckOutcome) => void;
    const ackPromise = new Promise<PromptAckOutcome>(resolve => {
      settleAck = outcome => {
        if (ackSettled) return;
        ackSettled = true;
        resolve(outcome);
      };
    });

    const onAckSignal = (error?: Error) => {
      if (error || epoch !== this.epoch || this.failure || this.closed) {
        settleAck({
          kind: 'error',
          error: error ?? this.failure ?? new UncertainOperationError('agy connection closed during prompt start'),
        });
        return;
      }
      settleAck({ kind: 'ack' });
    };
    initialInvocation.ackNotifiers.add(onAckSignal);
    const ackTimer = setTimeout(() => {
      if (epoch !== this.epoch || this.failure || this.closed) {
        settleAck({ kind: 'error', error: this.failure ?? new UncertainOperationError('agy connection closed during prompt start') });
        return;
      }
      settleAck({ kind: 'ack' });
    }, this.promptAckDelayMs);

    const promptRpc = this.rpc('session/prompt', {
      sessionId: entry.sessionId,
      prompt: promptBlocks,
    }, { timeoutMs: null });

    void promptRpc.then(
      rawResult => {
        const providerError = this.finalizePromptSuccess(entry, activeTurn, initialInvocation, rawResult);
        if (providerError) {
          settleAck({ kind: 'error', error: providerError });
        } else {
          settleAck({ kind: 'ack' });
        }
      },
      rawError => {
        const error = rawError instanceof Error ? rawError : new Error(String(rawError));
        const shouldReload = !ackSettled
          && allowSessionReload
          && isSessionNotFoundError(error)
          && !initialInvocation.sawServerActivity
          && activeTurn.activePrompts.size <= 1
          && activeTurn.connectionEpoch === this.epoch
          && !this.failure
          && !this.closed;
        if (shouldReload) {
          this.discardUnacceptedTurn(entry, activeTurn);
          settleAck({ kind: 'error', error, reloadSession: true });
          return;
        }
        this.finalizePromptFailure(entry, activeTurn, initialInvocation, error);
        settleAck({ kind: 'error', error });
      },
    );

    let outcome: PromptAckOutcome;
    try {
      outcome = await ackPromise;
    } finally {
      clearTimeout(ackTimer);
      initialInvocation.ackNotifiers.delete(onAckSignal);
    }

    if (outcome.kind === 'ack') {
      if (additionalContextHash !== null) {
        entry.deliveredAdditionalContextHash = additionalContextHash;
      }
      this.ensureTurnStarted(entry, activeTurn);
      return turnId;
    }

    if (!outcome.reloadSession) {
      throw outcome.error;
    }

    if (this.sessions.get(entry.sessionId) !== entry || this.failure || this.closed) {
      throw this.failure ?? new UncertainOperationError(`agy session ${entry.sessionId} is unavailable before reload`);
    }

    const reconciled = await this.attachSession(entry.sessionId, 'load', {});
    if (this.sessions.get(entry.sessionId) !== entry || entry.load.kind !== 'ready' || this.failure || this.closed) {
      throw this.failure ?? new UncertainOperationError(`agy session ${entry.sessionId} is not ready after reload`);
    }

    const seenCount = deliveryIds.filter(id => entry.seenInputIds.has(id)).length;
    if (seenCount === deliveryIds.length) {
      if (additionalContextHash !== null) {
        entry.deliveredAdditionalContextHash = additionalContextHash;
      }
      return reconciled?.turnId ?? turnId;
    }
    if (seenCount > 0) {
      throw new UncertainOperationError(`agy session ${entry.sessionId} partially persisted delivery batch after reload`);
    }

    return await this.dispatchPromptTurn(entry, deliveryIds, promptBlocks, false, additionalContextHash);
  }

  async steer(input: Parameters<ExecutionPort['steer']>[0]): Promise<void> {
    await this.ready();
    const epoch = this.epoch;
    const entry = this.sessions.get(input.threadId);
    const activeTurn = entry?.activeTurn;
    if (
      !entry
      || entry.load.kind !== 'ready'
      || !activeTurn
      || activeTurn.turnSettled
      || activeTurn.connectionEpoch !== epoch
      || activeTurn.turnId !== input.turnId
    ) {
      throw new TurnChangedError(`agy session ${input.threadId} turn ${input.turnId} is no longer active`);
    }
    if (!this.midTurnSteerSupported) {
      throw new SteerDeferredError('agy server does not support concurrent mid-turn prompt injection; queue until turn ends');
    }
    if (this.requestsForTurn(input.threadId, input.turnId).some(request => request.isBlocking)) {
      throw new SteerDeferredError('agy session is waiting for a native permission or question answer; deferring mid-turn steer');
    }

    const candidateContextHash = input.additionalContext !== undefined
      ? digestAdditionalContext(input.additionalContext)
      : null;
    const shouldSendAdditionalContext = candidateContextHash !== null
      && entry.deliveredAdditionalContextHash !== candidateContextHash;
    const sentContextHash = shouldSendAdditionalContext ? candidateContextHash : null;
    const promptBlocks = await buildPromptBlocks(
      input.input,
      input.deliveryId,
      [],
      shouldSendAdditionalContext ? input.additionalContext : undefined,
    );

    // Re-check invariants after async image/block encoding so a race with turn end or new approval stays safe.
    if (
      this.epoch !== epoch
      || this.failure
      || this.closed
      || this.sessions.get(input.threadId) !== entry
      || entry.load.kind !== 'ready'
    ) {
      throw this.failure ?? new UncertainOperationError('agy connection changed before mid-turn steer dispatch');
    }
    if (entry.activeTurn !== activeTurn || activeTurn.turnSettled || activeTurn.turnId !== input.turnId) {
      throw new TurnChangedError(`agy session ${input.threadId} turn ${input.turnId} ended before steer dispatch`);
    }
    if (this.requestsForTurn(input.threadId, input.turnId).some(request => request.isBlocking)) {
      throw new SteerDeferredError('agy session received a native permission or question request before steer dispatch');
    }

    const seq = ++activeTurn.nextPromptSeq;
    const steerInvocation: PromptInvocation = {
      seq,
      isSteer: true,
      deliveryIds: [input.deliveryId],
      additionalContextHash: sentContextHash,
      settled: false,
      sawServerActivity: false,
      ackNotifiers: new Set(),
    };
    activeTurn.activePrompts.set(seq, steerInvocation);
    if (!activeTurn.deliveryIds.includes(input.deliveryId)) {
      activeTurn.deliveryIds.push(input.deliveryId);
    }

    type SteerAckOutcome = { kind: 'ack' } | { kind: 'error'; error: Error };
    let ackSettled = false;
    let settleAck!: (outcome: SteerAckOutcome) => void;
    const ackPromise = new Promise<SteerAckOutcome>(resolve => {
      settleAck = outcome => {
        if (ackSettled) return;
        ackSettled = true;
        resolve(outcome);
      };
    });

    const onAckSignal = (error?: Error) => {
      if (error || epoch !== this.epoch || this.failure || this.closed) {
        settleAck({
          kind: 'error',
          error: error ?? this.failure ?? new UncertainOperationError('agy connection closed during mid-turn steer'),
        });
        return;
      }
      settleAck({ kind: 'ack' });
    };
    steerInvocation.ackNotifiers.add(onAckSignal);
    const ackTimer = setTimeout(() => {
      if (epoch !== this.epoch || this.failure || this.closed) {
        settleAck({ kind: 'error', error: this.failure ?? new UncertainOperationError('agy connection closed during mid-turn steer') });
        return;
      }
      settleAck({ kind: 'ack' });
    }, this.promptAckDelayMs);

    const promptRpc = this.rpc('session/prompt', {
      sessionId: entry.sessionId,
      prompt: promptBlocks,
    }, { timeoutMs: null });

    void promptRpc.then(
      rawResult => {
        const providerError = this.finalizePromptSuccess(entry, activeTurn, steerInvocation, rawResult);
        if (providerError) {
          settleAck({ kind: 'error', error: providerError });
        } else {
          settleAck({ kind: 'ack' });
        }
      },
      rawError => {
        const error = rawError instanceof Error ? rawError : new Error(String(rawError));
        if (isSteerBlockedByPendingRequestError(error)) {
          steerInvocation.settled = true;
          activeTurn.activePrompts.delete(seq);
          activeTurn.deliveryIds = activeTurn.deliveryIds.filter(id => id !== input.deliveryId);
          steerInvocation.ackNotifiers.clear();
          settleAck({ kind: 'error', error: new SteerDeferredError(error.message) });
          return;
        }
        if (isSteerUnsupportedByServerError(error)) {
          this.midTurnSteerSupported = false;
          steerInvocation.settled = true;
          activeTurn.activePrompts.delete(seq);
          activeTurn.deliveryIds = activeTurn.deliveryIds.filter(id => id !== input.deliveryId);
          steerInvocation.ackNotifiers.clear();
          settleAck({ kind: 'error', error: new SteerDeferredError(error.message) });
          return;
        }
        this.finalizePromptFailure(entry, activeTurn, steerInvocation, error);
        settleAck({ kind: 'error', error });
      },
    );

    let outcome: SteerAckOutcome;
    try {
      outcome = await ackPromise;
    } finally {
      clearTimeout(ackTimer);
      steerInvocation.ackNotifiers.delete(onAckSignal);
    }

    if (outcome.kind === 'error') {
      throw outcome.error;
    }

    if (sentContextHash !== null) {
      entry.deliveredAdditionalContextHash = sentContextHash;
    }
  }

  async respondApproval(input: Parameters<ExecutionPort['respondApproval']>[0]): Promise<'confirmed' | 'uncertain'> {
    await this.ready();
    const live = this.liveRequest(input.request);
    if (live.response.kind !== 'approval') {
      throw new RejectedInputError('This native request is not an approval');
    }
    const optionId = input.decision === 'approve' ? live.response.allowOptionId : live.response.rejectOptionId;
    const confirmed = await this.respondToServerRequest(live, {
      outcome: { outcome: 'selected', optionId },
    });
    return confirmed ? 'confirmed' : 'uncertain';
  }

  async reply(input: { request: PendingRequest; text: string }): Promise<void> {
    await this.ready();
    const live = this.liveRequest(input.request);
    if (live.response.kind !== 'question') {
      throw new RejectedInputError('Only native questions can receive ordinary replies');
    }
    const content = buildElicitationResponseContent(live.response.questions, input.text);
    const confirmed = await this.respondToServerRequest(live, {
      action: 'accept',
      content,
    });
    if (!confirmed) {
      throw new UncertainOperationError('agy question response has no progress confirmation');
    }
  }

  async interrupt(input: { threadId: string; turnId: string }): Promise<void> {
    await this.ready();
    const activeTurnId = this.activeTurns.get(input.threadId);
    if (activeTurnId && activeTurnId !== input.turnId) return;
    await this.write({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: input.threadId },
    });
  }

  async releaseThread(threadId: string): Promise<void> {
    let current = this.sessions.get(threadId);
    if (!current) return;
    while (current.load.kind === 'pending') {
      await current.load.request.catch(() => undefined);
      current = this.sessions.get(threadId);
      if (!current) return;
    }

    const hasActive = current.activeTurn !== null || this.activeTurns.has(threadId);
    if (hasActive && this.transport && !this.failure && !this.closed) {
      await this.write({
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: threadId },
      }).catch(() => undefined);
    }
    if (current.load.kind === 'ready' && this.transport && !this.failure && !this.closed) {
      try {
        await this.rpc('session/close', { sessionId: threadId });
      } catch (error) {
        const gone = isSessionNotFoundError(error)
          || !this.transport
          || Boolean(this.failure)
          || this.closed;
        if (!gone) throw error;
      }
    }
    if (this.sessions.get(threadId) !== current) return;
    if (current.mcpToken) {
      this.mcpBridge.revokeSession(current.mcpToken);
      current.mcpToken = null;
    }
    this.activeTurns.delete(threadId);
    current.activeTurn = null;
    this.clearRequestsForSession(threadId, false);
    this.replayCollectors.delete(threadId);
    this.sessions.delete(threadId);
  }

  recover(): Promise<void> {
    if (this.closed) return Promise.reject(new UncertainOperationError('agy connection closed'));
    if (this.recovery) return this.recovery;
    if (!this.failure) return this.ready();

    const operation = (async () => {
      await this.transportClosed;
      if (this.closed) throw new UncertainOperationError('agy connection closed');
      this.observationReset?.();
      this.mcpBridge.revokeAll();
      this.activeTurns.clear();
      for (const entry of this.sessions.values()) {
        entry.load = { kind: 'unloaded' };
        entry.activeTurn = null;
        entry.mcpToken = null;
        entry.deliveredAdditionalContextHash = null;
      }
      this.transport = undefined;
      this.initialized = undefined;
      this.failure = undefined;
      await this.ready();
    })();

    this.recovery = operation.finally(() => {
      this.recovery = undefined;
    });
    return this.recovery;
  }

  async summarizeTitle(input: { taskId: string; cwd: string; text: string; signal?: AbortSignal }): Promise<string> {
    if (this.closed) throw new Error('agy backend is closed for title summary');
    input.signal?.throwIfAborted();
    const resolved = resolveTitleProfile(this.options.titleModel ?? defaultTitleModel);
    return await this.titleRunner({
      taskId: input.taskId,
      cwd: input.cwd,
      text: input.text,
      model: resolved.fullModelSlug,
      effort: resolved.effort,
      timeoutMs: this.options.titleTimeoutMs ?? defaultTitleTimeoutMs,
      signal: input.signal,
    });
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.retryAbort.abort(new UncertainOperationError('agy connection closed'));
    this.closing = (async () => {
      const sessionIds = [...this.sessions.keys()];
      try {
        for (const sessionId of sessionIds) {
          await this.releaseThread(sessionId).catch(() => undefined);
        }
      } finally {
        this.closed = true;
        this.fail(new UncertainOperationError('agy connection closed'));
        await Promise.allSettled([this.transportClosed, this.mcpBridge.close()]);
      }
    })();
    return this.closing;
  }

  private ready(): Promise<void> {
    if (this.closed) return Promise.reject(new UncertainOperationError('agy connection closed'));
    if (this.failure) return Promise.reject(this.failure);
    const epoch = this.epoch;
    this.initialized ??= this.connect().catch(error => {
      const failure = error instanceof Error ? error : new Error(String(error));
      if (this.epoch === epoch) this.fail(failure);
      throw failure;
    });
    return this.initialized;
  }

  private async connect(): Promise<void> {
    const epoch = this.epoch;
    const transport = await this.transportFactory({
      message: line => {
        if (this.epoch !== epoch || this.failure) return;
        try {
          this.receive(rpcMessageSchema.parse(JSON.parse(line)));
        } catch (error) {
          this.fail(new UncertainOperationError(`Invalid agy ACP protocol message: ${errorMessage(error)}`));
        }
      },
      error: error => {
        if (this.epoch === epoch) {
          this.fail(error instanceof UncertainOperationError ? error : new UncertainOperationError(error.message));
        }
      },
    });

    if (this.epoch !== epoch || this.failure || this.closed) {
      await transport.close().catch(() => undefined);
      throw this.failure ?? new UncertainOperationError('agy connection closed while connecting');
    }

    this.transport = transport;
    const rawInit = await this.rpc('initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: 'agent_loop', version: '0.1.0' },
    });
    const parsedInit = initializeResultSchema.safeParse(rawInit);
    this.midTurnSteerSupported = supportsConcurrentPromptVersion(parsedInit.success ? parsedInit.data.agentInfo?.version : undefined);
  }

  private fail(error: Error): void {
    if (this.failure) return;
    this.failure = error;
    this.retryAbort.abort(error);
    this.retryAbort = new AbortController();
    for (const call of this.calls.values()) {
      if (call.timer) clearTimeout(call.timer);
      call.reject(error);
    }
    this.calls.clear();
    for (const live of this.requests.values()) {
      for (const settle of live.waiters) settle(false);
    }
    this.requests.clear();
    this.seenRequestIds.clear();
    this.replayCollectors.clear();
    this.activeTurns.clear();
    this.mcpBridge.revokeAll();
    for (const entry of this.sessions.values()) {
      if (entry.activeTurn) {
        for (const inv of entry.activeTurn.activePrompts.values()) {
          for (const notify of inv.ackNotifiers) notify(error);
          inv.ackNotifiers.clear();
        }
        entry.activeTurn.activePrompts.clear();
        entry.activeTurn.turnSettled = true;
        entry.activeTurn = null;
      }
      entry.load = { kind: 'unloaded' };
      entry.mcpToken = null;
      entry.deliveredAdditionalContextHash = null;
    }
    this.epoch = randomUUID();
    const transport = this.transport;
    this.transport = undefined;
    this.transportClosed = transport ? transport.close().then(() => undefined, () => undefined) : Promise.resolve();
  }

  private async write(message: unknown): Promise<void> {
    if (this.failure) throw this.failure;
    if (!this.transport) throw new UncertainOperationError('agy is not connected');
    try {
      await this.transport.send(JSON.stringify(message));
    } catch (error) {
      const failure = new UncertainOperationError(`agy transport write failed: ${errorMessage(error)}`);
      this.fail(failure);
      throw failure;
    }
  }

  private rpc(
    method: string,
    params: unknown,
    options: { timeoutMs?: number | null } = {},
  ): Promise<unknown> {
    if (this.failure) return Promise.reject(this.failure);
    const id = ++this.sequence;
    const timeoutMs = options.timeoutMs === undefined ? this.options.requestTimeoutMs : options.timeoutMs;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs === null
        ? null
        : setTimeout(() => {
            const call = this.calls.get(id);
            if (!call) return;
            this.calls.delete(id);
            reject(new RpcTimeoutError(`agy ${method} timed out after ${timeoutMs}ms; reconcile before retrying`));
          }, timeoutMs);
      this.calls.set(id, { method, resolve, reject, timer });
      void this.write({ jsonrpc: '2.0', id, method, params }).catch(error => {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private receive(message: z.infer<typeof rpcMessageSchema>): void {
    if (message.method !== undefined) {
      if (message.id !== undefined) {
        this.handleServerRequest(message.id, message.method, message.params);
      } else if (message.method === 'session/update') {
        this.handleSessionUpdate(message.params);
      }
      return;
    }

    if (message.id === undefined) throw new Error('ACP response lacks request ID');
    const call = this.calls.get(message.id);
    if (!call) return;
    if (call.timer) clearTimeout(call.timer);
    this.calls.delete(message.id);
    if (message.error) {
      call.reject(new RpcError(message.error.code, `${call.method}: ${message.error.message}`));
    } else {
      call.resolve(message.result);
    }
  }

  private handleSessionUpdate(params: unknown): void {
    const parsed = sessionUpdateParamsSchema.safeParse(params);
    if (!parsed.success) return;
    const { sessionId, update } = parsed.data;

    const collector = this.replayCollectors.get(sessionId);
    if (collector) {
      collector.push(update as ReplayedUpdate);
      return;
    }

    const entry = this.sessions.get(sessionId);
    const activeTurn = entry?.activeTurn;
    if (!entry || !activeTurn || activeTurn.connectionEpoch !== this.epoch) return;

    this.markTurnServerActivity(entry, activeTurn);
    this.confirmRespondedRequests(sessionId);

    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = extractUpdateText(update);
        if (!text) return;
        const isSegmentStart = activeTurn.currentText.length === 0;
        activeTurn.currentText += text;
        const itemId = `${activeTurn.turnId}:msg:${activeTurn.segmentIndex}`;
        const createdAt = Date.now();
        if (isSegmentStart) {
          this.emitEvent({
            threadId: sessionId,
            turnId: activeTurn.turnId,
            itemId,
            kind: 'agent_start',
            label: 'Agent',
            text: '',
            createdAt,
          });
        }
        this.emitEvent({
          threadId: sessionId,
          turnId: activeTurn.turnId,
          itemId,
          kind: 'agent_delta',
          label: 'Agent',
          text,
          createdAt,
        });
        return;
      }
      case 'plan': {
        this.maybeEmitPlanUpdate(sessionId, activeTurn, update);
        return;
      }
      case 'tool_call': {
        activeTurn.hadToolActivity = true;
        this.flushAssistantSegment(entry, activeTurn, false);
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : `${activeTurn.turnId}:tool:${activeTurn.segmentIndex}`;
        const rawInputObj = parseRawInputObject(update.rawInput);
        if (typeof update.toolCallId === 'string' && update.toolCallId && isPlanToolCallUpdate(update, rawInputObj, activeTurn.planToolCallIds)) {
          activeTurn.planToolCallIds.add(update.toolCallId);
        }
        const label = mapToolEventLabel(update);
        const text = mapToolEventText(update);
        this.emitEvent({
          threadId: sessionId,
          turnId: activeTurn.turnId,
          itemId: toolCallId,
          kind: 'tool_start',
          label,
          text,
          createdAt: Date.now(),
        });
        if (isTerminalToolStatus(update.status)) {
          this.emitEvent({
            threadId: sessionId,
            turnId: activeTurn.turnId,
            itemId: toolCallId,
            kind: 'tool_end',
            label,
            text,
            createdAt: Date.now(),
          });
        }
        this.maybeEmitPlanUpdate(sessionId, activeTurn, update);
        return;
      }
      case 'tool_call_update': {
        const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : null;
        const rawInputObj = parseRawInputObject(update.rawInput);
        if (toolCallId && isPlanToolCallUpdate(update, rawInputObj, activeTurn.planToolCallIds)) {
          activeTurn.planToolCallIds.add(toolCallId);
        }
        if (toolCallId && isTerminalToolStatus(update.status)) {
          this.emitEvent({
            threadId: sessionId,
            turnId: activeTurn.turnId,
            itemId: toolCallId,
            kind: 'tool_end',
            label: mapToolEventLabel(update),
            text: mapToolEventText(update),
            createdAt: Date.now(),
          });
        }
        this.maybeEmitPlanUpdate(sessionId, activeTurn, update);
        return;
      }
      default:
        return;
    }
  }

  private handleServerRequest(rpcId: RpcId, method: string, payload: unknown): void {
    const id = this.requestKey(rpcId);
    if (this.seenRequestIds.has(id)) return;
    this.seenRequestIds.add(id);

    if (method === 'session/request_permission') {
      const params = permissionRequestParamsSchema.parse(payload);
      const allowOption = params.options.find(option => option.kind === 'allow_once')
        ?? params.options.find(option => option.kind === 'allow_always')
        ?? params.options.find(option => option.optionId === 'allow')
        ?? params.options[0]!;
      const rejectOption = params.options.find(option => option.kind === 'reject_once')
        ?? params.options.find(option => option.kind === 'reject_always')
        ?? params.options.find(option => option.optionId === 'deny')
        ?? params.options.find(option => option.optionId !== allowOption.optionId)
        ?? allowOption;

      const entry = this.sessions.get(params.sessionId);
      const activeTurn = entry?.activeTurn;
      if (entry && activeTurn && activeTurn.connectionEpoch === this.epoch) {
        this.markTurnServerActivity(entry, activeTurn);
      }

      const toolName = params.toolCall.name ?? '';
      if (entry?.readOnly) {
        const epoch = this.epoch;
        void this.write({
          jsonrpc: '2.0',
          id: rpcId,
          result: { outcome: { outcome: 'selected', optionId: rejectOption.optionId } },
        }).catch(error => {
          if (epoch === this.epoch) this.fail(error instanceof Error ? error : new Error(String(error)));
        });
        return;
      }
      if (this.mcpBridge.isOwnMcpPermissionRequest(params.toolCall)) {
        const epoch = this.epoch;
        void this.write({
          jsonrpc: '2.0',
          id: rpcId,
          result: { outcome: { outcome: 'selected', optionId: allowOption.optionId } },
        }).catch(error => {
          if (epoch === this.epoch) this.fail(error instanceof Error ? error : new Error(String(error)));
        });
        return;
      }
      if (entry?.workspaceAccess === 'read-only') {
        const epoch = this.epoch;
        void this.write({
          jsonrpc: '2.0',
          id: rpcId,
          result: { outcome: { outcome: 'selected', optionId: rejectOption.optionId } },
        }).catch(error => {
          if (epoch === this.epoch) this.fail(error instanceof Error ? error : new Error(String(error)));
        });
        return;
      }
      const unrestrictedBypass = isUnrestrictedAgyMode({
        permissionMode: this.permissionMode,
        sandbox: this.options.sandbox,
      });
      if (unrestrictedBypass) {
        const selectedAllowOption = params.options.find(option => option.kind === 'allow_always') ?? allowOption;
        const epoch = this.epoch;
        void this.write({
          jsonrpc: '2.0',
          id: rpcId,
          result: { outcome: { outcome: 'selected', optionId: selectedAllowOption.optionId } },
        }).catch(error => {
          if (epoch === this.epoch) this.fail(error instanceof Error ? error : new Error(String(error)));
        });
        return;
      }

      this.confirmRespondedRequests(params.sessionId);

      const activeTurnId = activeTurn?.turnId ?? this.activeTurns.get(params.sessionId) ?? '';
      const prompt = [
        toolName || 'tool',
        params.toolCall.kind,
        params.toolCall.toolCallId ? `Item ${params.toolCall.toolCallId}` : null,
        params.toolCall.title,
        'Use the approval action to approve or reject this request.',
      ].filter(Boolean).join('\n');

      const request: PendingRequest = {
        id,
        isBlocking: true,
        connectionEpoch: this.epoch,
        threadId: params.sessionId,
        turnId: activeTurnId,
        kind: 'approval',
        method,
        payload,
        prompt,
      };
      this.requests.set(id, {
        rpcId,
        request,
        responseSent: false,
        waiters: new Set(),
        response: {
          kind: 'approval',
          toolCallId: params.toolCall.toolCallId ?? null,
          allowOptionId: allowOption.optionId,
          rejectOptionId: rejectOption.optionId,
        },
      });
      return;
    }

    if (method === 'elicitation/create') {
      const params = elicitationRequestParamsSchema.parse(payload);
      const questions = parseElicitationQuestions(params.requestedSchema);
      const entry = this.sessions.get(params.sessionId);
      const activeTurn = entry?.activeTurn;
      if (entry && activeTurn && activeTurn.connectionEpoch === this.epoch) {
        this.markTurnServerActivity(entry, activeTurn);
      }
      this.confirmRespondedRequests(params.sessionId);

      const activeTurnId = activeTurn?.turnId ?? this.activeTurns.get(params.sessionId) ?? '';
      const request: PendingRequest = {
        id,
        isBlocking: true,
        connectionEpoch: this.epoch,
        threadId: params.sessionId,
        turnId: activeTurnId,
        kind: questions.length > 0 ? 'question' : 'unsupported',
        method,
        payload,
        prompt: formatElicitationPrompt(params.message, questions),
      };
      this.requests.set(id, {
        rpcId,
        request,
        responseSent: false,
        waiters: new Set(),
        response: questions.length > 0
          ? { kind: 'question', toolCallId: params.toolCallId ?? null, questions }
          : { kind: 'unsupported' },
      });
      return;
    }

    const scoped = z.object({ sessionId: z.string() }).safeParse(payload);
    if (!scoped.success) {
      throw new Error(`Unsupported unscoped agy server request ${method}`);
    }
    const scopedEntry = this.sessions.get(scoped.data.sessionId);
    const scopedTurn = scopedEntry?.activeTurn;
    if (scopedEntry && scopedTurn && scopedTurn.connectionEpoch === this.epoch) {
      this.markTurnServerActivity(scopedEntry, scopedTurn);
    }
    const activeTurnId = this.activeTurns.get(scoped.data.sessionId) ?? '';
    const request: PendingRequest = {
      id,
      isBlocking: true,
      connectionEpoch: this.epoch,
      threadId: scoped.data.sessionId,
      turnId: activeTurnId,
      kind: 'unsupported',
      method,
      payload,
      prompt: `Unsupported agy request ${method}. Pause this task and inspect the request.`,
    };
    this.requests.set(id, {
      rpcId,
      request,
      responseSent: false,
      waiters: new Set(),
      response: { kind: 'unsupported' },
    });
  }

  private async attachSession(
    threadId: string,
    mode: 'load' | 'resume',
    overrides: {
      instructions?: string;
      model?: string;
      reasoningEffort?: ReasoningEffort;
      taskId?: string;
      role?: ProjectRole;
      cwd?: string;
    },
  ): Promise<ExecutionSnapshot | null> {
    await this.ready();
    let existing = this.sessions.get(threadId);
    while (existing?.load.kind === 'pending') {
      await existing.load.request;
      existing = this.sessions.get(threadId);
    }

    const current = this.sessions.get(threadId);
    if (
      current
      && current.load.kind === 'ready'
      && this.matchesRequestedConfig(current, overrides.instructions, overrides.model, overrides.reasoningEffort)
      && (overrides.role === undefined || current.role === overrides.role)
      && (overrides.cwd === undefined || current.cwd === overrides.cwd)
    ) {
      if (overrides.taskId !== undefined && current.taskId !== overrides.taskId) {
        current.taskId = overrides.taskId;
        if (current.mcpToken) this.mcpBridge.bindSession(current.mcpToken, threadId, overrides.taskId);
      }
      if (mode === 'resume') return current.lastSnapshot;
      if (current.lastSnapshot !== null) {
        return {
          ...current.lastSnapshot,
          requests: [...current.lastSnapshot.requests],
          seenInputIds: [...current.seenInputIds],
          outputs: [...current.outputs.values()],
        };
      }
    }

    const instructions = overrides.instructions ?? current?.instructions;
    const model = overrides.model ?? current?.model;
    const reasoningEffort = overrides.reasoningEffort ?? current?.reasoningEffort;
    const taskId = overrides.taskId ?? current?.taskId;
    const role = overrides.role ?? current?.role;
    if (model !== undefined) {
      resolveRequestedProfile(model, reasoningEffort);
    }

    const cwd = overrides.cwd ?? current?.cwd ?? this.options.anchorCwd;
    const epoch = this.epoch;
    const signal = this.retryAbort.signal;
    const entry: SessionEntry = current ?? {
      sessionId: threadId,
      cwd,
      taskId,
      role,
      instructions,
      model,
      reasoningEffort,
      mcpToken: null,
      load: { kind: 'unloaded' },
      untouched: false,
      activeTurn: null,
      lastSnapshot: null,
      deliveredAdditionalContextHash: null,
      seenInputIds: new Set(),
      outputs: new Map(),
    };
    entry.cwd = cwd;
    entry.taskId = taskId;
    entry.role = role;
    this.sessions.set(threadId, entry);

    let reconciledSnapshot: ExecutionSnapshot | null = null;
    const readOnly = entry.readOnly === true;
    const workspaceReadOnly = readOnly || entry.workspaceAccess === 'read-only';
    const operation = (async () => {
      const method = mode === 'load' ? 'session/load' : 'session/resume';
      let attachedMcpToken: string | null = null;
      let attachedCompleted = false;
      let attachedReplay: ReplayedUpdate[] | null = null;

      for (let attempt = 0; attempt <= this.transientRetryDelaysMs.length; attempt++) {
        if (this.sessions.get(threadId) !== entry || epoch !== this.epoch || this.failure || this.closed || this.closing) {
          const failure = this.failure ?? new UncertainOperationError(`agy connection changed during ${method}`);
          if (this.sessions.get(threadId) === entry) {
            entry.load = { kind: 'failed', error: failure };
          }
          throw failure;
        }

        const mcp = readOnly ? null : await this.mcpBridge.issueSessionServer({
          threadId,
          ...(taskId !== undefined ? { taskId } : {}),
          ...(role !== undefined ? { role } : {}),
          connectionEpoch: epoch,
        });
        const replay: ReplayedUpdate[] | null = mode === 'load' ? [] : null;
        if (replay) this.replayCollectors.set(threadId, replay);
        let attached = false;

        try {
          const result = sessionOpenResultSchema.parse(await this.rpc(method, {
            sessionId: threadId,
            cwd,
            mcpServers: mcp ? [mcp.config] : [],
            _meta: { antigravity: { systemPrompt: { append: instructions ?? '' } } },
          }));
          attached = true;
          if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
            throw this.failure ?? new UncertainOperationError(`agy connection changed during ${method}`);
          }
          await this.applyAndVerifyConfig(threadId, result.configOptions, model, reasoningEffort, workspaceReadOnly);
          if (epoch !== this.epoch || this.failure || this.closed || this.closing) {
            throw this.failure ?? new UncertainOperationError(`agy connection changed during ${method}`);
          }
          attachedMcpToken = mcp ? mcp.token : null;
          attachedReplay = replay;
          attachedCompleted = true;
          break;
        } catch (error) {
          if (replay && this.replayCollectors.get(threadId) === replay) {
            this.replayCollectors.delete(threadId);
          }
          if (mcp) this.mcpBridge.revokeSession(mcp.token);
          const failure = error instanceof Error ? error : new Error(String(error));
          const canRetry = attempt < this.transientRetryDelaysMs.length
            && isTransientAgyError(error)
            && !(error instanceof UncertainOperationError)
            && this.sessions.get(threadId) === entry
            && epoch === this.epoch
            && !this.failure
            && !this.closed
            && !this.closing;
          if (attached) {
            const closedCleanly = await this.closeSessionCleanly(threadId, epoch);
            if (canRetry && !closedCleanly) {
              const closeFailure = this.failure
                ?? new UncertainOperationError(
                  `Failed to close agy session ${threadId} before retry after error: ${errorMessage(failure)}`,
                  { cause: failure },
                );
              if (this.sessions.get(threadId) === entry) {
                entry.load = { kind: 'failed', error: closeFailure };
              }
              throw closeFailure;
            }
          }
          if (!canRetry) {
            if (this.sessions.get(threadId) === entry) {
              entry.load = { kind: 'failed', error: failure };
            }
            throw failure;
          }
          await this.waitRetryDelay(this.transientRetryDelaysMs[attempt]!, epoch, signal);
          if (this.sessions.get(threadId) !== entry || epoch !== this.epoch || this.failure || this.closed || this.closing) {
            const abortFailure = this.failure ?? new UncertainOperationError(`agy connection changed during ${method} retry`);
            if (this.sessions.get(threadId) === entry) {
              entry.load = { kind: 'failed', error: abortFailure };
            }
            throw abortFailure;
          }
        } finally {
          if (replay && this.replayCollectors.get(threadId) === replay) {
            this.replayCollectors.delete(threadId);
          }
        }
      }

      if (!attachedCompleted) {
        const failure = new UncertainOperationError(`agy ${method} did not complete attachment`);
        if (this.sessions.get(threadId) === entry) {
          entry.load = { kind: 'failed', error: failure };
        }
        throw failure;
      }

      const previousToken = entry.mcpToken;
      if (previousToken && previousToken !== attachedMcpToken) {
        this.mcpBridge.revokeSession(previousToken);
      }
      entry.mcpToken = attachedMcpToken;
      entry.instructions = instructions;
      entry.model = model;
      entry.reasoningEffort = reasoningEffort;
      entry.load = { kind: 'ready' };

      if (attachedReplay) {
        const reconciled = reconcileReplayedUpdates(threadId, attachedReplay);
        for (const id of reconciled.snapshot.seenInputIds) entry.seenInputIds.add(id);
        for (const output of reconciled.outputs) entry.outputs.set(output.id, output);
        entry.untouched = reconciled.snapshot.status === 'idle' && reconciled.snapshot.turnId === null;
        reconciledSnapshot = {
          ...reconciled.snapshot,
          seenInputIds: [...entry.seenInputIds],
          outputs: [...entry.outputs.values()],
        };
        entry.lastSnapshot = reconciledSnapshot;
        if (reconciled.latestPlan) {
          const { turnId, plan } = reconciled.latestPlan;
          this.emitEvent({
            threadId,
            turnId,
            itemId: PLAN_EVENT_ITEM_ID,
            kind: 'plan_update',
            label: planEventLabel(plan),
            text: serializeExecutionPlan(plan),
            createdAt: plan.updatedAt,
          });
        }
      }
    })();

    entry.load = { kind: 'pending', request: operation };
    await operation;
    return reconciledSnapshot;
  }

  private async closeSessionCleanly(sessionId: string, epoch: string): Promise<boolean> {
    if (epoch !== this.epoch || this.failure || this.closed || !this.transport) return false;
    try {
      await this.rpc('session/close', { sessionId });
      return epoch === this.epoch && !this.failure && !this.closed;
    } catch (closeError) {
      return isSessionNotFoundError(closeError) && epoch === this.epoch && !this.failure && !this.closed;
    }
  }

  private async waitRetryDelay(ms: number, epoch: string, signal: AbortSignal): Promise<void> {
    if (epoch !== this.epoch || this.failure || this.closed || this.closing || signal.aborted) return;
    await this.sleep(ms, signal);
  }

  private async applyAndVerifyConfig(
    sessionId: string,
    initialConfigOptions: ConfigOption[] | undefined,
    model: string | undefined,
    reasoningEffort: ReasoningEffort | undefined,
    readOnly = false,
  ): Promise<void> {
    let configOptions = initialConfigOptions ?? [];

    if (model !== undefined || reasoningEffort !== undefined) {
      const modelOption = configOptions.find(option => option.id === 'model');
      if (!modelOption) {
        throw new AgyModelCatalogUnavailableError('agy session did not advertise a model config option');
      }
      if (!modelOption.options || modelOption.options.length === 0) {
        throw new AgyModelCatalogUnavailableError('agy session advertised an empty model catalog');
      }
      const targetModel = model ?? modelOption.currentValue;
      if (!targetModel) {
        throw new AgyModelCatalogUnavailableError('agy session did not advertise a current model value');
      }
      const resolved = resolveRequestedProfile(targetModel, reasoningEffort);
      const matchedModel = modelOption.options.find(
        option => option.value === resolved.family || option.value === resolved.fullModelSlug,
      );
      if (!matchedModel) {
        const offered = modelOption.options.map(option => option.value).join(', ');
        throw new InvalidExecutionProfileError(
          `agy model "${resolved.family}" is not offered by this session (offered: ${offered})`,
        );
      }

      let afterModel: z.infer<typeof setConfigOptionResultSchema>;
      try {
        afterModel = setConfigOptionResultSchema.parse(await this.rpc('session/set_config_option', {
          sessionId,
          configId: 'model',
          value: matchedModel.value,
        }));
      } catch (error) {
        if (error instanceof RpcError && !isSessionNotFoundError(error) && !isTransientAgyError(error)) {
          throw new InvalidExecutionProfileError(error.message);
        }
        throw error;
      }
      configOptions = afterModel.configOptions ?? configOptions;
      const updatedModelOption = configOptions.find(option => option.id === 'model');
      if (updatedModelOption && updatedModelOption.currentValue !== matchedModel.value) {
        throw new InvalidExecutionProfileError(
          `agy failed to apply model "${matchedModel.value}" (currentValue: "${updatedModelOption.currentValue ?? ''}")`,
        );
      }

      const thoughtOption = configOptions.find(option => option.id === 'thought_level');
      if (!thoughtOption) {
        if (resolved.effort !== null) {
          throw new InvalidExecutionProfileError(
            `agy model "${matchedModel.value}" does not offer thought_level; reasoningEffort must be "default", got "${resolved.effort}"`,
          );
        }
      } else {
        const offeredEfforts = (thoughtOption.options ?? []).map(option => option.value);
        if (resolved.effort === null || !offeredEfforts.includes(resolved.effort)) {
          throw new InvalidExecutionProfileError(
            `agy model "${matchedModel.value}" requires reasoningEffort in [${offeredEfforts.join(', ') || 'none'}], got "${resolved.effort ?? 'default'}"`,
          );
        }
        let afterEffort: z.infer<typeof setConfigOptionResultSchema>;
        try {
          afterEffort = setConfigOptionResultSchema.parse(await this.rpc('session/set_config_option', {
            sessionId,
            configId: 'thought_level',
            value: resolved.effort,
          }));
        } catch (error) {
          if (error instanceof RpcError && !isSessionNotFoundError(error) && !isTransientAgyError(error)) {
            throw new InvalidExecutionProfileError(error.message);
          }
          throw error;
        }
        configOptions = afterEffort.configOptions ?? configOptions;
        const confirmedThought = configOptions.find(option => option.id === 'thought_level');
        if (!confirmedThought || confirmedThought.currentValue !== resolved.effort) {
          throw new InvalidExecutionProfileError(
            `agy failed to apply thought_level "${resolved.effort}" for model "${matchedModel.value}" (currentValue: "${confirmedThought?.currentValue ?? ''}")`,
          );
        }
      }
    }

    if (this.permissionMode !== 'bypass') {
      await this.rpc('session/set_mode', { sessionId, modeId: readOnly ? 'default' : this.permissionMode });
    }
  }

  private matchesRequestedConfig(
    entry: SessionEntry,
    instructions: string | undefined,
    model: string | undefined,
    reasoningEffort: ReasoningEffort | undefined,
  ): boolean {
    return (instructions === undefined || instructions === entry.instructions)
      && (model === undefined || model === entry.model)
      && (reasoningEffort === undefined || reasoningEffort === entry.reasoningEffort);
  }

  private flushAssistantSegment(entry: SessionEntry, activeTurn: ActiveTurnState, isFinalAnswer: boolean): void {
    const text = activeTurn.currentText;
    if (!text) return;
    const itemId = `${activeTurn.turnId}:msg:${activeTurn.segmentIndex}`;
    activeTurn.segmentIndex += 1;
    activeTurn.currentText = '';
    const outputId = `${entry.sessionId}:${activeTurn.turnId}:${itemId}`;
    entry.outputs.set(outputId, {
      id: outputId,
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      phase: isFinalAnswer ? 'final' : 'progress',
      text,
    });
    this.emitEvent({
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      itemId,
      kind: 'agent_message',
      label: isFinalAnswer ? '最终回答' : 'Agent',
      ...(isFinalAnswer ? { isFinalAnswer: true } : {}),
      text,
      createdAt: Date.now(),
    });
  }

  private finalizePromptSuccess(
    entry: SessionEntry,
    activeTurn: ActiveTurnState,
    invocation: PromptInvocation,
    rawResult: unknown,
  ): Error | null {
    if (invocation.settled || activeTurn.turnSettled) return null;
    invocation.settled = true;
    activeTurn.activePrompts.delete(invocation.seq);

    const parsed = promptResultSchema.safeParse(rawResult);
    const stopReason = parsed.success ? parsed.data.stopReason : undefined;
    if (stopReason === 'cancelled') activeTurn.hadCancelledStopReason = true;
    else activeTurn.hadNormalStopReason = true;

    if (entry.activeTurn !== activeTurn) return null;

    // When a newer overlapping steer prompt is still in flight on this session,
    // an earlier prompt returning stopReason="end_turn" signals mid-turn handover
    // rather than logical turn completion. Flush any partial text as progress,
    // confirm remaining steer acks, and keep the active turn alive until the last
    // overlapping prompt settles.
    if (activeTurn.activePrompts.size > 0) {
      for (const id of invocation.deliveryIds) entry.seenInputIds.add(id);
      this.ensureTurnStarted(entry, activeTurn);
      this.flushAssistantSegment(entry, activeTurn, false);
      this.confirmRespondedRequests(entry.sessionId);
      this.notifyAck(activeTurn);
      return null;
    }

    const status: 'completed' | 'interrupted' = stopReason === 'cancelled' || (activeTurn.hadCancelledStopReason && !activeTurn.hadNormalStopReason)
      ? 'interrupted'
      : 'completed';

    if (status === 'completed') {
      const providerErr = detectProviderRuntimeError(activeTurn.currentText, {
        hadToolActivity: activeTurn.hadToolActivity,
      });
      if (providerErr) {
        const err = new Error(`上游代理配额耗尽（${providerErr.code}）：${providerErr.message}`);
        this.finalizeTurnFailure(entry, activeTurn, err, { unloadSession: false });
        return err;
      }
    }

    activeTurn.turnSettled = true;
    this.ensureTurnStarted(entry, activeTurn);
    this.flushAssistantSegment(entry, activeTurn, status === 'completed');
    for (const id of activeTurn.deliveryIds) entry.seenInputIds.add(id);

    this.confirmRespondedRequests(entry.sessionId);
    this.clearRequestsForTurn(entry.sessionId, activeTurn.turnId, false);
    entry.activeTurn = null;
    if (this.activeTurns.get(entry.sessionId) === activeTurn.turnId) {
      this.activeTurns.delete(entry.sessionId);
    }

    entry.lastSnapshot = {
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      status,
      requests: [],
      seenInputIds: [...entry.seenInputIds],
      outputs: [...entry.outputs.values()],
      error: null,
    };

    this.emitEvent({
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      itemId: null,
      kind: 'turn_end',
      label: '本轮结束',
      text: status,
      createdAt: Date.now(),
    });
    return null;
  }

  private finalizePromptFailure(
    entry: SessionEntry,
    activeTurn: ActiveTurnState,
    invocation: PromptInvocation,
    error: Error,
    options: { unloadSession?: boolean } = {},
  ): void {
    if (invocation.settled) return;
    invocation.settled = true;
    activeTurn.activePrompts.delete(invocation.seq);
    if (
      invocation.additionalContextHash !== null
      && entry.deliveredAdditionalContextHash === invocation.additionalContextHash
    ) {
      entry.deliveredAdditionalContextHash = null;
    }

    if (activeTurn.turnSettled) return;
    if (activeTurn.connectionEpoch !== this.epoch || this.failure || this.closed) {
      return;
    }

    // If another overlapping prompt is still active on this turn, keep the turn alive
    // until all remaining in-flight prompts settle.
    if (activeTurn.activePrompts.size > 0 && entry.activeTurn === activeTurn) {
      return;
    }

    this.finalizeTurnFailure(entry, activeTurn, error, options);
  }

  private finalizeTurnFailure(
    entry: SessionEntry,
    activeTurn: ActiveTurnState,
    error: Error,
    options: { unloadSession?: boolean } = {},
  ): void {
    if (activeTurn.turnSettled) return;
    activeTurn.turnSettled = true;
    activeTurn.activePrompts.clear();

    const message = sanitizeSecretText(error.message);
    if (activeTurn.connectionEpoch !== this.epoch || this.failure || this.closed) {
      return;
    }

    this.ensureTurnStarted(entry, activeTurn);

    // Per-session failure (e.g. -32002 Session not found after per-session worker crash):
    // isolate strictly to this session without disturbing the ACP router or sibling sessions.
    if (
      activeTurn.additionalContextHash !== null
      && entry.deliveredAdditionalContextHash === activeTurn.additionalContextHash
    ) {
      entry.deliveredAdditionalContextHash = null;
    }
    if (entry.activeTurn === activeTurn) {
      this.flushAssistantSegment(entry, activeTurn, false);
      entry.activeTurn = null;
    }
    if (this.activeTurns.get(entry.sessionId) === activeTurn.turnId) {
      this.activeTurns.delete(entry.sessionId);
    }
    this.clearRequestsForTurn(entry.sessionId, activeTurn.turnId, false);
    if (options.unloadSession !== false) {
      entry.load = { kind: 'unloaded' };
    }
    entry.lastSnapshot = {
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      status: 'failed',
      requests: [],
      seenInputIds: [...entry.seenInputIds],
      outputs: [...entry.outputs.values()],
      error: message,
    };

    this.emitEvent({
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      itemId: null,
      kind: 'error',
      label: '执行错误',
      text: message,
      createdAt: Date.now(),
    });
    this.emitEvent({
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      itemId: null,
      kind: 'turn_end',
      label: '本轮结束',
      text: `failed\n${message}`,
      createdAt: Date.now(),
    });
  }

  private async handleMcpToolCall(call: AgyMcpToolCallInput): Promise<unknown> {
    if (this.closed || this.failure || call.connectionEpoch !== this.epoch) {
      throw new Error('Request belongs to a stale or closed connection epoch');
    }
    if (!call.threadId) {
      throw new Error('Request belongs to an unbound session');
    }
    const activeTurnId = this.activeTurns.get(call.threadId);
    if (!activeTurnId) {
      throw new Error('Request belongs to an inactive turn');
    }
    if (!this.isActiveTurn({ threadId: call.threadId, turnId: activeTurnId, connectionEpoch: this.epoch })) {
      throw new Error('Request belongs to an inactive turn');
    }

    if (!this.projectHandler) throw new Error('Project coordination is unavailable');
    const schema = call.role === 'worker' ? workerToolCallSchema : coordinatorToolCallSchema;
    const command = schema.parse({ tool: call.tool, arguments: call.arguments });
    const request: ProjectRequest = {
      threadId: call.threadId,
      turnId: activeTurnId,
      callId: call.callId,
      call: command,
      connectionEpoch: this.epoch,
    };
    return await this.projectHandler(request);
  }

  private liveRequest(request: PendingRequest): LiveRequest {
    const live = this.requests.get(request.id);
    if (
      !live
      || request.connectionEpoch !== this.epoch
      || live.request.threadId !== request.threadId
      || live.request.turnId !== request.turnId
      || live.request.method !== request.method
    ) {
      throw new RejectedInputError('agy request expired or belongs to a previous connection');
    }
    if (live.responseSent) {
      throw new RejectedInputError('agy response already sent; reconcile its resolution before retrying');
    }
    return live;
  }

  private async respondToServerRequest(live: LiveRequest, result: unknown): Promise<boolean> {
    live.responseSent = true;
    let cancelWaiter: (() => void) | undefined;
    const confirmed = new Promise<boolean>(resolve => {
      const settle = (value: boolean) => {
        clearTimeout(timer);
        live.waiters.delete(settle);
        resolve(value);
      };
      cancelWaiter = () => settle(false);
      const timer = setTimeout(() => settle(false), this.options.requestTimeoutMs);
      live.waiters.add(settle);
    });
    try {
      await this.write({ jsonrpc: '2.0', id: live.rpcId, result });
    } catch {
      cancelWaiter?.();
      return false;
    }
    return await confirmed;
  }

  private confirmRespondedRequests(sessionId: string): void {
    for (const [key, live] of this.requests) {
      if (live.request.threadId === sessionId && live.responseSent) {
        this.resolveRequest(key, true);
      }
    }
  }

  private clearRequestsForTurn(sessionId: string, turnId: string, confirmed: boolean): void {
    for (const [key, live] of this.requests) {
      if (live.request.threadId === sessionId && (live.request.turnId === turnId || !live.request.turnId)) {
        this.resolveRequest(key, confirmed);
      }
    }
  }

  private clearRequestsForSession(sessionId: string, confirmed: boolean): void {
    for (const [key, live] of this.requests) {
      if (live.request.threadId === sessionId) {
        this.resolveRequest(key, confirmed);
      }
    }
  }

  private resolveRequest(key: string, confirmed: boolean): void {
    const live = this.requests.get(key);
    if (!live) return;
    this.requests.delete(key);
    for (const settle of live.waiters) settle(confirmed);
    live.waiters.clear();
  }

  private requestsForTurn(threadId: string, turnId: string): PendingRequest[] {
    return [...this.requests.values()]
      .map(live => live.request)
      .filter(request => request.threadId === threadId && (request.turnId === turnId || (request.kind === 'unsupported' && !request.turnId)));
  }

  private ensureTurnStarted(entry: SessionEntry, activeTurn: ActiveTurnState): void {
    if (activeTurn.turnStartEmitted) return;
    activeTurn.turnStartEmitted = true;
    this.emitEvent({
      threadId: entry.sessionId,
      turnId: activeTurn.turnId,
      itemId: null,
      kind: 'turn_start',
      label: '本轮开始',
      text: 'inProgress',
      createdAt: Date.now(),
    });
  }

  private markTurnServerActivity(entry: SessionEntry, activeTurn: ActiveTurnState): void {
    activeTurn.sawServerActivity = true;
    for (const inv of activeTurn.activePrompts.values()) {
      inv.sawServerActivity = true;
    }
    this.ensureTurnStarted(entry, activeTurn);
    this.notifyAck(activeTurn);
  }

  private discardUnacceptedTurn(entry: SessionEntry, activeTurn: ActiveTurnState): void {
    activeTurn.turnSettled = true;
    activeTurn.activePrompts.clear();
    if (entry.activeTurn === activeTurn) {
      entry.activeTurn = null;
    }
    if (this.activeTurns.get(entry.sessionId) === activeTurn.turnId) {
      this.activeTurns.delete(entry.sessionId);
    }
    this.clearRequestsForTurn(entry.sessionId, activeTurn.turnId, false);
    if (this.sessions.get(entry.sessionId) === entry) {
      entry.load = { kind: 'unloaded' };
    }
  }

  private notifyAck(activeTurn: ActiveTurnState): void {
    for (const inv of activeTurn.activePrompts.values()) {
      for (const notify of inv.ackNotifiers) notify();
      inv.ackNotifiers.clear();
    }
  }

  private requestKey(id: RpcId): string {
    return `${this.epoch}:${Buffer.from(JSON.stringify(id)).toString('base64url')}`;
  }

  private maybeEmitPlanUpdate(sessionId: string, activeTurn: ActiveTurnState, update: Record<string, unknown>): void {
    const candidate = extractPlanCandidateFromUpdate(update, activeTurn.planToolCallIds);
    if (!candidate) return;
    const planEvent = createPlanUpdateEvent({
      threadId: sessionId,
      turnId: activeTurn.turnId,
      steps: candidate.steps,
      explanation: candidate.explanation,
      createdAt: extractUpdateTimestamp(update, Date.now()),
      previous: activeTurn.lastPlan,
    });
    if (!planEvent) return;
    activeTurn.lastPlan = parseStoredExecutionPlan(planEvent.text) ?? activeTurn.lastPlan;
    this.emitEvent(planEvent);
  }

  private emitEvent(event: ExecutionEvent): void {
    this.eventHandler?.(event);
  }
}
