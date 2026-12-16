import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hostname, networkInterfaces } from 'node:os';
import { z } from 'zod';
import { ControlPlaneStore, type DiagnosticEntry } from '../storage/index.js';
import { businessLifecycleChangeSchema, errorMessage, idSchema } from '../domain.js';
import { WorkbenchCommandError, type WorkbenchCommands } from './commands.js';
import { LiveExecution } from './live-execution.js';
import { boundedDashboardText, dashboardEvent, ProjectDashboardReader } from './reader.js';
import { dashboardHtml, dashboardCss, dashboardScript } from './page.js';

const MAX_POST_BODY_BYTES = 262_144;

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
  action: z.enum(['release_uncertain', 'resume', 'pause']),
  reason: z.string().max(1_024).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
});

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

const respondDecisionBodySchema = z.strictObject({
  outcome: z.enum(['resolved', 'dismissed']).default('resolved'),
  selectedOptionId: idSchema.optional(),
  note: z.string().max(16_384).optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  mirrorToFeishu: z.boolean().default(true),
  interruptCurrentTurn: z.boolean().default(false),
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

export async function startDashboard(options: { execution?: LiveExecution; commands?: WorkbenchCommands; dataDir: string; port: number; host?: '127.0.0.1' | '0.0.0.0' }) {
  const execution = options.execution ?? new LiveExecution();
  const listenHost = options.host ?? '0.0.0.0';
  const networkAddresses = () => Object.values(networkInterfaces()).flatMap(addresses => (addresses ?? []).filter(address => address.family === 'IPv4' && !address.internal).map(address => address.address));
  let store: ControlPlaneStore | null = null;
  const clients = new Set<ServerResponse>();
  let dashboardReader: ProjectDashboardReader | null = null;
  const readerFor = (db: ControlPlaneStore) => dashboardReader ??= new ProjectDashboardReader(db, execution);
  let readModelCache: (ReturnType<ProjectDashboardReader['overview']> & { version: number; cursor: string; expiresAt: number; diagnostics: DiagnosticEntry[] }) | null = null;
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
    const now = Date.now();
    const db = readStore();
    const version = db?.dataVersion() ?? 0;
    if (readModelCache && readModelCache.version === version && readModelCache.cursor === execution.cursor && readModelCache.expiresAt > now) return readModelCache;
    const overview = db ? readerFor(db).overview() : { tasks: [], projects: [], businessTasks: [], unassociatedWorkers: [], decisions: [] };
    const diagnostics = db?.diagnostics() ?? [];
    readModelCache = { version, cursor: execution.cursor, expiresAt: now + 250, ...overview, diagnostics };
    return readModelCache;
  };
  const snapshot = () => {
    const now = Date.now();
    const db = readStore();
    const model = readModel();
    const heartbeat = db?.heartbeat() ?? null;
    return {
      dataDir: options.dataDir, now, runtime: heartbeat, interactive: Boolean(options.commands),
      tasks: model.tasks, projects: model.projects, businessTasks: model.businessTasks, unassociatedWorkers: model.unassociatedWorkers,
      decisions: model.decisions, diagnostics: model.diagnostics,
    };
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
    if (!allowedHosts.includes(host) || (request.headers.origin && request.headers.origin !== 'http://' + host)) {
      json(response, 403, { error: '仅允许监听地址上的同源访问' }); return;
    }
    const rawSecFetchSite = request.headers['sec-fetch-site'];
    if (rawSecFetchSite !== undefined) {
      const secFetchSite = Array.isArray(rawSecFetchSite) ? rawSecFetchSite[0] : rawSecFetchSite;
      if (secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        json(response, 403, { error: '拒绝跨站请求' }); return;
      }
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
          readModelCache = null;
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
          readModelCache = null;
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
          readModelCache = null;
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
          readModelCache = null;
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
          readModelCache = null;
          json(response, 200, result); return;
        }
        json(response, 404, { error: '未找到' }); return;
      } catch (error) {
        if (error instanceof HttpBodyError) { json(response, error.statusCode, { error: error.message }); return; }
        if (error instanceof WorkbenchCommandError) { json(response, error.statusCode, { error: error.message }); return; }
        if (error instanceof z.ZodError) { json(response, 400, { error: error.issues[0]?.message ?? '请求参数无效' }); return; }
        json(response, 500, { error: errorMessage(error) }); return;
      }
    }
    const assets = new Map([
      ['/', { type: 'text/html; charset=utf-8', body: dashboardHtml }],
      ['/app.css', { type: 'text/css; charset=utf-8', body: dashboardCss }],
      ['/app.js', { type: 'text/javascript; charset=utf-8', body: dashboardScript }],
    ]);
    const asset = assets.get(url.pathname);
    if (asset) { response.writeHead(200, { 'content-type': asset.type }); response.end(asset.body); return; }
    try {
      if (url.pathname === '/api/snapshot') { json(response, 200, snapshot()); return; }
      if (url.pathname === '/api/projects') {
        json(response, 200, readModel().projects); return;
      }
      const projectMatch = /^\/api\/projects\/([^/]+)$/.exec(url.pathname);
      if (projectMatch?.[1]) {
        const projectId = decodeURIComponent(projectMatch[1]);
        const project = readModel().projects.find(candidate => candidate.id === projectId) ?? null;
        if (!project) { json(response, 404, { error: '项目不存在' }); return; }
        json(response, 200, project); return;
      }
      const businessTaskMatch = /^\/api\/business-tasks\/([^/]+)$/.exec(url.pathname);
      if (businessTaskMatch?.[1]) {
        const businessTaskId = decodeURIComponent(businessTaskMatch[1]);
        const db = readStore();
        if (!db) { json(response, 404, { error: '业务任务不存在' }); return; }
        const detail = await readerFor(db).businessTaskDetail(businessTaskId);
        if (!detail) { json(response, 404, { error: '业务任务不存在' }); return; }
        json(response, 200, detail); return;
      }
      const taskMatch = /^\/api\/tasks\/([^/]+)$/.exec(url.pathname);
      if (taskMatch?.[1]) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const db = readStore();
        const tasks = db?.actors.tasks() ?? [];
        if (!db || !tasks.some(task => task.id === taskId)) { json(response, 404, { error: '任务不存在' }); return; }
        const detail = await readerFor(db).taskDetail(taskId, tasks);
        if (!detail) { json(response, 404, { error: '任务不存在' }); return; }
        json(response, 200, {
          inputs: detail.inputs.map(input => ({ id: input.id, text: boundedDashboardText(input.message.text), createdAt: input.message.createdAt, origin: input.origin, status: input.status, error: input.error ? boundedDashboardText(input.error) : null, attachments: input.message.attachments.map(attachment => ({ name: attachment.name, kind: attachment.kind })) })),
          outputs: detail.outputs.map(output => ({ id: output.id, task_id: output.task_id, text: boundedDashboardText(output.text), status: output.status, error: output.error ? boundedDashboardText(output.error) : null })),
          messages: detail.messages,
          decisions: detail.decisions,
          deliveryAudit: detail.deliveryAudit,
          projectId: detail.projectId, task: detail.task,
          threadId: detail.threadId, cursor: detail.cursor, history: detail.history, timeline: detail.timeline, diagnostics: detail.diagnostics,
        }); return;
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
            const memberIds = new Set<string>([business.coordinatorTaskId, ...business.workerTaskIds]);
            for (const change of changes) {
              cursor = change.cursor;
              if (!memberIds.has(change.event.taskId)) continue;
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
