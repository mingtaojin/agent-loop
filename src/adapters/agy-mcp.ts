import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { z } from 'zod';
import { errorMessage } from '../domain.js';
import { isWildcardHost } from '../execution.js';
import {
  coordinatorHostToolNames,
  coordinatorToolCallSchema,
  hostToolNames,
  isHostToolNameForRole,
  toolDescription,
  workerHostToolNames,
  workerToolCallSchema,
  type HostToolName,
  type ProjectRole,
} from '../tools.js';

export const agyHostToolNames = hostToolNames;
export type AgyMcpToolName = HostToolName;

export interface AgyMcpSessionBinding {
  threadId: string | null;
  taskId: string | null;
  role: ProjectRole;
  connectionEpoch: string;
}

export interface AgyMcpServerConfig {
  type: 'http';
  name: string;
  url: string;
  headers: { name: string; value: string }[];
}

export interface AgyMcpToolCallInput {
  token: string;
  threadId: string | null;
  taskId: string | null;
  role: ProjectRole;
  connectionEpoch: string;
  callId: string;
  tool: AgyMcpToolName;
  arguments: unknown;
}

export type AgyMcpToolHandler = (input: AgyMcpToolCallInput) => Promise<unknown>;

export interface AgyMcpToolDefinition {
  name: AgyMcpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}

const maxRequestBodyBytes = 4 * 1024 * 1024;

export interface AgyMcpBridgeOptions {
  listenHost?: string;
  listenPort?: number;
  publicHost?: string;
}

function formatUrlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

const jsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0').optional(),
  id: z.union([z.string(), z.number().int(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const toolCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.unknown().optional(),
});

function toMcpInputSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _schema, ...rest } = z.toJSONSchema(schema, { io: 'input' }) as Record<string, unknown>;
  return 'type' in rest ? rest : { type: 'object', ...rest };
}

function buildRoleHostTools(
  role: ProjectRole,
  toolCallSchema: typeof coordinatorToolCallSchema | typeof workerToolCallSchema,
): readonly AgyMcpToolDefinition[] {
  return toolCallSchema.options.map(schema => {
    const name = schema.shape.tool.value;
    return {
      name,
      description: toolDescription(role, name),
      inputSchema: toMcpInputSchema(schema.shape.arguments),
    };
  });
}

export const agyCoordinatorHostTools = buildRoleHostTools('coordinator', coordinatorToolCallSchema);
export const agyWorkerHostTools = buildRoleHostTools('worker', workerToolCallSchema);

function extractRequestToken(request: IncomingMessage): { token: string | null; mismatch: boolean } {
  let headerToken: string | null = null;
  const auth = request.headers.authorization;
  if (typeof auth === 'string') {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match?.[1]) headerToken = match[1];
  }

  let pathToken: string | null = null;
  const rawUrl = request.url ?? '';
  const pathOnly = rawUrl.split('?', 1)[0] ?? '';
  if (pathOnly.startsWith('/mcp/')) {
    const segment = pathOnly.slice('/mcp/'.length);
    if (segment && !segment.includes('/')) {
      try {
        pathToken = decodeURIComponent(segment);
      } catch {
        pathToken = null;
      }
    }
  }

  if (headerToken !== null && pathToken !== null && headerToken !== pathToken) {
    return { token: null, mismatch: true };
  }
  return { token: headerToken ?? pathToken, mismatch: false };
}

function writeJson(response: ServerResponse, statusCode: number, body: unknown): void {
  if (response.writableEnded || response.destroyed) return;
  const encoded = Buffer.from(JSON.stringify(body), 'utf8');
  response.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(encoded.byteLength),
    'Cache-Control': 'no-store',
  });
  response.end(encoded);
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of request) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxRequestBodyBytes) {
      throw new Error('Request body exceeds maximum allowed size');
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export class AgyMcpBridge {
  private readonly serverNamePrefix = `agent_loop_${randomBytes(6).toString('hex')}`;
  private readonly ownPermissionToolNamesByRole: Readonly<Record<ProjectRole, ReadonlySet<string>>>;
  private readonly bindings = new Map<string, AgyMcpSessionBinding>();
  private onToolCall: AgyMcpToolHandler | undefined;
  private server: Server | undefined;
  private port: number | undefined;
  private starting: Promise<number> | undefined;
  private closing: Promise<void> | undefined;
  private closed = false;
  private readonly listenHost: string;
  private readonly listenPort: number;
  private readonly publicHost: string;

  constructor(onToolCall?: AgyMcpToolHandler, options: AgyMcpBridgeOptions = {}) {
    this.onToolCall = onToolCall;
    this.ownPermissionToolNamesByRole = {
      coordinator: new Set(coordinatorHostToolNames.map(tool => `mcp_${this.serverNameForRole('coordinator')}_${tool}`)),
      worker: new Set(workerHostToolNames.map(tool => `mcp_${this.serverNameForRole('worker')}_${tool}`)),
    };
    this.listenHost = options.listenHost ?? '127.0.0.1';
    this.listenPort = options.listenPort ?? 0;
    if (!Number.isInteger(this.listenPort) || this.listenPort < 0 || this.listenPort > 65535) {
      throw new Error(`Invalid Agy MCP listen port: ${this.listenPort}`);
    }
    const publicHost = options.publicHost ?? this.listenHost;
    if (isWildcardHost(publicHost)) {
      throw new Error(`Agy MCP bridge listening on ${this.listenHost} requires a reachable, non-wildcard publicHost`);
    }
    this.publicHost = publicHost;
  }

  serverNameForRole(role: ProjectRole): string {
    return `${this.serverNamePrefix}_${role}`;
  }

  setToolHandler(handler: AgyMcpToolHandler): void {
    this.onToolCall = handler;
  }

  isOwnMcpPermissionTool(toolName: string, role?: ProjectRole): boolean {
    if (role !== undefined) {
      return this.ownPermissionToolNamesByRole[role].has(toolName);
    }
    return this.ownPermissionToolNamesByRole.coordinator.has(toolName)
      || this.ownPermissionToolNamesByRole.worker.has(toolName);
  }

  async issueSessionServer(binding: {
    threadId?: string;
    taskId?: string;
    role?: ProjectRole;
    connectionEpoch: string;
  }): Promise<{ token: string; config: AgyMcpServerConfig }> {
    if (this.closed) throw new Error('Agy MCP bridge is closed');
    const port = await this.ensureListening();
    if (this.closed) throw new Error('Agy MCP bridge is closed');
    const token = randomBytes(32).toString('hex');
    const role: ProjectRole = binding.role ?? 'worker';
    this.bindings.set(token, {
      threadId: binding.threadId ?? null,
      taskId: binding.taskId ?? null,
      role,
      connectionEpoch: binding.connectionEpoch,
    });
    return {
      token,
      config: {
        type: 'http',
        name: this.serverNameForRole(role),
        url: `http://${formatUrlHost(this.publicHost)}:${port}/mcp/${token}`,
        headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
      },
    };
  }

  bindSession(token: string, threadId: string, taskId?: string): void {
    const binding = this.bindings.get(token);
    if (!binding) return;
    binding.threadId = threadId;
    if (taskId !== undefined) binding.taskId = taskId;
  }

  revokeSession(token: string): void {
    this.bindings.delete(token);
  }

  revokeAll(): void {
    this.bindings.clear();
  }

  async close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.bindings.clear();
    this.closing = (async () => {
      if (this.starting) {
        await this.starting.catch(() => undefined);
      }
      const server = this.server;
      this.server = undefined;
      this.port = undefined;
      this.starting = undefined;
      if (!server) return;
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections?.();
      });
    })();
    return this.closing;
  }

  private ensureListening(): Promise<number> {
    if (this.port !== undefined) return Promise.resolve(this.port);
    if (this.starting) return this.starting;
    const operation = new Promise<number>((resolve, reject) => {
      const server = createServer((request, response) => {
        void this.handleHttp(request, response).catch(error => {
          if (!response.headersSent) {
            writeJson(response, 500, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32603, message: errorMessage(error) },
            });
          } else {
            response.end();
          }
        });
      });
      const onError = (error: Error) => {
        this.starting = undefined;
        reject(error);
      };
      server.once('error', onError);
      server.listen(this.listenPort, this.listenHost.replace(/^\[(.*)\]$/, '$1'), () => {
        server.off('error', onError);
        const address = server.address() as AddressInfo | null;
        if (!address || typeof address.port !== 'number') {
          server.close();
          this.starting = undefined;
          reject(new Error(`Failed to bind Agy MCP server on ${this.listenHost}`));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolve(address.port);
      });
    });
    this.starting = operation;
    return operation;
  }

  private async handleHttp(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (this.closed) {
      writeJson(response, 503, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Host MCP bridge is closed' },
      });
      return;
    }

    if (request.method !== 'POST') {
      response.writeHead(405, { Allow: 'POST' });
      response.end();
      return;
    }

    const { token, mismatch } = extractRequestToken(request);
    const binding = !mismatch && token !== null ? this.bindings.get(token) : undefined;
    if (!token || !binding) {
      writeJson(response, 403, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32000, message: 'Forbidden: invalid or unknown session token' },
      });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(request);
    } catch (error) {
      writeJson(response, 413, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: errorMessage(error) },
      });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody || '{}');
    } catch {
      writeJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error: invalid JSON payload' },
      });
      return;
    }

    const parsed = jsonRpcRequestSchema.safeParse(parsedJson);
    if (!parsed.success) {
      writeJson(response, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      });
      return;
    }

    const { id, method, params } = parsed.data;
    if (id === undefined || id === null) {
      response.writeHead(202);
      response.end();
      return;
    }

    if (method === 'initialize') {
      writeJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'agent-loop-host', version: '0.1.0' },
        },
      });
      return;
    }

    if (method === 'ping') {
      writeJson(response, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      const tools = binding.role === 'worker' ? agyWorkerHostTools : agyCoordinatorHostTools;
      writeJson(response, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolCall = toolCallParamsSchema.safeParse(params);
      if (!toolCall.success) {
        writeJson(response, 200, {
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid tools/call parameters' },
        });
        return;
      }

      const { name, arguments: toolArguments } = toolCall.data;
      if (!isHostToolNameForRole(binding.role, name)) {
        writeJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: `Unsupported host tool: ${name}` }],
          },
        });
        return;
      }

      const currentBinding = this.bindings.get(token);
      if (!currentBinding) {
        writeJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Session token was revoked' }],
          },
        });
        return;
      }

      if (!this.onToolCall) {
        writeJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Host tool handler is unavailable' }],
          },
        });
        return;
      }

      try {
        const value = await this.onToolCall({
          token,
          threadId: currentBinding.threadId,
          taskId: currentBinding.taskId,
          role: currentBinding.role,
          connectionEpoch: currentBinding.connectionEpoch,
          callId: `mcp:${randomUUID()}`,
          tool: name,
          arguments: toolArguments ?? {},
        });
        writeJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: false,
            content: [{ type: 'text', text: JSON.stringify(value) }],
          },
        });
      } catch (error) {
        writeJson(response, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: errorMessage(error) }],
          },
        });
      }
      return;
    }

    writeJson(response, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}
