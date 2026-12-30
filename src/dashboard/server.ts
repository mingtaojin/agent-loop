import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { gzipSync } from 'node:zlib';
import { z } from 'zod';
import { ControlPlaneStore, type DiagnosticEntry } from '../storage/index.js';
import {
  businessTaskClosureOutcomeSchema,
  businessTaskOpenStatusSchema,
  businessTaskWaitingCategorySchema,
  businessTaskWaitingSummaryInputSchema,
  deliverableInputSchema,
  errorMessage,
  idSchema,
  projectNoteKindSchema,
  textSchema,
  type ProjectConfig,
  type RuntimeHeartbeat,
  type RuntimeHeartbeatSource,
  type WatchdogStatusSource,
  type WorkerSlotStatusSource,
} from '../domain.js';
import { reasoningEffortSchema, type ExecutionProfile } from '../execution.js';
import { WorkbenchCommandError, type WorkbenchCommands } from './commands.js';
import { LiveExecution } from './live-execution.js';
import { boundedDashboardText, dashboardEvent, ProjectDashboardReader, toWorkbenchOverview } from './reader.js';

export const CONTROL_PLANE_API_VERSION = 1 as const;

export interface ControlPlaneApiMeta {
  service: 'agent-loop';
  apiVersion: typeof CONTROL_PLANE_API_VERSION;
  mode: 'api-only';
  interactive: boolean;
  capabilities: {
    snapshot: true;
    workbenchView: true;
    taskDetail: true;
    businessTaskDetail: true;
    historyPagination: true;
    sseEvents: true;
    projectRules: true;
    triageIssues: true;
    approvals: boolean;
    decisions: boolean;
    actorControl: boolean;
    businessLifecycle: boolean;
    coordinatorMessages: boolean;
    workerMessages: boolean;
    reasoningEffort: boolean;
    projectRuleMutations: boolean;
  };
  endpoints: {
    meta: '/api/meta';
    snapshot: '/api/snapshot';
    projects: '/api/projects';
    events: '/api/events';
  };
  cors: {
    enabled: boolean;
  };
}

const MAX_POST_BODY_BYTES = 262_144;
const GZIP_MIN_BYTES = 2_048;
const CORS_ALLOWED_HEADERS = 'Content-Type, Idempotency-Key, If-None-Match, Last-Event-ID, X-Dashboard-View, X-Dashboard-Limit, X-Dashboard-Compact';
const CORS_EXPOSED_HEADERS = 'ETag, X-Dashboard-Now, X-Dashboard-Runtime-Last-Seen';

function acceptsGzip(request: IncomingMessage): boolean {
  const raw = request.headers['accept-encoding'];
  const header = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
  return /\bgzip\b/i.test(header);
}

function firstHeaderValue(request: IncomingMessage, name: string): string | null {
  const raw = request.headers[name];
  if (raw === undefined) return null;
  return Array.isArray(raw) ? (raw[0] ?? null) : raw;
}

function parseOptionalPositiveInt(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.floor(parsed);
}

function mergeVaryHeader(existing: string | undefined, addition: string): string {
  const parts = new Set(
    (existing ?? '')
      .split(',')
      .map(item => item.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const item of addition.split(',')) {
    const normalized = item.trim().toLowerCase();
    if (normalized) parts.add(normalized);
  }
  return [...parts].join(', ');
}

class HttpBodyError extends Error {
  constructor(
    readonly statusCode: 400 | 413,
    message: string,
  ) {
    super(message);
    this.name = 'HttpBodyError';
  }
}

const idempotencyKeySchema = z.string().trim().min(1, '幂等键不能为空').max(256, '幂等键过长')
  .refine(value => !/[\u0000-\u001f\u007f]/u.test(value), '幂等键包含非法控制字符');

const approvalBodySchema = z.strictObject({
  requestId: idSchema,
  threadId: idSchema,
  turnId: idSchema,
  epoch: idSchema,
  decision: z.enum(['approve', 'reject']),
  idempotencyKey: idempotencyKeySchema.optional(),
});

const controlBodySchema = z.strictObject({
  action: z.enum(['release_uncertain', 'resume', 'pause', 'interrupt']),
  reason: z.string().max(1_024).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

const nonEmptyLifecycleSummarySchema = z.string().max(16_384).refine(value => value.trim().length > 0, '摘要不能为空');

const closeBusinessLifecycleSchema = z.strictObject({
  kind: z.literal('close'),
  outcome: businessTaskClosureOutcomeSchema,
  summary: nonEmptyLifecycleSummarySchema,
  deliverables: z.array(deliverableInputSchema).max(200).optional(),
  addDeliverables: z.array(deliverableInputSchema).max(200).optional(),
  autoFinishWorkers: z.boolean().default(false),
  dismissOpenDecisionsReason: z.string().max(4_096).refine(value => value.trim().length > 0, '作废未决决策理由不能为空').optional(),
});

const reopenBusinessLifecycleSchema = z.strictObject({
  kind: z.literal('reopen'),
  status: businessTaskOpenStatusSchema.optional(),
  waitingCategory: businessTaskWaitingCategorySchema.optional(),
  waitingSummary: businessTaskWaitingSummaryInputSchema.optional(),
  summary: nonEmptyLifecycleSummarySchema,
  statusNote: z.string().max(16_384).optional(),
});

const businessLifecycleChangeSchema = z.discriminatedUnion('kind', [
  closeBusinessLifecycleSchema,
  reopenBusinessLifecycleSchema,
]);

const businessLifecycleBodySchema = z.strictObject({
  expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  lifecycle: businessLifecycleChangeSchema,
  requestId: idempotencyKeySchema.optional(),
  mirrorToFeishu: z.boolean().default(true),
});

const sendMessageBodySchema = z.strictObject({
  text: z.string().max(131_072).refine(value => value.trim().length > 0, '消息内容不能为空'),
  businessTaskId: idSchema.optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  mirrorToFeishu: z.boolean().default(true),
  interruptCurrentTurn: z.boolean().default(false),
});

const sendWorkerMessageBodySchema = z.strictObject({
  text: z.string().max(131_072).refine(value => value.trim().length > 0, '消息内容不能为空'),
  idempotencyKey: idempotencyKeySchema.optional(),
  mirrorToFeishu: z.boolean().default(false),
  interruptCurrentTurn: z.boolean().default(false),
});

const respondDecisionBodySchema = z.strictObject({
  outcome: z.enum(['resolved', 'dismissed']).default('resolved'),
  selectedOptionId: idSchema.optional(),
  note: z.string().max(16_384).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  mirrorToFeishu: z.boolean().default(true),
  interruptCurrentTurn: z.boolean().default(false),
});

const updateReasoningEffortBodySchema = z.strictObject({
  reasoningEffort: reasoningEffortSchema,
  idempotencyKey: idempotencyKeySchema.optional(),
});

const upsertProjectRuleBodySchema = z.strictObject({
  key: idSchema,
  kind: projectNoteKindSchema,
  scope: z.enum(['project', 'coordinator']),
  text: textSchema,
  idempotencyKey: idempotencyKeySchema.optional(),
});

const archiveProjectRuleBodySchema = z.strictObject({
  key: idSchema,
  scope: z.enum(['project', 'coordinator']),
  reason: z.string().max(4_096).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

function decodeRouteParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new WorkbenchCommandError(400, '无效的路径参数');
  }
}

function resolveIdempotencyKey(request: IncomingMessage, bodyKey: string | undefined): string {
  const rawHeader = request.headers['idempotency-key'];
  const headerValue = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  const parsedHeader = headerValue !== undefined ? idempotencyKeySchema.parse(headerValue) : undefined;
  const parsedBody = bodyKey !== undefined ? idempotencyKeySchema.parse(bodyKey) : undefined;
  if (parsedHeader !== undefined && parsedBody !== undefined && parsedHeader !== parsedBody) {
    throw new WorkbenchCommandError(400, 'Idempotency-Key 请求头与请求体不一致');
  }
  return parsedHeader ?? parsedBody ?? randomUUID();
}

async function readJsonObjectBody(request: IncomingMessage, maxBytes = MAX_POST_BODY_BYTES): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk as Buffer;
    total += buffer.length;
    if (total > maxBytes) {
      request.resume();
      throw new HttpBodyError(413, '请求体超出 256 KiB 限制');
    }
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.trim().length === 0) {
    throw new HttpBodyError(400, '请求体不能为空');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpBodyError(400, '请求体不是有效的 JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpBodyError(400, '请求体必须是 JSON 对象');
  }
  return parsed as Record<string, unknown>;
}

export async function startDashboard(options: {
  execution?: LiveExecution;
  commands?: WorkbenchCommands;
  watchdog?: WatchdogStatusSource;
  workerSlots?: WorkerSlotStatusSource;
  heartbeat?: RuntimeHeartbeatSource;
  coordinatorExecution?: ExecutionProfile;
  projects?: readonly ProjectConfig[];
  allowedOrigins?: readonly string[] | (() => readonly string[]);
  dataDir: string;
  port: number;
  host?: '127.0.0.1' | '0.0.0.0';
}) {
  const execution = options.execution ?? new LiveExecution();
  const listenHost = options.host ?? '0.0.0.0';
  const resolveAllowedOrigins = (): readonly string[] => (
    typeof options.allowedOrigins === 'function'
      ? options.allowedOrigins()
      : (options.allowedOrigins ?? [])
  );
  const networkAddresses = () => Object.values(networkInterfaces()).flatMap(addresses => (addresses ?? []).filter(address => address.family === 'IPv4' && !address.internal).map(address => address.address));
  let store: ControlPlaneStore | null = null;
  const clients = new Set<ServerResponse>();
  let dashboardReader: ProjectDashboardReader | null = null;
  const readerFor = (db: ControlPlaneStore) => dashboardReader ??= new ProjectDashboardReader(
    db,
    execution,
    options.watchdog,
    options.workerSlots,
    options.coordinatorExecution,
    options.projects,
  );
  interface SerializedSnapshotEntry {
    builtAt: number;
    runtimeLastSeenAt: number | null;
    raw: Buffer;
    gzip: Buffer | null;
  }
  interface CachedReadModel extends ReturnType<ProjectDashboardReader['overview']> {
    version: number;
    cursor: string;
    planRevision: number;
    watchdogRevision: number;
    slotRevision: number;
    hbKey: string;
    diagnostics: DiagnosticEntry[];
    projectsRaw?: Buffer;
    projectsGzip?: Buffer;
    snapshotRest?: string;
    snapshotCache?: SerializedSnapshotEntry;
    etagBase: string;
  }
  let fullReadModelCache: CachedReadModel | null = null;
  let workbenchReadModelCache: CachedReadModel | null = null;
  let writeGeneration = 0;
  const invalidateReadCaches = () => {
    writeGeneration++;
    fullReadModelCache = null;
    workbenchReadModelCache = null;
  };
  const readStore = () => {
    if (!store && existsSync(join(options.dataDir, 'tasks.sqlite'))) store = new ControlPlaneStore(options.dataDir, { readOnly: true });
    return store;
  };
  readStore();
  const json = (response: ServerResponse, status: number, value: unknown, request?: IncomingMessage, extraHeaders?: Record<string, string>) => {
    const raw = Buffer.from(JSON.stringify(value), 'utf8');
    const useGzip = Boolean(request && raw.length >= GZIP_MIN_BYTES && acceptsGzip(request));
    const body = useGzip ? gzipSync(raw) : raw;
    const existingVary = response.getHeader('vary');
    const existingVaryStr = Array.isArray(existingVary) ? existingVary.join(', ') : (typeof existingVary === 'string' ? existingVary : undefined);
    const headers: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      ...(useGzip ? { 'content-encoding': 'gzip', vary: mergeVaryHeader(existingVaryStr, 'accept-encoding') } : {}),
      ...(extraHeaders ?? {}),
    };
    response.writeHead(status, headers);
    response.end(body);
  };
  const sendBuffer = (response: ServerResponse, status: number, contentType: string, raw: Buffer, gzip: Buffer | null, request: IncomingMessage, extraHeaders?: Record<string, string>) => {
    const useGzip = Boolean(gzip && raw.length >= GZIP_MIN_BYTES && acceptsGzip(request));
    const existingVary = response.getHeader('vary');
    const existingVaryStr = Array.isArray(existingVary) ? existingVary.join(', ') : (typeof existingVary === 'string' ? existingVary : undefined);
    const headers: Record<string, string> = {
      'content-type': contentType,
      ...(useGzip ? { 'content-encoding': 'gzip', vary: mergeVaryHeader(existingVaryStr, 'accept-encoding') } : {}),
      ...(extraHeaders ?? {}),
    };
    response.writeHead(status, headers);
    response.end(useGzip ? gzip! : raw);
  };
  const readLiveHeartbeat = (db: ControlPlaneStore | null): RuntimeHeartbeat | null =>
    options.heartbeat ? options.heartbeat.current() : (db?.heartbeat() ?? null);
  const buildCachedModel = (view: 'full' | 'workbench', preloadedHeartbeat?: RuntimeHeartbeat | null): CachedReadModel => {
    const db = readStore();
    const version = !db ? -1 : (options.heartbeat ? options.heartbeat.businessMutationVersion() : db.dataVersion());
    const liveHeartbeat = preloadedHeartbeat !== undefined ? preloadedHeartbeat : readLiveHeartbeat(db);
    const hbKey = liveHeartbeat ? `${liveHeartbeat.pid}:${liveHeartbeat.status}:${liveHeartbeat.intervalMs}` : 'none';
    const planRevision = execution.planRevision();
    const watchdogRevision = options.watchdog?.revision() ?? 0;
    const slotRevision = options.workerSlots?.revision() ?? 0;
    const existing = view === 'workbench' ? workbenchReadModelCache : fullReadModelCache;
    if (view === 'workbench') {
      if (
        existing
        && existing.version === version
        && existing.planRevision === planRevision
        && existing.watchdogRevision === watchdogRevision
        && existing.slotRevision === slotRevision
        && existing.hbKey === hbKey
      ) {
        return existing;
      }
    } else if (
      existing
      && existing.version === version
      && existing.cursor === execution.cursor
      && existing.planRevision === planRevision
      && existing.watchdogRevision === watchdogRevision
      && existing.slotRevision === slotRevision
      && existing.hbKey === hbKey
    ) {
      return existing;
    }
    const empty: ReturnType<ProjectDashboardReader['overview']> = {
      tasks: [],
      projects: [],
      businessTasks: [],
      unassociatedWorkers: [],
      decisions: [],
      supervisory: {
        counts: { needs_decision: 0, blocked: 0, in_progress: 0, queued_waiting: 0, archived: 0 },
        items: [],
        coordinators: [],
        workerSlots: options.workerSlots?.snapshot() ?? { nodes: [], sharedQueue: [] },
        recentReceipts: [],
      },
    };
    const overview = !db
      ? empty
      : view === 'workbench'
        ? (fullReadModelCache && fullReadModelCache.version === version && fullReadModelCache.cursor === execution.cursor && fullReadModelCache.planRevision === planRevision && fullReadModelCache.watchdogRevision === watchdogRevision && fullReadModelCache.slotRevision === slotRevision
            ? toWorkbenchOverview(fullReadModelCache)
            : readerFor(db).workbenchOverview())
        : readerFor(db).overview();
    const diagnostics = db?.diagnostics() ?? [];
    const interactiveFlag = options.commands ? '1' : '0';
    const etagBase = view === 'workbench'
      ? `${version}:${writeGeneration}:plan-${planRevision}:${watchdogRevision}:slot-${slotRevision}:${hbKey}:${interactiveFlag}`
      : `${version}:${writeGeneration}:${execution.cursor}:${planRevision}:${watchdogRevision}:slot-${slotRevision}:${hbKey}:${interactiveFlag}`;
    const next: CachedReadModel = {
      version,
      cursor: execution.cursor,
      planRevision,
      watchdogRevision,
      slotRevision,
      hbKey,
      ...overview,
      diagnostics,
      etagBase,
    };
    if (view === 'workbench') workbenchReadModelCache = next;
    else fullReadModelCache = next;
    return next;
  };
  const readModel = (): CachedReadModel => buildCachedModel('full');
  const snapshotRestFor = (model: CachedReadModel): string => {
    if (model.snapshotRest === undefined) {
      model.snapshotRest = JSON.stringify({
        dataDir: options.dataDir,
        interactive: Boolean(options.commands),
        tasks: model.tasks,
        projects: model.projects,
        businessTasks: model.businessTasks,
        unassociatedWorkers: model.unassociatedWorkers,
        decisions: model.decisions,
        supervisory: model.supervisory,
        diagnostics: model.diagnostics,
      }).slice(1);
    }
    return model.snapshotRest;
  };
  const server = createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    const host = request.headers.host ?? '';
    const address = server.address();
    const port = address && typeof address !== 'string' ? address.port : options.port;
    const allowedHosts = ['127.0.0.1', 'localhost', ...(listenHost === '0.0.0.0' ? ['0.0.0.0', hostname(), hostname().split('.')[0], ...networkAddresses()] : [])].map(name => name + ':' + port);
    if (!allowedHosts.includes(host)) {
      json(response, 403, { error: '仅允许监听地址上的同源访问' }); return;
    }
    const configuredOrigins = resolveAllowedOrigins();
    const rawOrigin = request.headers.origin;
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    const sameOrigin = origin !== undefined && (origin === 'http://' + host || origin === 'https://' + host);
    const corsAllowedOrigin = origin !== undefined && !sameOrigin && (configuredOrigins.includes('*') || configuredOrigins.includes(origin))
      ? origin
      : null;
    if (origin !== undefined && !sameOrigin && corsAllowedOrigin === null) {
      json(response, 403, { error: '仅允许监听地址上的同源访问或已授权跨域来源' }); return;
    }
    if (corsAllowedOrigin !== null) {
      response.setHeader('access-control-allow-origin', corsAllowedOrigin);
      response.setHeader('vary', 'origin');
      response.setHeader('access-control-allow-methods', options.commands ? 'GET, POST, OPTIONS' : 'GET, OPTIONS');
      response.setHeader('access-control-allow-headers', CORS_ALLOWED_HEADERS);
      response.setHeader('access-control-expose-headers', CORS_EXPOSED_HEADERS);
      response.setHeader('access-control-max-age', '600');
    }
    const rawSecFetchSite = request.headers['sec-fetch-site'];
    if (rawSecFetchSite !== undefined) {
      const secFetchSite = Array.isArray(rawSecFetchSite) ? rawSecFetchSite[0] : rawSecFetchSite;
      if (secFetchSite !== 'same-origin' && secFetchSite !== 'none' && corsAllowedOrigin === null) {
        json(response, 403, { error: '拒绝跨站请求' }); return;
      }
    }
    if (request.method === 'OPTIONS') {
      if (corsAllowedOrigin !== null || (sameOrigin && request.headers['access-control-request-method'] !== undefined)) {
        response.setHeader('allow', options.commands ? 'GET, POST, OPTIONS' : 'GET, OPTIONS');
        response.writeHead(204);
        response.end();
        return;
      }
      if (!options.commands) { response.setHeader('allow', 'GET'); json(response, 405, { error: '调试面板只读' }); return; }
      response.setHeader('allow', 'GET, POST'); json(response, 405, { error: '不支持的请求方法' }); return;
    }
    if (!options.commands) {
      if (request.method !== 'GET') { response.setHeader('allow', 'GET'); json(response, 405, { error: '调试面板只读' }); return; }
    } else if (request.method !== 'GET' && request.method !== 'POST') {
      response.setHeader('allow', 'GET, POST'); json(response, 405, { error: '不支持的请求方法' }); return;
    }
    const url = new URL(request.url ?? '/', 'http://' + host);
    if (request.method === 'POST' && options.commands) {
      const rawContentType = request.headers['content-type'];
      const contentType = Array.isArray(rawContentType) ? rawContentType[0] ?? '' : rawContentType ?? '';
      if (!/^application\/json(?:\s*;|$)/i.test(contentType.trim())) {
        json(response, 415, { error: '请求体必须为 application/json' }); return;
      }
      try {
        const approvalMatch = /^\/api\/tasks\/([^/]+)\/approvals$/.exec(url.pathname);
        if (approvalMatch?.[1]) {
          const taskId = decodeRouteParam(approvalMatch[1]);
          const body = approvalBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.respondApproval({
            taskId,
            requestId: body.requestId,
            threadId: body.threadId,
            turnId: body.turnId,
            epoch: body.epoch,
            decision: body.decision,
            idempotencyKey,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const controlMatch = /^\/api\/tasks\/([^/]+)\/control$/.exec(url.pathname);
        if (controlMatch?.[1]) {
          const taskId = decodeRouteParam(controlMatch[1]);
          const body = controlBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.controlActor({
            taskId,
            action: body.action,
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
            idempotencyKey,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const workerMessageMatch = /^\/api\/tasks\/([^/]+)\/messages$/.exec(url.pathname);
        if (workerMessageMatch?.[1]) {
          const taskId = decodeRouteParam(workerMessageMatch[1]);
          const body = sendWorkerMessageBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.sendWorkerMessage({
            taskId,
            text: body.text,
            idempotencyKey,
            mirrorToFeishu: body.mirrorToFeishu,
            interruptCurrentTurn: body.interruptCurrentTurn,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const reasoningEffortMatch = /^\/api\/tasks\/([^/]+)\/reasoning-effort$/.exec(url.pathname);
        if (reasoningEffortMatch?.[1]) {
          const taskId = decodeRouteParam(reasoningEffortMatch[1]);
          const body = updateReasoningEffortBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.updateReasoningEffort({
            taskId,
            reasoningEffort: body.reasoningEffort,
            idempotencyKey,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const lifecycleMatch = /^\/api\/business-tasks\/([^/]+)\/lifecycle$/.exec(url.pathname);
        if (lifecycleMatch?.[1]) {
          const businessTaskId = decodeRouteParam(lifecycleMatch[1]);
          const body = businessLifecycleBodySchema.parse(await readJsonObjectBody(request));
          const requestId = resolveIdempotencyKey(request, body.requestId);
          const result = await options.commands.setBusinessTaskLifecycle({
            businessTaskId,
            expectedVersion: body.expectedVersion,
            lifecycle: body.lifecycle,
            requestId,
            mirrorToFeishu: body.mirrorToFeishu,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const messageMatch = /^\/api\/projects\/([^/]+)\/messages$/.exec(url.pathname);
        if (messageMatch?.[1]) {
          const projectId = decodeRouteParam(messageMatch[1]);
          const body = sendMessageBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.sendCoordinatorMessage({
            projectId,
            ...(body.businessTaskId !== undefined ? { businessTaskId: body.businessTaskId } : {}),
            text: body.text,
            idempotencyKey,
            mirrorToFeishu: body.mirrorToFeishu,
            interruptCurrentTurn: body.interruptCurrentTurn,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const decisionMatch = /^\/api\/projects\/([^/]+)\/decisions\/([^/]+)\/respond$/.exec(url.pathname);
        if (decisionMatch?.[1] && decisionMatch?.[2]) {
          const projectId = decodeRouteParam(decisionMatch[1]);
          const decisionId = decodeRouteParam(decisionMatch[2]);
          const body = respondDecisionBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.respondDecision({
            projectId,
            decisionId,
            outcome: body.outcome,
            ...(body.selectedOptionId !== undefined ? { selectedOptionId: body.selectedOptionId } : {}),
            ...(body.note !== undefined ? { note: body.note } : {}),
            idempotencyKey,
            mirrorToFeishu: body.mirrorToFeishu,
            interruptCurrentTurn: body.interruptCurrentTurn,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const upsertRuleMatch = /^\/api\/projects\/([^/]+)\/rules$/.exec(url.pathname);
        if (upsertRuleMatch?.[1]) {
          const projectId = decodeRouteParam(upsertRuleMatch[1]);
          const body = upsertProjectRuleBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.upsertProjectRule({
            projectId,
            key: body.key,
            kind: body.kind,
            scope: body.scope,
            text: body.text,
            idempotencyKey,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        const archiveRuleMatch = /^\/api\/projects\/([^/]+)\/rules\/archive$/.exec(url.pathname);
        if (archiveRuleMatch?.[1]) {
          const projectId = decodeRouteParam(archiveRuleMatch[1]);
          const body = archiveProjectRuleBodySchema.parse(await readJsonObjectBody(request));
          const idempotencyKey = resolveIdempotencyKey(request, body.idempotencyKey);
          const result = await options.commands.archiveProjectRule({
            projectId,
            key: body.key,
            scope: body.scope,
            ...(body.reason !== undefined ? { reason: body.reason } : {}),
            idempotencyKey,
          });
          invalidateReadCaches();
          json(response, 200, result); return;
        }
        json(response, 404, { error: '未找到' }); return;
      } catch (error) {
        if (error instanceof HttpBodyError) { json(response, error.statusCode, { error: error.message }); return; }
        if (error instanceof WorkbenchCommandError) {
          json(response, error.statusCode, { error: error.message, ...(error.details ?? {}) }); return;
        }
        if (error instanceof z.ZodError) { json(response, 400, { error: error.issues[0]?.message ?? '请求参数无效' }); return; }
        json(response, 500, { error: errorMessage(error) }); return;
      }
    }
    try {
      if (url.pathname === '/api/meta') {
        const interactive = Boolean(options.commands);
        const meta: ControlPlaneApiMeta = {
          service: 'agent-loop',
          apiVersion: CONTROL_PLANE_API_VERSION,
          mode: 'api-only',
          interactive,
          capabilities: {
            snapshot: true,
            workbenchView: true,
            taskDetail: true,
            businessTaskDetail: true,
            historyPagination: true,
            sseEvents: true,
            projectRules: true,
            triageIssues: true,
            approvals: interactive,
            decisions: interactive,
            actorControl: interactive,
            businessLifecycle: interactive,
            coordinatorMessages: interactive,
            workerMessages: interactive,
            reasoningEffort: interactive,
            projectRuleMutations: interactive,
          },
          endpoints: {
            meta: '/api/meta',
            snapshot: '/api/snapshot',
            projects: '/api/projects',
            events: '/api/events',
          },
          cors: {
            enabled: configuredOrigins.length > 0,
          },
        };
        json(response, 200, meta, request);
        return;
      }
      if (url.pathname === '/api/snapshot') {
        const viewParam = url.searchParams.get('view') ?? firstHeaderValue(request, 'x-dashboard-view');
        const view = viewParam === 'workbench' ? 'workbench' : 'full';
        const db = readStore();
        const liveHeartbeat = readLiveHeartbeat(db);
        const model = buildCachedModel(view, liveHeartbeat);
        const now = Date.now();
        const etag = `"snap:${view}:${model.etagBase}"`;
        const extraHeaders: Record<string, string> = {
          etag,
          'x-dashboard-now': String(now),
          ...(liveHeartbeat ? { 'x-dashboard-runtime-last-seen': String(liveHeartbeat.lastSeenAt) } : {}),
        };
        const rawInm = request.headers['if-none-match'];
        const inm = Array.isArray(rawInm) ? rawInm[0] : rawInm;
        if (inm && inm.trim() === etag) {
          response.writeHead(304, extraHeaders);
          response.end();
          return;
        }
        const needGzip = acceptsGzip(request);
        const runtimeLastSeenAt = liveHeartbeat?.lastSeenAt ?? null;
        let entry = model.snapshotCache;
        if (!entry || now - entry.builtAt >= 1_000 || entry.runtimeLastSeenAt !== runtimeLastSeenAt) {
          const rest = snapshotRestFor(model);
          const raw = Buffer.from(`{"now":${now},"runtime":${JSON.stringify(liveHeartbeat)},${rest}`, 'utf8');
          entry = {
            builtAt: now,
            runtimeLastSeenAt,
            raw,
            gzip: needGzip && raw.length >= GZIP_MIN_BYTES ? gzipSync(raw) : null,
          };
          model.snapshotCache = entry;
        } else if (needGzip && !entry.gzip && entry.raw.length >= GZIP_MIN_BYTES) {
          entry.gzip = gzipSync(entry.raw);
        }
        sendBuffer(response, 200, 'application/json; charset=utf-8', entry.raw, entry.gzip, request, extraHeaders);
        return;
      }
      if (url.pathname === '/api/projects') {
        const model = readModel();
        if (!model.projectsRaw) {
          model.projectsRaw = Buffer.from(JSON.stringify(model.projects), 'utf8');
          if (model.projectsRaw.length >= GZIP_MIN_BYTES) model.projectsGzip = gzipSync(model.projectsRaw);
        }
        sendBuffer(response, 200, 'application/json; charset=utf-8', model.projectsRaw, model.projectsGzip ?? null, request);
        return;
      }
      const projectRulesMatch = /^\/api\/projects\/([^/]+)\/rules$/.exec(url.pathname);
      if (projectRulesMatch?.[1]) {
        const projectId = decodeRouteParam(projectRulesMatch[1]);
        const db = readStore();
        if (!db) { json(response, 404, { error: '项目不存在' }); return; }
        const data = readerFor(db).projectRules(projectId);
        if (!data) { json(response, 404, { error: '项目不存在' }); return; }
        json(response, 200, data, request); return;
      }
      const projectTriageMatch = /^\/api\/projects\/([^/]+)\/triage-issues$/.exec(url.pathname);
      if (projectTriageMatch?.[1]) {
        const projectId = decodeRouteParam(projectTriageMatch[1]);
        const db = readStore();
        if (!db) { json(response, 404, { error: '项目不存在' }); return; }
        const data = readerFor(db).projectTriageIssues(projectId);
        if (!data) { json(response, 404, { error: '项目不存在' }); return; }
        json(response, 200, data, request); return;
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(url.pathname);
      if (projectMatch?.[1]) {
        const projectId = decodeRouteParam(projectMatch[1]);
        const project = readModel().projects.find(candidate => candidate.id === projectId) ?? null;
        if (!project) { json(response, 404, { error: '项目不存在' }); return; }
        json(response, 200, project, request); return;
      }
      const businessHistoryMatch = /^\/api\/business-tasks\/([^/]+)\/history$/.exec(url.pathname);
      if (businessHistoryMatch?.[1]) {
        const businessTaskId = decodeRouteParam(businessHistoryMatch[1]);
        const before = url.searchParams.get('before') ?? '';
        if (!before) { json(response, 400, { error: '缺少历史游标 before' }); return; }
        const limit = parseOptionalPositiveInt(url.searchParams.get('limit'));
        const db = readStore();
        if (!db) { json(response, 404, { error: '业务任务不存在' }); return; }
        try {
          const page = await readerFor(db).businessTaskHistoryPage(businessTaskId, { before, ...(limit !== undefined ? { limit } : {}) });
          if (!page) { json(response, 404, { error: '业务任务不存在' }); return; }
          json(response, 200, page, request); return;
        } catch (error) {
          if (error instanceof Error && error.message.includes('游标')) { json(response, 400, { error: error.message }); return; }
          throw error;
        }
      }
      const businessTaskMatch = /^\/api\/business-tasks\/([^/]+)$/.exec(url.pathname);
      if (businessTaskMatch?.[1]) {
        const businessTaskId = decodeRouteParam(businessTaskMatch[1]);
        const limit = parseOptionalPositiveInt(url.searchParams.get('limit') ?? firstHeaderValue(request, 'x-dashboard-limit'));
        const db = readStore();
        if (!db) { json(response, 404, { error: '业务任务不存在' }); return; }
        const detail = await readerFor(db).businessTaskDetail(
          businessTaskId,
          undefined,
          limit !== undefined ? { limit } : undefined,
        );
        if (!detail) { json(response, 404, { error: '业务任务不存在' }); return; }
        json(response, 200, detail, request); return;
      }
      const taskHistoryMatch = /^\/api\/tasks\/([^/]+)\/history$/.exec(url.pathname);
      if (taskHistoryMatch?.[1]) {
        const taskId = decodeRouteParam(taskHistoryMatch[1]);
        const before = url.searchParams.get('before') ?? '';
        if (!before) { json(response, 400, { error: '缺少历史游标 before' }); return; }
        const limit = parseOptionalPositiveInt(url.searchParams.get('limit'));
        const db = readStore();
        if (!db || !db.actors.findTask(taskId)) { json(response, 404, { error: '任务不存在' }); return; }
        try {
          const page = await readerFor(db).taskHistoryPage(taskId, { before, ...(limit !== undefined ? { limit } : {}) });
          if (!page) { json(response, 404, { error: '任务不存在' }); return; }
          json(response, 200, page, request); return;
        } catch (error) {
          if (error instanceof Error && error.message.includes('游标')) { json(response, 400, { error: error.message }); return; }
          throw error;
        }
      }
      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname);
      if (taskMatch?.[1]) {
        const taskId = decodeRouteParam(taskMatch[1]);
        const db = readStore();
        if (!db || !db.actors.findTask(taskId)) { json(response, 404, { error: '任务不存在' }); return; }
        const limit = parseOptionalPositiveInt(url.searchParams.get('limit') ?? firstHeaderValue(request, 'x-dashboard-limit'));
        const compactFlag = url.searchParams.get('compact') ?? firstHeaderValue(request, 'x-dashboard-compact');
        const compact = compactFlag === '1' || compactFlag === 'true';
        const detail = limit !== undefined || compact
          ? await readerFor(db).taskDetailPage(taskId, { ...(limit !== undefined ? { limit } : {}), compact })
          : await readerFor(db).taskDetail(taskId);
        if (!detail) { json(response, 404, { error: '任务不存在' }); return; }
        json(response, 200, {
          inputs: detail.inputs.map(input => ({ id: input.id, text: boundedDashboardText(input.message.text), createdAt: input.message.createdAt, origin: input.origin, status: input.status, error: input.error ? boundedDashboardText(input.error) : null, attachments: input.message.attachments.map(attachment => ({ name: attachment.name, kind: attachment.kind })) })),
          outputs: detail.outputs.map(output => ({ id: output.id, task_id: output.task_id, text: boundedDashboardText(output.text), status: output.status, error: output.error ? boundedDashboardText(output.error) : null })),
          messages: detail.messages,
          directChat: detail.directChat,
          decisions: detail.decisions,
          deliveryAudit: detail.deliveryAudit,
          milestones: detail.milestones,
          projectId: detail.projectId, task: detail.task,
          threadId: detail.threadId, cursor: detail.cursor, history: detail.history, timeline: detail.timeline, diagnostics: detail.diagnostics,
          ...(detail.pageInfo ? { pageInfo: detail.pageInfo } : {}),
        }, request); return;
      }
      if (url.pathname !== '/api/events') { json(response, 404, { error: '未找到' }); return; }
      const taskId = url.searchParams.get('taskId');
      const businessTaskId = url.searchParams.get('businessTaskId');
      const after = request.headers['last-event-id'] ?? url.searchParams.get('after') ?? execution.cursor;
      if ((Boolean(taskId) === Boolean(businessTaskId)) || typeof after !== 'string' || !/^[^:]+:\d+$/.test(after)) {
        json(response, 400, { error: '无效的任务或事件游标' }); return;
      }
      const db = readStore();
      if (businessTaskId) {
        if (!db?.projects.findBusinessTask(businessTaskId)) { json(response, 404, { error: '业务任务不存在' }); return; }
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        response.write('retry: 1000\n\n');
        clients.add(response);
        let cursor = after;
        let blocked = false;
        let lastKeepAlive = Date.now();
        let closed = false;
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(timer); unsubscribe(); clients.delete(response);
        };
        const end = (event: string) => {
          finish();
          if (response.destroyed || response.writableEnded) return;
          response.end(event);
        };
        response.on('drain', () => { blocked = false; });
        const send = () => {
          if (closed || response.destroyed || response.writableEnded) { finish(); return; }
          if (blocked) { if (execution.since(cursor) === null || response.writableLength > 262144) end('event: reset\ndata: {}\n\n'); return; }
          try {
            const changes = execution.since(cursor);
            const business = db.projects.findBusinessTask(businessTaskId);
            if (changes === null || !business) {
              end('event: reset\ndata: {}\n\n'); return;
            }
            const workerIds = new Set<string>(business.workerTaskIds);
            for (const change of changes) {
              cursor = change.cursor;
              if (!workerIds.has(change.event.taskId)) continue;
              const normalized = dashboardEvent(change.event);
              if (!normalized) continue;
              if (!response.write('id: ' + cursor + '\nevent: execution\ndata: ' + JSON.stringify(normalized) + '\n\n')) { blocked = true; break; }
            }
            if (Date.now() - lastKeepAlive > 10_000 && !blocked) {
              lastKeepAlive = Date.now();
              blocked = !response.write(': heartbeat\n\n');
            }
          } catch (error) {
            end('event: stream-error\ndata: ' + JSON.stringify({ error: errorMessage(error) }) + '\n\n');
          }
        };
        const unsubscribe = execution.subscribe(() => send());
        const timer = setInterval(send, 1_000);
        response.on('close', finish);
        response.on('finish', finish);
        response.on('error', () => { finish(); response.destroy(); });
        send();
        return;
      }
      if (!taskId || !db?.actors.findTask(taskId)) { json(response, 404, { error: '任务不存在' }); return; }
      response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no' });
      response.write('retry: 1000\n\n');
      clients.add(response);
      let cursor = after;
      const threadId = url.searchParams.has('threadId') ? url.searchParams.get('threadId') || null : db.actors.task(taskId).threadId;
      let blocked = false;
      let lastKeepAlive = Date.now();
      let closed = false;
      const finish = () => {
        if (closed) return;
        closed = true;
        clearInterval(timer); unsubscribe(); clients.delete(response);
      };
      const end = (event: string) => {
        finish();
        if (response.destroyed || response.writableEnded) return;
        response.end(event);
      };
      response.on('drain', () => { blocked = false; });
      const send = () => {
        if (closed || response.destroyed || response.writableEnded) { finish(); return; }
        if (blocked) { if (execution.since(cursor) === null || response.writableLength > 262144) end('event: reset\ndata: {}\n\n'); return; }
        try {
          const changes = execution.since(cursor);
          const task = db.actors.findTask(taskId);
          if (changes === null || !task || task.threadId !== threadId) {
            end('event: reset\ndata: {}\n\n'); return;
          }
          for (const change of changes) {
            cursor = change.cursor;
            if (change.event.taskId !== taskId || change.event.threadId !== threadId) continue;
            if (!response.write('id: ' + cursor + '\nevent: execution\ndata: ' + JSON.stringify(change.event) + '\n\n')) { blocked = true; break; }
          }
          if (Date.now() - lastKeepAlive > 10_000 && !blocked) {
            lastKeepAlive = Date.now();
            blocked = !response.write(': heartbeat\n\n');
          }
        } catch (error) {
          end('event: stream-error\ndata: ' + JSON.stringify({ error: errorMessage(error) }) + '\n\n');
        }
      };
      const unsubscribe = execution.subscribe(() => send());
      const timer = setInterval(send, 1_000);
      response.on('close', finish);
      response.on('finish', finish);
      response.on('error', () => { finish(); response.destroy(); });
      send();
    } catch (error) { json(response, 500, { error: errorMessage(error) }); }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, listenHost, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('调试面板未取得监听端口');
  let closing: Promise<void> | undefined;
  return {
    url: 'http://127.0.0.1:' + address.port,
    listenAddress: listenHost + ':' + address.port,
    networkUrls: listenHost === '0.0.0.0' ? networkAddresses().map(ip => 'http://' + ip + ':' + address.port) : [],
    apiVersion: CONTROL_PLANE_API_VERSION,
    mode: 'api-only' as const,
    close() {
      closing ??= (async () => {
        try {
          await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            for (const client of clients) client.end();
            server.closeAllConnections();
          });
        } finally { store?.close(); }
      })();
      return closing;
    },
  };
}
