import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { z } from 'zod';
import type { Config } from '../config.js';
import { ControlPlaneStore, type DiagnosticEntry } from '../storage/index.js';
import {
  businessTaskIdSchema,
  decisionResolutionActionSchema,
  DeliveryActionConflictError,
  errorMessage,
  gracefulShutdownOptionsSchema,
  idSchema,
  trustLevelSchema,
  type GracefulShutdownOptions,
  type GracefulShutdownReceipt,
  type ProjectConfig,
  type RuntimeLifecycleSnapshot,
  type WatchdogStatusSource,
} from '../domain.js';
import { reasoningEffortSchema, type ExecutionProfile } from '../execution.js';
import { ActorCommandError, type CommandPort } from '../ports.js';
import {
  LoopbackCsrfGuard,
  type ClientAuthContext,
  type ClientAuthGuard,
  type ClientAuthResult,
} from './auth-guard.js';
import type { WorkerRouteSlotSnapshot } from '../control/worker-slots.js';
import { buildDeliveryQueues } from './delivery-queue.js';
import { buildDashboardStats } from './stats.js';
import { LiveExecution, type ControlPlaneEvent } from './live-execution.js';
import { boundedDashboardText, ProjectDashboardReader } from './reader.js';
import { projectDecisionForDashboard } from '../decision-content.js';
import { readManagedArtifact, readManagedImageArtifact, readManagedImageMeta, toManagedRelativePath } from './artifacts.js';
import { dashboardHtml, dashboardCss, dashboardScript } from './page.js';
import type { IntakeRulesController, SaveIntakeRulesResult } from './intake-rules.js';
import type { RemoteNodesController } from './remote-nodes.js';
import type { BugToAutotestController } from './bug-to-autotest.js';

const MAX_JSON_BODY_BYTES = 64 * 1024;

export interface DashboardRuntimeControl {
  getLifecycle(): RuntimeLifecycleSnapshot;
  requestShutdown(options: GracefulShutdownOptions): Promise<GracefulShutdownReceipt>;
}

export interface DashboardServerOptions {
  execution?: LiveExecution;
  commands?: CommandPort;
  authGuard?: ClientAuthGuard;
  runtimeControl?: DashboardRuntimeControl;
  watchdog?: WatchdogStatusSource;
  coordinatorExecution?: ExecutionProfile | (() => ExecutionProfile | null);
  config?: Config;
  getProjectConfigs?: () => readonly ProjectConfig[];
  getWorkerSlotStatus?: () => readonly WorkerRouteSlotSnapshot[];
  dataDir: string;
  port: number;
  host?: '127.0.0.1' | '0.0.0.0';
  intakeRules?: IntakeRulesController;
  remoteNodes?: RemoteNodesController;
  bugToAutotest?: BugToAutotestController;
}

const resolveDecisionBodySchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  action: decisionResolutionActionSchema,
  optionId: idSchema.optional(),
  note: z.string().max(131_072).optional(),
  customPlan: z.string().trim().min(1).max(32_768).optional(),
  reassignTo: z.string().trim().min(1).max(64).optional(),
  idempotencyKey: idSchema.optional(),
});

const reassignDecisionBodySchema = z.strictObject({
  expectedVersion: z.number().int().positive(),
  assignee: z.string().trim().min(1).max(64),
  note: z.string().max(32_768).optional(),
  customPlan: z.string().trim().min(1).max(32_768).optional(),
  resolveDecision: z.boolean().optional(),
  idempotencyKey: idSchema.optional(),
});

const reassignWorkerBodySchema = z.strictObject({
  targetNode: z.string().trim().min(1).max(128),
  targetBackend: z.enum(['codex', 'agy']).optional(),
  targetModel: z.string().trim().min(1).max(128).optional(),
  targetReasoningEffort: reasoningEffortSchema.optional(),
  carryHandoffBundle: z.boolean().optional(),
  reason: z.string().trim().max(500).optional(),
});

const resolveApprovalBodySchema = z.strictObject({
  taskId: idSchema,
  requestId: idSchema.optional(),
  epoch: idSchema,
  threadId: idSchema,
  turnId: idSchema,
  decision: z.enum(['approve', 'reject']),
});

const updateTrustBodySchema = z.strictObject({
  trustLevel: trustLevelSchema,
});

const sendActorMessageBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(32_768),
  idempotencyKey: idSchema.optional(),
  interruptCurrentTurn: z.boolean().optional(),
});

const controlActorBodySchema = z.strictObject({
  action: z.enum(['pause', 'resume']),
  reason: z.string().trim().max(500).optional(),
});

const updateReasoningEffortBodySchema = z.strictObject({
  reasoningEffort: reasoningEffortSchema,
  idempotencyKey: idSchema.optional(),
});

const recoverActorBodySchema = z.strictObject({
  clearUncertainThread: z.boolean().optional(),
});

const createSideThreadBodySchema = z.strictObject({
  scopeKey: z.string().trim().min(1).max(200),
  taskId: idSchema.optional(),
  projectId: idSchema.optional(),
  anchorLabel: z.string().trim().min(1).max(160).optional(),
  contextSummary: z.string().max(16_384).optional(),
  initialMessage: z.string().max(32_768).optional(),
});

const sendSideThreadMessageBodySchema = z.strictObject({
  text: z.string().trim().min(1).max(32_768),
});

const deliveryActionBodySchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('trigger_batch'),
    repository: z.string().trim().min(1).max(512).refine(
      value => value === '未归属仓库' || /^[\w.-]+\/[\w.-]+$/.test(value),
      '仓库名称格式应为 owner/repo',
    ).optional(),
    businessTaskIds: z.array(businessTaskIdSchema).min(1).max(100).optional(),
    idempotencyKey: idSchema.optional(),
  }),
  z.strictObject({
    action: z.literal('split_single'),
    businessTaskId: businessTaskIdSchema,
    idempotencyKey: idSchema.optional(),
  }),
]);

const bugToAutotestDispatchBodySchema = z.strictObject({
  issueNumbers: z.array(z.number().int().positive()).max(5_000).default([]),
  issueSummaries: z.array(z.strictObject({
    issueNumber: z.number().int().positive(),
    title: z.string().max(512),
    lane: z.string().max(64).optional(),
    action: z.string().max(64).optional(),
    module: z.string().max(128).optional(),
    vdevGapIssue: z.number().int().positive().nullable().optional(),
  })).max(5_000).optional(),
  stageGoal: z.enum(['spec_pr', 'spec_and_implement', 'local_branch']).default('spec_pr'),
  waveSize: z.number().int().min(3).max(30).optional(),
  maxParallelWaves: z.number().int().min(1).max(8).optional(),
  syncStaleLedger: z.boolean().optional(),
  staleCaseIds: z.array(z.string().trim().min(1).max(32)).max(500).optional(),
  syncLabels: z.boolean().optional(),
  preferredNode: z.string().trim().min(1).max(128).optional(),
  note: z.string().max(4_096).optional(),
  idempotencyKey: idSchema.optional(),
});

class HttpRequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function injectLocalTokenMeta(html: string, token: string | null | undefined): string {
  if (!token) return html;
  const escaped = token
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
  const meta = `<meta name="agent-loop-local-token" content="${escaped}">\n`;
  const idx = html.indexOf('</head>');
  return idx === -1 ? html : `${html.slice(0, idx)}${meta}${html.slice(idx)}`;
}

function formatZodError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return '请求参数校验失败';
  const path = first.path.join('.');
  return path ? `${path}: ${first.message}` : first.message;
}

function mapApprovalCommandError(error: unknown): { status: number; message: string } {
  if (error instanceof z.ZodError) return { status: 400, message: formatZodError(error) };
  const msg = errorMessage(error);
  if (/not authorized/i.test(msg)) return { status: 403, message: msg };
  if (/Unknown task/i.test(msg)) return { status: 404, message: msg };
  if (/expired|already received|does not belong/i.test(msg)) return { status: 409, message: msg };
  if (/closing/i.test(msg)) return { status: 503, message: msg };
  return { status: 400, message: msg };
}

function mapTrustCommandError(error: unknown): { status: number; message: string } {
  if (error instanceof z.ZodError) return { status: 400, message: formatZodError(error) };
  const msg = errorMessage(error);
  if (/Unknown business task/i.test(msg)) return { status: 404, message: msg };
  if (/closing/i.test(msg)) return { status: 503, message: msg };
  return { status: 400, message: msg };
}

function mapDecisionCommandError(error: unknown): { status: number; message: string } {
  if (error instanceof z.ZodError) return { status: 400, message: formatZodError(error) };
  const msg = errorMessage(error);
  if (/closing/i.test(msg)) return { status: 503, message: msg };
  return { status: 400, message: msg };
}

async function readOptionalJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new HttpRequestError(413, '请求体超过允许大小限制（64 KB）');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  const contentType = (request.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpRequestError(415, '请求必须使用 application/json 格式');
  }
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, '请求体不是有效的 JSON');
  }
}

async function readJsonBody(request: IncomingMessage, maxBytes = MAX_JSON_BODY_BYTES): Promise<unknown> {
  const contentType = (request.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpRequestError(415, '请求必须使用 application/json 格式');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new HttpRequestError(413, `请求体超过允许大小限制（${Math.round(maxBytes / 1024)} KB）`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) throw new HttpRequestError(400, '请求体不能为空');
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpRequestError(400, '请求体不是有效的 JSON');
  }
}

export async function startDashboard(options: DashboardServerOptions) {
  const execution = options.execution ?? new LiveExecution();
  const authGuard = options.authGuard ?? new LoopbackCsrfGuard();
  const listenHost = options.host ?? '0.0.0.0';
  const networkAddresses = () => Object.values(networkInterfaces()).flatMap(addresses => (addresses ?? []).filter(address => address.family === 'IPv4' && !address.internal).map(address => address.address));
  let store: ControlPlaneStore | null = null;
  const clients = new Set<ServerResponse>();
  let dashboardReader: ProjectDashboardReader | null = null;
  const coordinatorExecSource = options.coordinatorExecution ?? (() => options.config?.execution.coordinator ?? null);
  const readerFor = (db: ControlPlaneStore) =>
    dashboardReader ??= new ProjectDashboardReader(db, execution, options.dataDir, options.watchdog, coordinatorExecSource);
  const serverEpoch = randomUUID();
  let snapshotRevision = 0;
  let readModelCache: (ReturnType<ProjectDashboardReader['overview']> & {
    overview: ReturnType<ProjectDashboardReader['overview']>;
    dataVersion: number;
    localChanges: number;
    planRevision: number;
    watchdogRevision: number;
    diagnosticsFp: string;
    diagnostics: DiagnosticEntry[];
    hasPendingDelivery: boolean;
    minuteBucket: number;
    etag: string;
    snapshotTail: Buffer;
    projectsBuffer: Buffer;
  }) | null = null;
  const emptyOverview: ReturnType<ProjectDashboardReader['overview']> = {
    tasks: [], projects: [], businessTasks: [], unassociatedWorkers: [], openDecisions: [], recentDecisions: [], pendingNativeApprovals: [],
  };
  const unsubscribeControlCache = execution.subscribeControlEvents(event => {
    if (
      event.kind === 'decision_updated'
      || event.kind === 'trust_updated'
      || event.kind === 'policy_updated'
      || event.kind === 'message_queued'
      || event.kind === 'effort_updated'
    ) {
      readModelCache = null;
      dashboardReader?.invalidate();
    }
  });
  const readStore = () => {
    if (!store && existsSync(join(options.dataDir, 'tasks.sqlite'))) store = new ControlPlaneStore(options.dataDir, { readOnly: true });
    return store;
  };
  readStore();
  const json = (response: ServerResponse, status: number, value: unknown) => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  };
  const readModel = () => {
    const db = readStore();
    const overview = db ? readerFor(db).overview() : emptyOverview;
    const dataVersion = db?.dataVersion() ?? 0;
    const localChanges = db?.localChangeCount() ?? 0;
    const planRevision = execution.planRevision();
    const watchdogRevision = options.watchdog?.revision() ?? 0;
    const nowMs = Date.now();
    const minuteBucket = Math.floor(nowMs / 60_000);
    if (
      readModelCache
      && readModelCache.overview === overview
      && readModelCache.planRevision === planRevision
      && readModelCache.watchdogRevision === watchdogRevision
      && (!readModelCache.hasPendingDelivery || readModelCache.minuteBucket === minuteBucket)
    ) {
      if (readModelCache.dataVersion === dataVersion && readModelCache.localChanges === localChanges) {
        return readModelCache;
      }
      const diagnosticsFp = db?.diagnosticsFingerprint() ?? '';
      if (readModelCache.diagnosticsFp === diagnosticsFp) {
        readModelCache.dataVersion = dataVersion;
        readModelCache.localChanges = localChanges;
        return readModelCache;
      }
    }
    const diagnosticsFp = db?.diagnosticsFingerprint() ?? '';
    const diagnostics = db?.diagnostics() ?? [];
    const projectConfigs = options.getProjectConfigs?.() ?? options.config?.projects ?? [];
    let issueLabelsByKey: Map<string, string[]> | undefined;
    if (db) {
      try {
        issueLabelsByKey = db.projects.issueLabelsMap();
      } catch {
        issueLabelsByKey = undefined;
      }
    }
    const deliveryQueues = buildDeliveryQueues({
      projects: overview.projects,
      businessTasks: overview.businessTasks,
      projectConfigs,
      issueLabelsByKey,
      workerSlots: options.getWorkerSlotStatus?.(),
      nowMs,
    });
    const stats = buildDashboardStats({
      nowMs,
      tasks: overview.tasks,
      businessTasks: overview.businessTasks,
      openDecisions: overview.openDecisions,
      recentDecisions: overview.recentDecisions,
      deliveryQueues,
    });
    const workerProfiles = (options.config?.execution.worker ?? []).map(p => ({
      backend: p.backend,
      node: p.node ?? 'local',
      model: p.model,
      reasoningEffort: p.reasoningEffort,
    }));
    const dcPolicy = projectConfigs[0]?.dispatchContext;
    const workerGovernance = {
      contextQuotaK: 40,
      workerRecordLimit: dcPolicy?.workerRecordLimit ?? 12,
      workerPinnedRecordLimit: dcPolicy?.workerPinnedRecordLimit ?? 4,
      recordTextLimit: dcPolicy?.recordTextLimit ?? 1200,
      autoHandoffBundle: dcPolicy?.includePredecessorHandoff ?? true,
      enforceReadonlyRole: true,
      readOnlyEnforcement: 'default_for_research',
      specSource: projectConfigs[0]?.workerPromptPath ?? '默认项目配置文件热生效',
      workerPromptSource: projectConfigs[0]?.workerPromptPath ?? '默认项目配置文件热生效',
    };
    const hasPendingDelivery = deliveryQueues.some(queue => queue.totalPendingCount > 0);
    const projectsJson = JSON.stringify(overview.projects);
    const btaSummary = options.bugToAutotest?.summary() ?? null;
    const snapshotTail = Buffer.from(
      ',"intakeRulesConfigured":' + (options.intakeRules ? 'true' : 'false')
      + ',"remoteNodesConfigured":' + (options.remoteNodes ? 'true' : 'false')
      + ',"bugToAutotestConfigured":' + (btaSummary?.configured ? 'true' : 'false')
      + ',"bugToAutotestSummary":' + JSON.stringify(btaSummary)
      + ',"tasks":' + JSON.stringify(overview.tasks)
      + ',"projects":' + projectsJson
      + ',"businessTasks":' + JSON.stringify(overview.businessTasks)
      + ',"unassociatedWorkers":' + JSON.stringify(overview.unassociatedWorkers)
      + ',"openDecisions":' + JSON.stringify(overview.openDecisions)
      + ',"recentDecisions":' + JSON.stringify(overview.recentDecisions)
      + ',"pendingNativeApprovals":' + JSON.stringify(overview.pendingNativeApprovals)
      + ',"deliveryQueues":' + JSON.stringify(deliveryQueues)
      + ',"stats":' + JSON.stringify(stats)
      + ',"workerProfiles":' + JSON.stringify(workerProfiles)
      + ',"workerGovernance":' + JSON.stringify(workerGovernance)
      + ',"diagnostics":' + JSON.stringify(diagnostics)
      + '}',
    );
    const etag = `"${serverEpoch}-${++snapshotRevision}"`;
    readModelCache = {
      overview,
      dataVersion,
      localChanges,
      planRevision,
      watchdogRevision,
      diagnosticsFp,
      diagnostics,
      hasPendingDelivery,
      minuteBucket,
      etag,
      snapshotTail,
      projectsBuffer: Buffer.from(projectsJson),
      ...overview,
    };
    return readModelCache;
  };
  const server = createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('x-content-type-options', 'nosniff');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('content-security-policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    const host = request.headers.host ?? '';
    const address = server.address();
    const port = address && typeof address !== 'string' ? address.port : options.port;
    const allowedHosts = ['127.0.0.1', 'localhost', '[::1]', ...(listenHost === '0.0.0.0' ? ['0.0.0.0', hostname(), hostname().split('.')[0], ...networkAddresses()] : [])].map(name => name + ':' + port);
    if (!allowedHosts.includes(host) || (request.headers.origin && request.headers.origin !== 'http://' + host)) {
      json(response, 403, { error: '仅允许监听地址上的同源访问' }); return;
    }
    const url = new URL(request.url ?? '/', 'http://' + host);
    const method = request.method ?? 'GET';
    const authCtx: ClientAuthContext = { request, host, port };
    const requireAuthorizedWrite = (): Extract<ClientAuthResult, { ok: true }> | null => {
      const auth = authGuard.authorizeWrite(authCtx);
      if (!auth.ok) {
        json(response, auth.status, { error: auth.error });
        return null;
      }
      return auth;
    };

    if (url.pathname === '/api/intake-rules') {
      if (method === 'GET') {
        try {
          if (!options.intakeRules) {
            json(response, 200, {
              configured: false,
              editable: false,
              readonlyReason: '当前以独立只读模式运行，未绑定本地运行时配置文件。',
              pollIntervalMs: 30_000,
              hasGitHubToken: false,
              projects: [],
            });
            return;
          }
          const editable = authGuard.isWritableClient(authCtx);
          const readonlyReason = editable
            ? null
            : '当前通过非本机地址访问，仅支持查看规则；请在本机 http://127.0.0.1:' + port + ' 打开看板进行修改。';
          json(response, 200, options.intakeRules.snapshot(readStore(), { editable, readonlyReason }));
        } catch (error) {
          json(response, 500, { error: errorMessage(error) });
        }
        return;
      }
      if (method === 'PUT') {
        if (!requireAuthorizedWrite()) return;
        if (!options.intakeRules) {
          json(response, 403, { error: '当前看板未绑定运行时配置文件，无法保存接单规则' });
          return;
        }
        try {
          const body = await readJsonBody(request);
          let sawPolicyEvent = false;
          const unsubPolicy = execution.subscribeControlEvents(event => {
            if (event.kind === 'policy_updated') sawPolicyEvent = true;
          });
          let result: SaveIntakeRulesResult;
          try {
            result = await options.intakeRules.save(readStore(), body);
          } finally {
            unsubPolicy();
          }
          readModelCache = null;
          dashboardReader?.invalidate();
          if (!sawPolicyEvent) {
            execution.publishControlEvent({ kind: 'policy_updated', projectId: result.project.id });
          }
          json(response, 200, result);
        } catch (error) {
          if (error instanceof HttpRequestError) {
            json(response, error.status, { error: error.message });
          } else {
            json(response, 400, { error: errorMessage(error) });
          }
        }
        return;
      }
      response.setHeader('allow', 'GET, PUT');
      json(response, 405, { error: '不支持的请求方法' });
      return;
    }

    if (url.pathname === '/api/intake-rules/preview') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '仅支持 POST 试跑预览' });
        return;
      }
      if (!requireAuthorizedWrite()) return;
      if (!options.intakeRules) {
        json(response, 403, { error: '当前看板未绑定运行时配置文件，无法预览接单规则' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = options.intakeRules.preview(readStore(), body);
        json(response, 200, result);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          json(response, 400, { error: errorMessage(error) });
        }
      }
      return;
    }

    if (url.pathname === '/api/remote-nodes') {
      if (method === 'GET') {
        try {
          if (!options.remoteNodes) {
            json(response, 200, {
              configured: false,
              editable: false,
              readonlyReason: '当前以独立只读模式运行，未绑定本地运行时配置文件。',
              localLanIps: networkAddresses(),
              mcpCallback: { listenHost: '0.0.0.0', listenPort: 0, publicHost: '' },
              projects: [],
              nodes: [],
            });
            return;
          }
          const editable = authGuard.isWritableClient(authCtx);
          const readonlyReason = editable
            ? null
            : '当前通过非本机地址访问，仅支持查看配置；请在本机 http://127.0.0.1:' + port + ' 打开看板进行修改。';
          json(response, 200, options.remoteNodes.snapshot({ editable, readonlyReason }));
        } catch (error) {
          json(response, 500, { error: errorMessage(error) });
        }
        return;
      }
      if (method === 'PUT') {
        if (!requireAuthorizedWrite()) return;
        if (!options.remoteNodes) {
          json(response, 403, { error: '当前看板未绑定运行时配置文件，无法保存远端节点配置' });
          return;
        }
        try {
          const body = await readJsonBody(request);
          const result = await options.remoteNodes.save(body, { editable: true, readonlyReason: null });
          readModelCache = null;
          dashboardReader?.invalidate();
          execution.publishControlEvent({ kind: 'policy_updated', projectId: '' });
          json(response, 200, result);
        } catch (error) {
          if (error instanceof HttpRequestError) {
            json(response, error.status, { error: error.message });
          } else {
            json(response, 400, { error: errorMessage(error) });
          }
        }
        return;
      }
      response.setHeader('allow', 'GET, PUT');
      json(response, 405, { error: '不支持的请求方法' });
      return;
    }

    if (url.pathname === '/api/remote-nodes/probe') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '仅支持 POST 连通性测试' });
        return;
      }
      if (!requireAuthorizedWrite()) return;
      if (!options.remoteNodes) {
        json(response, 403, { error: '当前看板未绑定运行时配置文件，无法执行连通性测试' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = await options.remoteNodes.probe(body);
        json(response, 200, result);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          json(response, 400, { error: errorMessage(error) });
        }
      }
      return;
    }

    if (url.pathname === '/api/remote-nodes/skills/check') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '仅支持 POST 技能漂移检测' });
        return;
      }
      if (!requireAuthorizedWrite()) return;
      if (!options.remoteNodes?.checkSkills) {
        json(response, 503, { error: '当前运行环境未启用远端节点技能漂移检测' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = await options.remoteNodes.checkSkills(body);
        json(response, 200, result);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          json(response, 400, { error: errorMessage(error) });
        }
      }
      return;
    }

    if (url.pathname === '/api/remote-nodes/skills/sync') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '仅支持 POST 技能同步' });
        return;
      }
      if (!requireAuthorizedWrite()) return;
      if (!options.remoteNodes?.syncSkills) {
        json(response, 503, { error: '当前运行环境未启用远端节点技能同步' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const result = await options.remoteNodes.syncSkills(body);
        json(response, 200, result);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          json(response, 400, { error: errorMessage(error) });
        }
      }
      return;
    }

    if (url.pathname === '/api/v1/bug-to-autotest') {
      if (method !== 'GET') {
        response.setHeader('allow', 'GET');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      try {
        if (!options.bugToAutotest) {
          json(response, 200, {
            configured: false,
            editable: false,
            readonlyReason: '当前以独立只读模式运行，未绑定缺陷转自动化用例扫描控制器。',
            selectedProjectId: null,
            projects: [],
          });
          return;
        }
        const editable = authGuard.isWritableClient(authCtx);
        const readonlyReason = editable
          ? null
          : '当前通过非本机地址访问，仅支持查看补测候选队列与台账概览；请在本机 http://127.0.0.1:' + port + ' 打开看板发起扫描或派单。';
        const rawProjectId = url.searchParams.get('projectId')?.trim() || undefined;
        const result = await options.bugToAutotest.snapshot({
          ...(rawProjectId ? { projectId: rawProjectId } : {}),
          editable,
          readonlyReason,
          store: readStore(),
        });
        readModelCache = null;
        json(response, 200, result);
      } catch (error) {
        json(response, 500, { error: errorMessage(error) });
      }
      return;
    }

    if (url.pathname === '/api/v1/bug-to-autotest/scan') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '仅支持 POST 触发扫描' });
        return;
      }
      if (!requireAuthorizedWrite()) return;
      if (!options.bugToAutotest) {
        json(response, 503, { error: '当前环境未启用缺陷转自动化用例扫描服务' });
        return;
      }
      try {
        const body = await readOptionalJsonBody(request);
        const result = await options.bugToAutotest.scan(body, { editable: true, readonlyReason: null, store: readStore() });
        readModelCache = null;
        execution.publishControlEvent({ kind: 'policy_updated', projectId: result.selectedProjectId ?? '' });
        json(response, 200, result);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const msg = errorMessage(error);
          json(response, /正在执行扫描/.test(msg) ? 409 : 400, { error: msg });
        }
      }
      return;
    }

    const btaDispatchMatch = /^\/api\/v1\/projects\/([^/]+)\/bug-to-autotest\/dispatch$/.exec(url.pathname);
    if (btaDispatchMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.triggerBugToAutotest) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawProjectId: string;
      try {
        rawProjectId = decodeURIComponent(btaDispatchMatch[1]);
      } catch {
        json(response, 400, { error: '无效的项目标识' });
        return;
      }
      const parsedProjectId = idSchema.safeParse(rawProjectId);
      if (!parsedProjectId.success) {
        json(response, 400, { error: '无效的项目标识' });
        return;
      }
      try {
        const body = await readJsonBody(request, 1024 * 1024);
        const parsedBody = bugToAutotestDispatchBodySchema.safeParse(body);
        if (!parsedBody.success) {
          json(response, 400, { error: formatZodError(parsedBody.error) });
          return;
        }
        const receipt = await options.commands.triggerBugToAutotest({
          projectId: parsedProjectId.data,
          issueNumbers: parsedBody.data.issueNumbers,
          ...(parsedBody.data.issueSummaries ? { issueSummaries: parsedBody.data.issueSummaries } : {}),
          stageGoal: parsedBody.data.stageGoal,
          ...(parsedBody.data.waveSize !== undefined ? { waveSize: parsedBody.data.waveSize } : {}),
          ...(parsedBody.data.maxParallelWaves !== undefined ? { maxParallelWaves: parsedBody.data.maxParallelWaves } : {}),
          ...(parsedBody.data.syncStaleLedger !== undefined ? { syncStaleLedger: parsedBody.data.syncStaleLedger } : {}),
          ...(parsedBody.data.staleCaseIds ? { staleCaseIds: parsedBody.data.staleCaseIds } : {}),
          ...(parsedBody.data.syncLabels !== undefined ? { syncLabels: parsedBody.data.syncLabels } : {}),
          ...(parsedBody.data.preferredNode ? { preferredNode: parsedBody.data.preferredNode } : {}),
          ...(parsedBody.data.note !== undefined ? { note: parsedBody.data.note } : {}),
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
          ...(parsedBody.data.idempotencyKey ? { idempotencyKey: parsedBody.data.idempotencyKey } : {}),
        });
        readModelCache = null;
        dashboardReader?.invalidate();
        json(response, 202, receipt);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const msg = errorMessage(error);
          if (/Unknown project|Coordinator unavailable/i.test(msg)) json(response, 404, { error: msg });
          else if (/closing/i.test(msg)) json(response, 503, { error: msg });
          else json(response, 400, { error: msg });
        }
      }
      return;
    }

    if (url.pathname === '/api/v1/runtime/lifecycle') {
      if (method !== 'GET') {
        response.setHeader('allow', 'GET');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      if (!options.runtimeControl) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接运行时生命周期控制' });
        return;
      }
      try {
        json(response, 200, options.runtimeControl.getLifecycle());
      } catch (error) {
        json(response, 500, { error: errorMessage(error) });
      }
      return;
    }

    if (url.pathname === '/api/v1/runtime/shutdown') {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.runtimeControl) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接运行时生命周期控制' });
        return;
      }
      try {
        const body = await readOptionalJsonBody(request);
        const parsedBody = gracefulShutdownOptionsSchema.safeParse(body);
        if (!parsedBody.success) {
          json(response, 400, { error: formatZodError(parsedBody.error) });
          return;
        }
        const receipt = await options.runtimeControl.requestShutdown(parsedBody.data);
        json(response, 202, receipt);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          json(response, 400, { error: errorMessage(error) });
        }
      }
      return;
    }

    if (url.pathname === '/api/v1/inbox') {
      if (method !== 'GET') {
        response.setHeader('allow', 'GET');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      try {
        const rawProjectId = url.searchParams.get('projectId');
        let projectId: string | undefined;
        if (rawProjectId !== null && rawProjectId.trim().length > 0) {
          const parsedProjectId = idSchema.safeParse(rawProjectId.trim());
          if (!parsedProjectId.success) {
            json(response, 400, { error: '无效的项目标识' });
            return;
          }
          projectId = parsedProjectId.data;
        }
        const writable = authGuard.isWritableClient(authCtx);
        const access = authGuard.describeAccess
          ? authGuard.describeAccess(authCtx)
          : { writable, channel: writable ? 'local_web' : null };
        const db = readStore();
        const inbox = projectId
          ? (db
              ? readerFor(db).inbox(projectId)
              : { openDecisions: [], recentDecisions: [], pendingNativeApprovals: [], businessTasks: [] })
          : (() => {
              const model = readModel();
              return {
                openDecisions: model.openDecisions,
                recentDecisions: model.recentDecisions,
                pendingNativeApprovals: model.pendingNativeApprovals,
                businessTasks: model.businessTasks,
              };
            })();
        json(response, 200, { access, ...inbox });
      } catch (error) {
        json(response, 500, { error: errorMessage(error) });
      }
      return;
    }

    const decisionResolveMatch = /^\/api\/v1\/decisions\/([^/]+)\/resolve$/.exec(url.pathname);
    if (decisionResolveMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawDecisionId: string;
      try {
        rawDecisionId = decodeURIComponent(decisionResolveMatch[1]);
      } catch {
        json(response, 400, { error: '无效的决策标识' });
        return;
      }
      const parsedId = idSchema.safeParse(rawDecisionId);
      if (!parsedId.success) {
        json(response, 400, { error: '无效的决策标识' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const parsedBody = resolveDecisionBodySchema.safeParse(body);
        if (!parsedBody.success) {
          json(response, 400, { error: formatZodError(parsedBody.error) });
          return;
        }
        const mergedNoteParts = [
          parsedBody.data.customPlan ? `自定义方案：${parsedBody.data.customPlan}` : '',
          parsedBody.data.note?.trim() || '',
        ].filter(Boolean);
        const mergedNote = mergedNoteParts.length > 0 ? mergedNoteParts.join('\n') : undefined;
        const effectiveAction = parsedBody.data.customPlan && parsedBody.data.action === 'approve' && !parsedBody.data.optionId
          ? 'approve_with_edits'
          : parsedBody.data.action;

        if (parsedBody.data.reassignTo && options.commands.reassignDecisionIssue) {
          const reassignReceipt = await options.commands.reassignDecisionIssue({
            decisionId: parsedId.data,
            expectedVersion: parsedBody.data.expectedVersion,
            assignee: parsedBody.data.reassignTo,
            ...(parsedBody.data.customPlan ? { customPlan: parsedBody.data.customPlan } : {}),
            ...(parsedBody.data.note ? { note: parsedBody.data.note } : {}),
            resolveDecision: true,
            channel: auth.channel,
            actorIdentity: auth.actorIdentity,
            idempotencyKey: parsedBody.data.idempotencyKey ?? `http:${auth.channel}:${randomUUID()}`,
          });
          readModelCache = null;
          json(response, 200, { outcome: 'resolved', reassigned: reassignReceipt });
          return;
        }

        const result = await options.commands.resolveDecision({
          decisionId: parsedId.data,
          expectedVersion: parsedBody.data.expectedVersion,
          action: effectiveAction,
          ...(parsedBody.data.optionId !== undefined ? { optionId: parsedBody.data.optionId } : {}),
          ...(mergedNote !== undefined ? { note: mergedNote } : {}),
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
          idempotencyKey: parsedBody.data.idempotencyKey ?? `http:${auth.channel}:${randomUUID()}`,
        });
        if (result.outcome === 'resolved') {
          readModelCache = null;
          json(response, 200, result);
          return;
        }
        if (result.outcome === 'not_found') {
          json(response, 404, { error: '决策待办不存在', outcome: result.outcome, current: null });
          return;
        }
        const conflictMessage = result.outcome === 'already_resolved'
          ? '该决策待办已被处理或已关闭'
          : '该决策待办已更新至新版本，请刷新后重试';
        json(response, 409, { error: conflictMessage, outcome: result.outcome, current: result.current });
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const mapped = mapDecisionCommandError(error);
          json(response, mapped.status, { error: mapped.message });
        }
      }
      return;
    }

    const decisionGetMatch = /^\/api\/v1\/decisions\/([^/]+)$/.exec(url.pathname);
    if (decisionGetMatch?.[1]) {
      if (method !== 'GET') {
        response.setHeader('allow', 'GET');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      let rawDecisionId: string;
      try {
        rawDecisionId = decodeURIComponent(decisionGetMatch[1]);
      } catch {
        json(response, 400, { error: '无效的决策标识' });
        return;
      }
      const parsedId = idSchema.safeParse(rawDecisionId);
      if (!parsedId.success) {
        json(response, 400, { error: '无效的决策标识' });
        return;
      }
      try {
        const db = readStore();
        const decision = db?.decisions.getById(parsedId.data) ?? null;
        if (!decision) {
          json(response, 404, { error: '决策待办不存在' });
          return;
        }
        const deliveries = db!.decisions.listDeliveries(decision.id);
        json(response, 200, {
          decision: { ...decision, presentation: projectDecisionForDashboard(decision) },
          deliveries,
        });
      } catch (error) {
        json(response, 500, { error: errorMessage(error) });
      }
      return;
    }

    const approvalResolveMatch = /^\/api\/v1\/approvals\/([^/]+)\/resolve$/.exec(url.pathname);
    if (approvalResolveMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawRouteId: string;
      try {
        rawRouteId = decodeURIComponent(approvalResolveMatch[1]);
      } catch {
        json(response, 400, { error: '无效的审批标识' });
        return;
      }
      const parsedRouteId = idSchema.safeParse(rawRouteId);
      if (!parsedRouteId.success) {
        json(response, 400, { error: '无效的审批标识' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const parsedBody = resolveApprovalBodySchema.safeParse(body);
        if (!parsedBody.success) {
          json(response, 400, { error: formatZodError(parsedBody.error) });
          return;
        }
        const requestId = parsedBody.data.requestId ?? parsedRouteId.data;
        if (parsedBody.data.requestId !== undefined
          && parsedRouteId.data !== parsedBody.data.requestId
          && !parsedRouteId.data.startsWith('native:')) {
          json(response, 400, { error: '路径参数与请求体中的 requestId 不一致' });
          return;
        }
        await options.commands.resolveNativeApproval({
          taskId: parsedBody.data.taskId,
          requestId,
          epoch: parsedBody.data.epoch,
          threadId: parsedBody.data.threadId,
          turnId: parsedBody.data.turnId,
          decision: parsedBody.data.decision,
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        readModelCache = null;
        json(response, 200, { ok: true });
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const mapped = mapApprovalCommandError(error);
          json(response, mapped.status, { error: mapped.message });
        }
      }
      return;
    }

    const trustPatchMatch = /^\/api\/v1\/business-tasks\/([^/]+)\/trust$/.exec(url.pathname);
    if (trustPatchMatch?.[1]) {
      if (method !== 'PATCH') {
        response.setHeader('allow', 'PATCH');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawBusinessTaskId: string;
      try {
        rawBusinessTaskId = decodeURIComponent(trustPatchMatch[1]);
      } catch {
        json(response, 400, { error: '无效的业务任务标识' });
        return;
      }
      const parsedId = idSchema.safeParse(rawBusinessTaskId);
      const parsedBusinessTaskId = parsedId.success ? businessTaskIdSchema.safeParse(parsedId.data) : null;
      if (!parsedBusinessTaskId?.success) {
        json(response, 400, { error: '无效的业务任务标识' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const parsedBody = updateTrustBodySchema.safeParse(body);
        if (!parsedBody.success) {
          json(response, 400, { error: formatZodError(parsedBody.error) });
          return;
        }
        const businessTask = await options.commands.updateBusinessTaskTrust({
          businessTaskId: parsedBusinessTaskId.data,
          trustLevel: parsedBody.data.trustLevel,
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        readModelCache = null;
        json(response, 200, { businessTask });
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const mapped = mapTrustCommandError(error);
          json(response, mapped.status, { error: mapped.message });
        }
      }
      return;
    }

    const actorRecoverMatch = /^\/api\/v1\/actors\/([^/]+)\/recover$/.exec(url.pathname);
    if (actorRecoverMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.recoverActor) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawTaskId: string;
      try { rawTaskId = decodeURIComponent(actorRecoverMatch[1]); }
      catch { json(response, 400, { error: '无效的任务标识' }); return; }
      const parsedTaskId = idSchema.safeParse(rawTaskId);
      if (!parsedTaskId.success) { json(response, 400, { error: '无效的任务标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = recoverActorBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const receipt = await options.commands.recoverActor({
          taskId: parsedTaskId.data,
          ...(parsedBody.data.clearUncertainThread !== undefined ? { clearUncertainThread: parsedBody.data.clearUncertainThread } : {}),
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        readModelCache = null;
        json(response, 200, receipt);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const msg = errorMessage(error);
          if (/Unknown task/i.test(msg)) json(response, 404, { error: '任务不存在' });
          else if (/closing/i.test(msg)) json(response, 503, { error: msg });
          else json(response, 400, { error: msg });
        }
      }
      return;
    }

    const reasoningEffortMatch = /^\/api\/(?:v1\/actors|tasks)\/([^/]+)\/reasoning-effort$/.exec(url.pathname);
    if (reasoningEffortMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.updateActorReasoningEffort) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawTaskId: string;
      try { rawTaskId = decodeURIComponent(reasoningEffortMatch[1]); }
      catch { json(response, 400, { error: '无效的任务标识' }); return; }
      const parsedTaskId = idSchema.safeParse(rawTaskId);
      if (!parsedTaskId.success) { json(response, 400, { error: '无效的任务标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = updateReasoningEffortBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const receipt = await options.commands.updateActorReasoningEffort({
          taskId: parsedTaskId.data,
          reasoningEffort: parsedBody.data.reasoningEffort,
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        readModelCache = null;
        dashboardReader?.invalidate();
        json(response, 200, receipt);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else if (error instanceof ActorCommandError) {
          json(response, error.statusCode, { error: error.message });
        } else {
          const msg = errorMessage(error);
          if (/Unknown task/i.test(msg)) json(response, 404, { error: '任务不存在' });
          else if (/closing/i.test(msg)) json(response, 503, { error: msg });
          else json(response, 400, { error: msg });
        }
      }
      return;
    }

    const actorMessageMatch = /^\/api\/v1\/actors\/([^/]+)\/messages$/.exec(url.pathname);
    if (actorMessageMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.sendActorMessage) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawTaskId: string;
      try { rawTaskId = decodeURIComponent(actorMessageMatch[1]); }
      catch { json(response, 400, { error: '无效的任务标识' }); return; }
      const parsedTaskId = idSchema.safeParse(rawTaskId);
      if (!parsedTaskId.success) { json(response, 400, { error: '无效的任务标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = sendActorMessageBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const receipt = await options.commands.sendActorMessage({
          taskId: parsedTaskId.data,
          text: parsedBody.data.text,
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
          ...(parsedBody.data.idempotencyKey !== undefined ? { idempotencyKey: parsedBody.data.idempotencyKey } : {}),
          ...(parsedBody.data.interruptCurrentTurn !== undefined ? { interruptCurrentTurn: parsedBody.data.interruptCurrentTurn } : {}),
        });
        readModelCache = null;
        json(response, 202, receipt);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const msg = errorMessage(error);
          if (/Unknown task/i.test(msg)) json(response, 404, { error: '任务不存在' });
          else if (/closing/i.test(msg)) json(response, 503, { error: msg });
          else json(response, 400, { error: msg });
        }
      }
      return;
    }

    const decisionReassignMatch = /^\/api\/v1\/decisions\/([^/]+)\/reassign$/.exec(url.pathname);
    if (decisionReassignMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.reassignDecisionIssue) {
        json(response, 503, { error: '当前控制平面未启用就地转派能力' });
        return;
      }
      let rawDecisionId: string;
      try { rawDecisionId = decodeURIComponent(decisionReassignMatch[1]); }
      catch { json(response, 400, { error: '无效的决策标识' }); return; }
      const parsedId = idSchema.safeParse(rawDecisionId);
      if (!parsedId.success) { json(response, 400, { error: '无效的决策标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = reassignDecisionBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const receipt = await options.commands.reassignDecisionIssue({
          decisionId: parsedId.data,
          expectedVersion: parsedBody.data.expectedVersion,
          assignee: parsedBody.data.assignee,
          ...(parsedBody.data.note !== undefined ? { note: parsedBody.data.note } : {}),
          ...(parsedBody.data.customPlan !== undefined ? { customPlan: parsedBody.data.customPlan } : {}),
          ...(parsedBody.data.resolveDecision !== undefined ? { resolveDecision: parsedBody.data.resolveDecision } : {}),
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
          idempotencyKey: parsedBody.data.idempotencyKey ?? `http:${auth.channel}:${randomUUID()}`,
        });
        readModelCache = null;
        json(response, 200, receipt);
      } catch (error) {
        if (error instanceof ActorCommandError) json(response, error.statusCode, { error: error.message });
        else if (error instanceof HttpRequestError) json(response, error.status, { error: error.message });
        else json(response, 400, { error: errorMessage(error) });
      }
      return;
    }

    if (url.pathname === '/api/v1/github/assignees') {
      if (method !== 'GET') {
        response.setHeader('allow', 'GET');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const projectId = url.searchParams.get('projectId')?.trim() || undefined;
      const repository = url.searchParams.get('repo')?.trim() || undefined;
      const refresh = url.searchParams.get('refresh') === '1' || url.searchParams.get('refresh') === 'true';
      try {
        if (options.commands?.listGitHubAssignees) {
          const result = await options.commands.listGitHubAssignees({
            ...(projectId ? { projectId } : {}),
            ...(repository ? { repository } : {}),
            refresh,
          });
          json(response, 200, result);
          return;
        }
        // Fallback when dashboard runs standalone without commandPort
        const db = readStore();
        const assignees: Array<{ login: string; name: null; avatarUrl: null }> = [];
        const seen = new Set<string>();
        if (db) {
          const pids = projectId ? [projectId] : db.projects.projectIds();
          for (const pid of pids) {
            const st = db.projects.project(pid);
            if (!st) continue;
            for (const iss of st.issues) {
              if (repository && iss.repository.toLowerCase() !== repository.toLowerCase()) continue;
              for (const login of iss.assignees) {
                const k = login.toLowerCase();
                if (seen.has(k)) continue;
                seen.add(k);
                assignees.push({ login, name: null, avatarUrl: null });
              }
            }
          }
        }
        json(response, 200, { repository: repository ?? null, assignees, syncedAt: Date.now(), source: 'local_fallback' });
      } catch (error) {
        json(response, 500, { error: errorMessage(error) });
      }
      return;
    }

    const actorReassignMatch = /^\/api\/v1\/actors\/([^/]+)\/reassign$/.exec(url.pathname);
    if (actorReassignMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.reassignWorker) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接节点改派通道' });
        return;
      }
      let rawTaskId: string;
      try { rawTaskId = decodeURIComponent(actorReassignMatch[1]); }
      catch { json(response, 400, { error: '无效的任务标识' }); return; }
      const parsedTaskId = idSchema.safeParse(rawTaskId);
      if (!parsedTaskId.success) { json(response, 400, { error: '无效的任务标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = reassignWorkerBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const receipt = await options.commands.reassignWorker({
          taskId: parsedTaskId.data,
          targetNode: parsedBody.data.targetNode,
          ...(parsedBody.data.targetBackend !== undefined ? { targetBackend: parsedBody.data.targetBackend } : {}),
          ...(parsedBody.data.targetModel !== undefined ? { targetModel: parsedBody.data.targetModel } : {}),
          ...(parsedBody.data.targetReasoningEffort !== undefined ? { targetReasoningEffort: parsedBody.data.targetReasoningEffort } : {}),
          ...(parsedBody.data.carryHandoffBundle !== undefined ? { carryHandoffBundle: parsedBody.data.carryHandoffBundle } : {}),
          ...(parsedBody.data.reason !== undefined ? { reason: parsedBody.data.reason } : {}),
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        readModelCache = null;
        json(response, 200, receipt);
      } catch (error) {
        if (error instanceof ActorCommandError) json(response, error.statusCode, { error: error.message });
        else if (error instanceof HttpRequestError) json(response, error.status, { error: error.message });
        else json(response, 400, { error: errorMessage(error) });
      }
      return;
    }

    const actorControlMatch = /^\/api\/v1\/actors\/([^/]+)\/control$/.exec(url.pathname);
    if (actorControlMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.controlActor) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawTaskId: string;
      try { rawTaskId = decodeURIComponent(actorControlMatch[1]); }
      catch { json(response, 400, { error: '无效的任务标识' }); return; }
      const parsedTaskId = idSchema.safeParse(rawTaskId);
      if (!parsedTaskId.success) { json(response, 400, { error: '无效的任务标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = controlActorBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const receipt = await options.commands.controlActor({
          taskId: parsedTaskId.data,
          action: parsedBody.data.action,
          ...(parsedBody.data.reason !== undefined ? { reason: parsedBody.data.reason } : {}),
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        readModelCache = null;
        json(response, 200, receipt);
      } catch (error) {
        if (error instanceof ActorCommandError) {
          json(response, error.statusCode, { error: error.message });
        } else if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else {
          const msg = errorMessage(error);
          if (/Unknown task/i.test(msg)) json(response, 404, { error: '任务不存在' });
          else if (/closing/i.test(msg)) json(response, 503, { error: msg });
          else json(response, 400, { error: msg });
        }
      }
      return;
    }

    const deliveryActionMatch = /^\/api\/v1\/projects\/([^/]+)\/delivery-actions$/.exec(url.pathname);
    if (deliveryActionMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.triggerDeliveryAction) {
        json(response, 503, { error: '当前看板以只读观测模式运行，未连接控制平面命令通道' });
        return;
      }
      let rawProjectId: string;
      try {
        rawProjectId = decodeURIComponent(deliveryActionMatch[1]);
      } catch {
        json(response, 400, { error: '无效的项目标识' });
        return;
      }
      const parsedProjectId = idSchema.safeParse(rawProjectId);
      if (!parsedProjectId.success) {
        json(response, 400, { error: '无效的项目标识' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const parsedBody = deliveryActionBodySchema.safeParse(body);
        if (!parsedBody.success) {
          json(response, 400, { error: formatZodError(parsedBody.error) });
          return;
        }
        const receipt = await options.commands.triggerDeliveryAction(
          parsedBody.data.action === 'trigger_batch'
            ? {
                kind: 'trigger_batch',
                projectId: parsedProjectId.data,
                ...(parsedBody.data.repository !== undefined ? { repository: parsedBody.data.repository } : {}),
                ...(parsedBody.data.businessTaskIds !== undefined ? { businessTaskIds: parsedBody.data.businessTaskIds } : {}),
                channel: auth.channel,
                actorIdentity: auth.actorIdentity,
                ...(parsedBody.data.idempotencyKey !== undefined ? { idempotencyKey: parsedBody.data.idempotencyKey } : {}),
              }
            : {
                kind: 'split_single',
                projectId: parsedProjectId.data,
                businessTaskId: parsedBody.data.businessTaskId,
                channel: auth.channel,
                actorIdentity: auth.actorIdentity,
                ...(parsedBody.data.idempotencyKey !== undefined ? { idempotencyKey: parsedBody.data.idempotencyKey } : {}),
              },
        );
        readModelCache = null;
        dashboardReader?.invalidate();
        json(response, 202, receipt);
      } catch (error) {
        if (error instanceof HttpRequestError) {
          json(response, error.status, { error: error.message });
        } else if (error instanceof DeliveryActionConflictError) {
          json(response, 409, { error: error.message });
        } else {
          const msg = errorMessage(error);
          if (/Unknown project|Unknown business task|Coordinator unavailable/i.test(msg)) {
            json(response, 404, { error: msg });
          } else if (/closing/i.test(msg)) {
            json(response, 503, { error: msg });
          } else {
            json(response, 400, { error: msg });
          }
        }
      }
      return;
    }

    if (url.pathname === '/api/v1/side-threads') {
      if (method === 'GET') {
        const scope = url.searchParams.get('scope') ?? undefined;
        const sideThreads = options.commands?.listSideThreads ? options.commands.listSideThreads(scope) : [];
        json(response, 200, { sideThreads, writable: Boolean(authGuard.getBootstrapToken?.(authCtx)) });
        return;
      }
      if (method === 'POST') {
        const auth = requireAuthorizedWrite();
        if (!auth) return;
        if (!options.commands?.createSideThread) {
          json(response, 503, { error: '当前环境未启用只读旁支会话服务' });
          return;
        }
        try {
          const body = await readJsonBody(request);
          const parsedBody = createSideThreadBodySchema.safeParse(body);
          if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
          const sideThread = await options.commands.createSideThread({
            scopeKey: parsedBody.data.scopeKey,
            ...(parsedBody.data.taskId !== undefined ? { taskId: parsedBody.data.taskId } : {}),
            ...(parsedBody.data.projectId !== undefined ? { projectId: parsedBody.data.projectId } : {}),
            anchorLabel: parsedBody.data.anchorLabel ?? '当前线程快照',
            contextSummary: parsedBody.data.contextSummary ?? '',
            ...(parsedBody.data.initialMessage !== undefined ? { initialMessage: parsedBody.data.initialMessage } : {}),
            channel: auth.channel,
            actorIdentity: auth.actorIdentity,
          });
          json(response, 201, { sideThread });
        } catch (error) {
          if (error instanceof HttpRequestError) json(response, error.status, { error: error.message });
          else if (/closing/i.test(errorMessage(error))) json(response, 503, { error: errorMessage(error) });
          else json(response, 400, { error: errorMessage(error) });
        }
        return;
      }
      response.setHeader('allow', 'GET, POST');
      json(response, 405, { error: '不支持的请求方法' });
      return;
    }

    const sideMessageMatch = /^\/api\/v1\/side-threads\/([^/]+)\/messages$/.exec(url.pathname);
    if (sideMessageMatch?.[1]) {
      if (method !== 'POST') {
        response.setHeader('allow', 'POST');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.sendSideThreadMessage) {
        json(response, 503, { error: '当前环境未启用只读旁支会话服务' });
        return;
      }
      let sideThreadId: string;
      try { sideThreadId = decodeURIComponent(sideMessageMatch[1]); }
      catch { json(response, 400, { error: '无效的旁支会话标识' }); return; }
      try {
        const body = await readJsonBody(request);
        const parsedBody = sendSideThreadMessageBodySchema.safeParse(body);
        if (!parsedBody.success) { json(response, 400, { error: formatZodError(parsedBody.error) }); return; }
        const sideThread = await options.commands.sendSideThreadMessage({
          sideThreadId,
          text: parsedBody.data.text,
          channel: auth.channel,
          actorIdentity: auth.actorIdentity,
        });
        json(response, 202, { sideThread });
      } catch (error) {
        const msg = errorMessage(error);
        if (error instanceof HttpRequestError) json(response, error.status, { error: error.message });
        else if (/不存在/.test(msg)) json(response, 404, { error: msg });
        else if (/正在响应/.test(msg)) json(response, 409, { error: msg });
        else if (/closing/i.test(msg)) json(response, 503, { error: msg });
        else json(response, 400, { error: msg });
      }
      return;
    }

    const sideDeleteMatch = /^\/api\/v1\/side-threads\/([^/]+)$/.exec(url.pathname);
    if (sideDeleteMatch?.[1]) {
      if (method !== 'DELETE') {
        response.setHeader('allow', 'DELETE');
        json(response, 405, { error: '不支持的请求方法' });
        return;
      }
      const auth = requireAuthorizedWrite();
      if (!auth) return;
      if (!options.commands?.deleteSideThread) {
        json(response, 503, { error: '当前环境未启用只读旁支会话服务' });
        return;
      }
      let sideThreadId: string;
      try { sideThreadId = decodeURIComponent(sideDeleteMatch[1]); }
      catch { json(response, 400, { error: '无效的旁支会话标识' }); return; }
      try {
        const removed = await options.commands.deleteSideThread(sideThreadId);
        if (!removed) { json(response, 404, { error: '旁支会话不存在或已丢弃' }); return; }
        json(response, 200, { removed: true, id: sideThreadId });
      } catch (error) {
        json(response, 500, { error: errorMessage(error) });
      }
      return;
    }

    if (method !== 'GET') { response.setHeader('allow', 'GET'); json(response, 405, { error: '调试面板只读' }); return; }
    if (url.pathname === '/') {
      const token = authGuard.getBootstrapToken?.(authCtx) ?? null;
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(injectLocalTokenMeta(dashboardHtml, token));
      return;
    }
    const assets = new Map([
      ['/app.css', { type: 'text/css; charset=utf-8', body: dashboardCss }],
      ['/app.js', { type: 'text/javascript; charset=utf-8', body: dashboardScript }],
    ]);
    const asset = assets.get(url.pathname);
    if (asset) { response.writeHead(200, { 'content-type': asset.type }); response.end(asset.body); return; }
    try {
      if (url.pathname === '/api/snapshot') {
        const model = readModel();
        const now = Date.now();
        const heartbeat = readStore()?.heartbeat() ?? null;
        const headers: Record<string, string> = {
          etag: model.etag,
          'x-dashboard-now': String(now),
          'x-runtime-heartbeat': heartbeat ? JSON.stringify(heartbeat) : 'null',
        };
        if (request.headers['if-none-match'] === model.etag) {
          response.writeHead(304, headers);
          response.end();
          return;
        }
        const prefix = Buffer.from(
          `{"dataDir":${JSON.stringify(options.dataDir)},"now":${now},"runtime":${headers['x-runtime-heartbeat']}`,
        );
        response.writeHead(200, {
          ...headers,
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(prefix.length + model.snapshotTail.length),
        });
        response.write(prefix);
        response.end(model.snapshotTail);
        return;
      }
      if (url.pathname === '/api/artifacts') {
        const requestedPath = url.searchParams.get('path') ?? '';
        const textResult = readManagedArtifact(options.dataDir, requestedPath);
        if (textResult.ok) {
          json(response, 200, textResult);
          return;
        }
        if (textResult.status === 415) {
          const imageMeta = readManagedImageMeta(options.dataDir, requestedPath);
          if (imageMeta.ok) {
            json(response, 200, imageMeta);
            return;
          }
          json(response, imageMeta.status, { error: imageMeta.error });
          return;
        }
        json(response, textResult.status, { error: textResult.error });
        return;
      }
      if (url.pathname === '/api/artifacts/raw') {
        const requestedPath = url.searchParams.get('path') ?? '';
        const imageResult = readManagedImageArtifact(options.dataDir, requestedPath);
        if (!imageResult.ok) {
          json(response, imageResult.status, { error: imageResult.error });
          return;
        }
        response.writeHead(200, {
          'content-type': imageResult.mimeType,
          'content-length': String(imageResult.data.byteLength),
          'content-disposition': 'inline',
        });
        response.end(imageResult.data);
        return;
      }
      if (url.pathname === '/api/projects') {
        const model = readModel();
        response.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(model.projectsBuffer.length),
          etag: model.etag,
        });
        response.end(model.projectsBuffer);
        return;
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(url.pathname);
      if (projectMatch?.[1]) {
        const projectId = decodeURIComponent(projectMatch[1]);
        const project = readModel().projects.find(candidate => candidate.id === projectId) ?? null;
        if (!project) { json(response, 404, { error: '项目不存在' }); return; }
        json(response, 200, project); return;
      }
      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname);
      if (taskMatch?.[1]) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const db = readStore();
        const detail = db ? await readerFor(db).taskDetail(taskId) : null;
        if (!detail) { json(response, 404, { error: '任务不存在' }); return; }
        const downloadsByInput = db
          ? db.mailbox.loadAttachmentDownloads(detail.inputs.map(input => input.id))
          : new Map();
        const attachmentsByInputId = new Map<string, Array<{
          name: string;
          kind: 'image' | 'file';
          previewUrl: string | null;
          artifactPath: string | null;
          sizeBytes: number | null;
          downloaded: boolean;
        }>>();
        for (const input of detail.inputs) {
          const downloadedMap = downloadsByInput.get(input.id);
          attachmentsByInputId.set(input.id, input.message.attachments.map(attachment => {
            const downloaded = downloadedMap?.get(attachment.key) ?? null;
            const artifactPath = toManagedRelativePath(options.dataDir, downloaded?.path);
            return {
              name: attachment.name,
              kind: attachment.kind,
              previewUrl: attachment.kind === 'image' && artifactPath
                ? `/api/artifacts/raw?path=${encodeURIComponent(artifactPath)}`
                : null,
              artifactPath,
              sizeBytes: downloaded?.size ?? null,
              downloaded: Boolean(downloaded),
            };
          }));
        }
        const timelineWithAttachments = detail.timeline.map(entry => {
          if (entry.type !== 'INPUT' || !entry.id.startsWith('input:')) return entry;
          const attachments = attachmentsByInputId.get(entry.id.slice('input:'.length));
          return attachments && attachments.length > 0 ? { ...entry, attachments } : entry;
        });
        json(response, 200, {
          inputs: detail.inputs.map(input => ({
            id: input.id,
            text: boundedDashboardText(input.message.text),
            createdAt: input.message.createdAt,
            origin: input.origin,
            status: input.status,
            error: input.error ? boundedDashboardText(input.error) : null,
            attachments: attachmentsByInputId.get(input.id) ?? [],
          })),
          outputs: detail.outputs.map(output => ({ id: output.id, task_id: output.task_id, text: boundedDashboardText(output.text), status: output.status, error: output.error ? boundedDashboardText(output.error) : null })), projectId: detail.projectId, task: detail.task,
          directChat: detail.directChat, currentPlan: detail.currentPlan,
          threadId: detail.threadId, cursor: detail.cursor ?? execution.cursor, history: detail.history, timeline: timelineWithAttachments, diagnostics: detail.diagnostics,
        }); return;
      }
      if (url.pathname !== '/api/events') { json(response, 404, { error: '未找到' }); return; }

      const hasTaskIdParam = url.searchParams.has('taskId');
      const taskId = url.searchParams.get('taskId');
      const after = request.headers['last-event-id'] ?? url.searchParams.get('after') ?? execution.cursor;

      if (hasTaskIdParam) {
        if (!taskId || typeof after !== 'string' || !/^[^:]+:\d+$/.test(after)) {
          json(response, 400, { error: '无效的任务或事件游标' });
          return;
        }
        const db = readStore();
        if (!db?.actors.findTask(taskId)) {
          json(response, 404, { error: '任务不存在' });
          return;
        }
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        response.write('retry: 1000\n\n');
        clients.add(response);
        let cursor = after;
        const threadId = url.searchParams.has('threadId') ? url.searchParams.get('threadId') || null : db.actors.task(taskId).threadId;
        let blocked = false;
        let lastKeepAlive = Date.now();
        let closed = false;
        let lastCheckedDataVersion = db.dataVersion();
        const pendingControl: ControlPlaneEvent[] = [];
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(timer);
          unsubscribe();
          unsubscribeControl();
          clients.delete(response);
        };
        const end = (event: string) => {
          finish();
          if (response.destroyed || response.writableEnded) return;
          response.end(event);
        };
        const writeControlEvent = (event: ControlPlaneEvent): boolean => {
          if (closed || response.destroyed || response.writableEnded) return false;
          if (!response.write('event: control\ndata: ' + JSON.stringify(event) + '\n\n')) {
            blocked = true;
            return false;
          }
          return true;
        };
        const flushControl = () => {
          while (!blocked && pendingControl.length > 0 && !closed && !response.destroyed && !response.writableEnded) {
            writeControlEvent(pendingControl.shift()!);
          }
        };
        const sendControl = (event: ControlPlaneEvent) => {
          if (closed || response.destroyed || response.writableEnded) { finish(); return; }
          if (blocked || pendingControl.length > 0) {
            if (pendingControl.length < 256) pendingControl.push(event);
            return;
          }
          writeControlEvent(event);
        };
        response.on('drain', () => {
          blocked = false;
          flushControl();
        });
        const send = () => {
          if (closed || response.destroyed || response.writableEnded) { finish(); return; }
          flushControl();
          if (blocked) { if (execution.since(cursor, taskId) === null || response.writableLength > 262144) end('event: reset\ndata: {}\n\n'); return; }
          try {
            const changes = execution.since(cursor, taskId);
            lastCheckedDataVersion = db.dataVersion();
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
        const unsubscribe = execution.subscribe(change => {
          if (change.event === null) {
            if (change.taskId && change.taskId !== taskId) return;
          } else if (change.event.taskId !== taskId) {
            const currentDataVersion = db.dataVersion();
            if (currentDataVersion !== lastCheckedDataVersion) {
              lastCheckedDataVersion = currentDataVersion;
              const task = db.actors.findTask(taskId);
              if (!task || task.threadId !== threadId) {
                end('event: reset\ndata: {}\n\n');
                return;
              }
            }
            if (!blocked) {
              const sep = cursor.lastIndexOf(':');
              if (sep > 0 && change.cursor.startsWith(cursor.slice(0, sep + 1)) && Number(cursor.slice(sep + 1)) + 1 === change.event.seq) {
                cursor = change.cursor;
              }
            }
            return;
          }
          send();
        });
        const unsubscribeControl = execution.subscribeControlEvents(event => sendControl(event));
        const timer = setInterval(send, 1_000);
        response.on('close', finish);
        response.on('finish', finish);
        response.on('error', () => { finish(); response.destroy(); });
        send();
      } else {
        response.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        response.write('retry: 1000\n\n');
        clients.add(response);
        let blocked = false;
        let lastKeepAlive = Date.now();
        let closed = false;
        const pendingControl: ControlPlaneEvent[] = [];
        const finish = () => {
          if (closed) return;
          closed = true;
          clearInterval(timer);
          unsubscribeControl();
          clients.delete(response);
        };
        const writeControlEvent = (event: ControlPlaneEvent): boolean => {
          if (closed || response.destroyed || response.writableEnded) return false;
          if (!response.write('event: control\ndata: ' + JSON.stringify(event) + '\n\n')) {
            blocked = true;
            return false;
          }
          return true;
        };
        const flushControl = () => {
          while (!blocked && pendingControl.length > 0 && !closed && !response.destroyed && !response.writableEnded) {
            writeControlEvent(pendingControl.shift()!);
          }
        };
        const sendControl = (event: ControlPlaneEvent) => {
          if (closed || response.destroyed || response.writableEnded) { finish(); return; }
          if (blocked || pendingControl.length > 0) {
            if (pendingControl.length < 256) pendingControl.push(event);
            return;
          }
          writeControlEvent(event);
        };
        response.on('drain', () => {
          blocked = false;
          flushControl();
        });
        const unsubscribeControl = execution.subscribeControlEvents(event => sendControl(event));
        const timer = setInterval(() => {
          if (closed || response.destroyed || response.writableEnded) { finish(); return; }
          flushControl();
          if (Date.now() - lastKeepAlive > 10_000 && !blocked) {
            lastKeepAlive = Date.now();
            blocked = !response.write(': heartbeat\n\n');
          }
        }, 1_000);
        response.on('close', finish);
        response.on('finish', finish);
        response.on('error', () => { finish(); response.destroy(); });
      }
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
    close() {
      closing ??= (async () => {
        try {
          await new Promise<void>((resolve, reject) => {
            server.close(error => error ? reject(error) : resolve());
            for (const client of clients) client.end();
            server.closeAllConnections();
          });
        } finally {
          unsubscribeControlCache();
          store?.close();
        }
      })();
      return closing;
    },
  };
}
