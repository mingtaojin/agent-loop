import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgyAppServer,
  type AgyOptions,
  type AgyTitleRunInput,
  type AgyTransport,
  type AgyTransportFactory,
  type AgyTransportHandlers,
} from '../src/adapters/agy.js';
import {
  AgyMcpBridge,
  agyCoordinatorHostTools,
  agyWorkerHostTools,
  type AgyMcpServerConfig,
} from '../src/adapters/agy-mcp.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { RejectedInputError, UncertainOperationError } from '../src/domain.js';
import { InvalidExecutionProfileError } from '../src/execution.js';
import type { ExecutionEvent } from '../src/execution-events.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';

interface RecordedRpc {
  connection: number;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}

interface FakeConfigOption {
  id: string;
  currentValue: string;
  options: { value: string; name?: string }[];
}

interface FakeSession {
  sessionId: string;
  cwd: string;
  systemPromptAppend: string;
  mcpServers: AgyMcpServerConfig[];
  currentModel: string;
  currentThoughtLevel: string | null;
  currentMode: string;
  historyUpdates: Record<string, unknown>[];
  closed: boolean;
}

interface ActivePromptControl {
  rpcId: string | number;
  sessionId: string;
  prompt: unknown;
  sendUpdate(update: Record<string, unknown>): void;
  sendServerRequest(id: string | number, method: string, params: Record<string, unknown>): void;
  complete(stopReason?: string): void;
  fail(code: number, message: string): void;
}

interface FakeAcpHooks {
  availableModels?: Record<string, string[] | null>;
  initialModel?: string;
  initialThoughtLevel?: string | null;
  initialMode?: string;
  rejectModelSet?: boolean;
  silentIgnoreThoughtSet?: boolean;
  resetOnAttach?: boolean;
  onPrompt?: (control: ActivePromptControl, session: FakeSession, harness: FakeAcpHarness) => void | Promise<void>;
  onAttach?: (
    method: 'session/load' | 'session/resume',
    sessionId: string,
    session: FakeSession,
    controls: { fail: (code: number, message: string) => void },
  ) => void | Promise<void>;
  onSetConfigOption?: (
    params: { sessionId: string; configId: string; value: string },
    session: FakeSession | undefined,
    controls: { fail: (code: number, message: string) => void },
  ) => void | Promise<void>;
  onClose?: (
    sessionId: string,
    session: FakeSession | undefined,
    controls: { reply: (result: unknown) => void; fail: (code: number, message: string) => void },
  ) => void | Promise<void>;
  onClientResponse?: (
    response: { id: string | number; result: unknown },
    harness: FakeAcpHarness,
  ) => void | Promise<void>;
}

const defaultModels: Record<string, string[] | null> = {
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'gemini-pro-orchestrator': null,
};

class FakeAcpHarness {
  readonly calls: RecordedRpc[] = [];
  readonly clientResponses: { connection: number; id: string | number; result: unknown }[] = [];
  readonly sessions = new Map<string, FakeSession>();
  readonly activePrompts = new Map<string, ActivePromptControl>();
  connections = 0;
  private nextSessionSeq = 0;
  private currentHandlers: AgyTransportHandlers | null = null;
  private currentConnection = 0;
  private hooks: FakeAcpHooks;

  constructor(hooks: FakeAcpHooks = {}) {
    this.hooks = hooks;
  }

  updateHooks(patch: Partial<FakeAcpHooks>): void {
    this.hooks = { ...this.hooks, ...patch };
  }

  readonly transportFactory: AgyTransportFactory = async (handlers: AgyTransportHandlers): Promise<AgyTransport> => {
    const connection = ++this.connections;
    this.currentConnection = connection;
    this.currentHandlers = handlers;
    let closed = false;

    return {
      send: async line => {
        if (closed) throw new Error('transport closed');
        const message = JSON.parse(line) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
        };
        this.calls.push({
          connection,
          ...(message.id !== undefined ? { id: message.id } : {}),
          ...(message.method !== undefined ? { method: message.method } : {}),
          ...(message.params !== undefined ? { params: message.params } : {}),
          ...(message.result !== undefined ? { result: message.result } : {}),
        });

        if (message.method === undefined && message.id !== undefined) {
          this.clientResponses.push({ connection, id: message.id, result: message.result });
          await this.hooks.onClientResponse?.({ id: message.id, result: message.result }, this);
          return;
        }

        if (message.method === undefined) return;
        queueMicrotask(() => {
          if (closed || this.currentConnection !== connection) return;
          void this.handleClientMessage(connection, handlers, message.id, message.method!, message.params ?? {});
        });
      },
      close: async () => {
        closed = true;
        if (this.currentConnection === connection) {
          this.currentHandlers = null;
        }
      },
    };
  };

  disconnect(reason = 'simulated ACP connection drop'): void {
    const handlers = this.currentHandlers;
    this.currentHandlers = null;
    handlers?.error(new Error(reason));
  }

  emitSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.currentHandlers?.message(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId, update },
    }));
  }

  emitServerRequest(id: string | number, method: string, params: Record<string, unknown>): void {
    this.currentHandlers?.message(JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    }));
  }

  private buildConfigOptions(session: FakeSession): FakeConfigOption[] {
    const catalog = this.hooks.availableModels ?? defaultModels;
    const options: FakeConfigOption[] = [
      {
        id: 'model',
        currentValue: session.currentModel,
        options: Object.keys(catalog).map(value => ({ value })),
      },
    ];
    const efforts = catalog[session.currentModel];
    if (efforts && efforts.length > 0) {
      const currentThought = session.currentThoughtLevel && efforts.includes(session.currentThoughtLevel)
        ? session.currentThoughtLevel
        : efforts[0]!;
      options.push({
        id: 'thought_level',
        currentValue: currentThought,
        options: efforts.map(value => ({ value })),
      });
    }
    return options;
  }

  private async handleClientMessage(
    connection: number,
    handlers: AgyTransportHandlers,
    id: string | number | undefined,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const reply = (result: unknown) => {
      if (this.currentConnection !== connection || id === undefined) return;
      handlers.message(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    const fail = (code: number, message: string) => {
      if (this.currentConnection !== connection || id === undefined) return;
      handlers.message(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
    };

    switch (method) {
      case 'initialize': {
        reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        return;
      }
      case 'session/new': {
        const sessionId = `agy-session-${++this.nextSessionSeq}`;
        const meta = params._meta as { antigravity?: { systemPrompt?: { append?: string } } } | undefined;
        const session: FakeSession = {
          sessionId,
          cwd: String(params.cwd ?? ''),
          systemPromptAppend: meta?.antigravity?.systemPrompt?.append ?? '',
          mcpServers: (params.mcpServers as AgyMcpServerConfig[] | undefined) ?? [],
          currentModel: this.hooks.initialModel ?? 'gemini-4-carbon',
          currentThoughtLevel: this.hooks.initialThoughtLevel === undefined ? 'low' : this.hooks.initialThoughtLevel,
          currentMode: this.hooks.initialMode ?? 'default',
          historyUpdates: [],
          closed: false,
        };
        this.sessions.set(sessionId, session);
        reply({ sessionId, configOptions: this.buildConfigOptions(session) });
        return;
      }
      case 'session/load':
      case 'session/resume': {
        const sessionId = String(params.sessionId ?? '');
        const meta = params._meta as { antigravity?: { systemPrompt?: { append?: string } } } | undefined;
        let session = this.sessions.get(sessionId);
        if (!session) {
          session = {
            sessionId,
            cwd: String(params.cwd ?? ''),
            systemPromptAppend: '',
            mcpServers: [],
            currentModel: this.hooks.initialModel ?? 'gemini-4-carbon',
            currentThoughtLevel: this.hooks.initialThoughtLevel === undefined ? 'low' : this.hooks.initialThoughtLevel,
            currentMode: this.hooks.initialMode ?? 'default',
            historyUpdates: [],
            closed: false,
          };
          this.sessions.set(sessionId, session);
        }
        session.cwd = String(params.cwd ?? session.cwd);
        session.systemPromptAppend = meta?.antigravity?.systemPrompt?.append ?? '';
        session.mcpServers = (params.mcpServers as AgyMcpServerConfig[] | undefined) ?? [];
        session.closed = false;

        if (this.hooks.resetOnAttach !== false) {
          session.currentModel = this.hooks.initialModel ?? 'gemini-4-carbon';
          session.currentThoughtLevel = this.hooks.initialThoughtLevel === undefined ? 'low' : this.hooks.initialThoughtLevel;
          session.currentMode = this.hooks.initialMode ?? 'default';
        }

        if (this.hooks.onAttach) {
          let failed = false;
          await this.hooks.onAttach(method, sessionId, session, {
            fail: (code, message) => {
              failed = true;
              fail(code, message);
            },
          });
          if (failed) return;
        }

        if (method === 'session/load') {
          for (const update of session.historyUpdates) {
            handlers.message(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update },
            }));
          }
        }
        reply({ configOptions: this.buildConfigOptions(session) });
        return;
      }
      case 'session/set_config_option': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        const configId = String(params.configId ?? '');
        const value = String(params.value ?? '');
        if (this.hooks.onSetConfigOption) {
          let failed = false;
          await this.hooks.onSetConfigOption(
            { sessionId, configId, value },
            session,
            {
              fail: (code, message) => {
                failed = true;
                fail(code, message);
              },
            },
          );
          if (failed) return;
        }
        if (!session) {
          fail(-32002, 'Session not found');
          return;
        }
        if (configId === 'model') {
          if (this.hooks.rejectModelSet) {
            fail(-32602, `Model ${value} rejected`);
            return;
          }
          session.currentModel = value;
          const catalog = this.hooks.availableModels ?? defaultModels;
          const efforts = catalog[value];
          session.currentThoughtLevel = efforts && efforts.length > 0 ? efforts[0]! : null;
        } else if (configId === 'thought_level') {
          if (!this.hooks.silentIgnoreThoughtSet) {
            session.currentThoughtLevel = value;
          }
        }
        reply({ configOptions: this.buildConfigOptions(session) });
        return;
      }
      case 'session/set_mode': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session) {
          fail(-32002, 'Session not found');
          return;
        }
        session.currentMode = String(params.modeId ?? '');
        reply({});
        return;
      }
      case 'session/close': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (this.hooks.onClose) {
          await this.hooks.onClose(sessionId, session, { reply, fail });
          return;
        }
        if (session) session.closed = true;
        reply({});
        return;
      }
      case 'session/cancel': {
        const sessionId = String(params.sessionId ?? '');
        const active = this.activePrompts.get(sessionId);
        if (active) active.complete('cancelled');
        return;
      }
      case 'session/prompt': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session || session.closed) {
          fail(-32002, 'Session not found');
          return;
        }
        if (id === undefined) return;
        const control: ActivePromptControl = {
          rpcId: id,
          sessionId,
          prompt: params.prompt,
          sendUpdate: update => {
            if (this.currentConnection !== connection) return;
            handlers.message(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update },
            }));
          },
          sendServerRequest: (reqId, reqMethod, reqParams) => {
            if (this.currentConnection !== connection) return;
            handlers.message(JSON.stringify({
              jsonrpc: '2.0',
              id: reqId,
              method: reqMethod,
              params: reqParams,
            }));
          },
          complete: (stopReason = 'end_turn') => {
            if (this.activePrompts.get(sessionId) === control) {
              this.activePrompts.delete(sessionId);
            }
            reply({ stopReason });
          },
          fail: (code, message) => {
            if (this.activePrompts.get(sessionId) === control) {
              this.activePrompts.delete(sessionId);
            }
            fail(code, message);
          },
        };
        this.activePrompts.set(sessionId, control);
        if (this.hooks.onPrompt) {
          await this.hooks.onPrompt(control, session, this);
        } else {
          control.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'OK' },
          });
          control.complete('end_turn');
        }
        return;
      }
      default: {
        fail(-32601, `Method not found: ${method}`);
      }
    }
  }
}

async function createServer(
  t: TestContext,
  harness: FakeAcpHarness,
  overrides: Partial<AgyOptions> = {},
  deps: { titleRunner?: (input: AgyTitleRunInput) => Promise<string>; mcpBridge?: AgyMcpBridge } = {},
) {
  const anchorCwd = await mkdtemp(join(tmpdir(), 'agent-loop-agy-adapter-'));
  const server = new AgyAppServer(
    {
      anchorCwd,
      requestTimeoutMs: 500,
      promptAckDelayMs: 5,
      permissionMode: 'default',
      ...overrides,
    },
    {
      transportFactory: harness.transportFactory,
      titleRunner: deps.titleRunner ?? (async ({ text }) => text.slice(0, 24)),
      ...(deps.mcpBridge ? { mcpBridge: deps.mcpBridge } : {}),
    },
  );
  t.after(async () => {
    await server.close();
    await rm(anchorCwd, { recursive: true, force: true });
  });
  return { server, anchorCwd };
}

async function postMcp(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

test('ACP handshake, session/new metadata & MCP config, ordered config application, and live profile rejection cleanup', async t => {
  const harness = new FakeAcpHarness({
    availableModels: {
      'gemini-4-carbon': ['low', 'medium'],
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
      'gemini-pro-orchestrator': null,
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { permissionMode: 'accept-edits' });

  const sessionId = await server.createThread({
    taskId: 'task-1',
    cwd: anchorCwd,
    instructions: 'Follow strict coordinator contract.',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
  });

  const initCall = harness.calls.find(call => call.method === 'initialize');
  assert.ok(initCall);
  assert.equal(initCall.params?.protocolVersion, 1);
  const capabilities = initCall.params?.clientCapabilities as Record<string, unknown>;
  assert.deepEqual(capabilities.elicitation, { form: {} });

  const newCall = harness.calls.find(call => call.method === 'session/new');
  assert.ok(newCall);
  const meta = newCall.params?._meta as { antigravity?: { systemPrompt?: { append?: string } } };
  assert.equal(meta?.antigravity?.systemPrompt?.append, 'Follow strict coordinator contract.');
  const mcpServers = newCall.params?.mcpServers as AgyMcpServerConfig[];
  assert.equal(mcpServers.length, 1);
  assert.equal(mcpServers[0]?.name, server.mcpBridge.serverNameForRole('worker'));
  assert.match(mcpServers[0]?.url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[a-f0-9]+$/);
  assert.match(mcpServers[0]?.headers[0]?.value ?? '', /^Bearer [a-f0-9]+$/);

  const methodOrder = harness.calls
    .filter(call => ['session/new', 'session/set_config_option', 'session/set_mode'].includes(call.method ?? ''))
    .map(call => call.method === 'session/set_config_option' ? `${call.method}:${call.params?.configId}=${call.params?.value}` : `${call.method}:${call.params?.modeId ?? ''}`);
  assert.deepEqual(methodOrder, [
    'session/new:',
    'session/set_config_option:model=gemini-4-neon',
    'session/set_config_option:thought_level=xhigh',
    'session/set_mode:accept-edits',
  ]);

  const created = harness.sessions.get(sessionId);
  assert.equal(created?.currentModel, 'gemini-4-neon');
  assert.equal(created?.currentThoughtLevel, 'xhigh');
  assert.equal(created?.currentMode, 'accept-edits');

  await assert.rejects(
    server.createThread({
      taskId: 'task-bad-model',
      cwd: anchorCwd,
      instructions: 'invalid',
      model: 'claude-opus-5-5',
      reasoningEffort: 'high',
    }),
    InvalidExecutionProfileError,
  );
  const badModelSession = harness.sessions.get('agy-session-2');
  assert.equal(badModelSession?.closed, true, 'rejected model session must be closed');
  const revokedModelMcp = badModelSession?.mcpServers[0];
  assert.ok(revokedModelMcp);
  const revokedRes = await postMcp(
    revokedModelMcp.url,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { Authorization: revokedModelMcp.headers[0]!.value },
  );
  assert.equal(revokedRes.status, 403, 'rejected session MCP token must be revoked');

  await assert.rejects(
    server.createThread({
      taskId: 'task-bad-effort',
      cwd: anchorCwd,
      instructions: 'invalid effort',
      model: 'gemini-4-carbon',
      reasoningEffort: 'high',
    }),
    InvalidExecutionProfileError,
  );
  assert.equal(harness.sessions.get('agy-session-3')?.closed, true, 'rejected effort session must be closed');

  harness.updateHooks({ silentIgnoreThoughtSet: true });
  await assert.rejects(
    server.createThread({
      taskId: 'task-silent-ignore',
      cwd: anchorCwd,
      instructions: 'silent fail',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    }),
    InvalidExecutionProfileError,
  );
  assert.equal(harness.sessions.get('agy-session-4')?.closed, true);
});

test('session/load and session/resume reset trap guard re-applies systemPrompt, fresh MCP, model, thought_level, and mode before prompt', async t => {
  const promptObservedStates: {
    model: string;
    thought: string | null;
    mode: string;
    promptAppend: string;
    mcpUrl: string;
  }[] = [];

  const harness = new FakeAcpHarness({
    resetOnAttach: true,
    initialModel: 'gemini-4-carbon',
    initialThoughtLevel: 'low',
    initialMode: 'default',
    onPrompt: (control, session) => {
      promptObservedStates.push({
        model: session.currentModel,
        thought: session.currentThoughtLevel,
        mode: session.currentMode,
        promptAppend: session.systemPromptAppend,
        mcpUrl: session.mcpServers[0]?.url ?? '',
      });
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
      control.complete('end_turn');
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { permissionMode: 'accept-edits' });

  const sessionId = await server.createThread({
    taskId: 'task-reset-guard',
    cwd: anchorCwd,
    instructions: 'Locked worker contract v1',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
  });
  const initialMcpUrl = harness.sessions.get(sessionId)?.mcpServers[0]?.url;
  assert.ok(initialMcpUrl);

  harness.disconnect('connection dropped before load');
  await server.recover();
  const callsBeforeLoad = harness.calls.length;
  await server.inspect(sessionId, 'Locked worker contract v1', 'gemini-4-neon', 'xhigh', 'task-reset-guard');

  const loadCalls = harness.calls.slice(callsBeforeLoad);
  const loadSeq = loadCalls
    .filter(call => ['session/load', 'session/set_config_option', 'session/set_mode'].includes(call.method ?? ''))
    .map(call => call.method === 'session/set_config_option' ? `${call.method}:${call.params?.configId}=${call.params?.value}` : `${call.method}:${call.params?.modeId ?? ''}`);
  assert.deepEqual(loadSeq, [
    'session/load:',
    'session/set_config_option:model=gemini-4-neon',
    'session/set_config_option:thought_level=xhigh',
    'session/set_mode:accept-edits',
  ]);
  const afterLoadSession = harness.sessions.get(sessionId)!;
  assert.equal(afterLoadSession.systemPromptAppend, 'Locked worker contract v1');
  assert.notEqual(afterLoadSession.mcpServers[0]?.url, initialMcpUrl, 'session/load must issue a fresh MCP session token');

  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'after-load-turn',
    input: [{ kind: 'text', text: 'Verify after load' }],
  });
  await waitFor(() => promptObservedStates.length === 1);
  assert.equal(promptObservedStates[0]?.model, 'gemini-4-neon');
  assert.equal(promptObservedStates[0]?.thought, 'xhigh');
  assert.equal(promptObservedStates[0]?.mode, 'accept-edits');
  assert.equal(promptObservedStates[0]?.promptAppend, 'Locked worker contract v1');
  assert.equal(promptObservedStates[0]?.mcpUrl, afterLoadSession.mcpServers[0]?.url);

  harness.disconnect('connection dropped before resume');
  await server.recover();
  const callsBeforeResume = harness.calls.length;
  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'after-resume-turn',
    input: [{ kind: 'text', text: 'Verify after resume' }],
  });
  await waitFor(() => promptObservedStates.length === 2);

  const resumeCalls = harness.calls.slice(callsBeforeResume);
  const resumeSeq = resumeCalls
    .filter(call => ['session/resume', 'session/set_config_option', 'session/set_mode', 'session/prompt'].includes(call.method ?? ''))
    .map(call => call.method === 'session/set_config_option' ? `${call.method}:${call.params?.configId}=${call.params?.value}` : `${call.method}:${call.params?.modeId ?? ''}`);
  assert.deepEqual(resumeSeq, [
    'session/resume:',
    'session/set_config_option:model=gemini-4-neon',
    'session/set_config_option:thought_level=xhigh',
    'session/set_mode:accept-edits',
    'session/prompt:',
  ]);
  assert.equal(promptObservedStates[1]?.model, 'gemini-4-neon');
  assert.equal(promptObservedStates[1]?.thought, 'xhigh');
  assert.equal(promptObservedStates[1]?.mode, 'accept-edits');
  assert.equal(promptObservedStates[1]?.promptAppend, 'Locked worker contract v1');
  assert.notEqual(promptObservedStates[1]?.mcpUrl, promptObservedStates[0]?.mcpUrl, 'session/resume must issue fresh MCP token');
});

test('per-session worker crash (-32002 Session not found) isolates S1 without disturbing sibling S2 and reloads S1 cleanly', async t => {
  const pending = new Map<string, ActivePromptControl>();
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      pending.set(control.sessionId, control);
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `started ${control.sessionId}` } });
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));
  server.setProjectHandler(async req => ({ ok: true, threadId: req.threadId }));

  const s1 = await server.createThread({ taskId: 'task-s1', cwd: anchorCwd, instructions: 'S1', model: 'gemini-4-neon', reasoningEffort: 'high' });
  const s2 = await server.createThread({ taskId: 'task-s2', cwd: anchorCwd, instructions: 'S2', model: 'claude-opus-5-5', reasoningEffort: 'medium' });
  const s1McpBefore = harness.sessions.get(s1)!.mcpServers[0]!;
  const s2Mcp = harness.sessions.get(s2)!.mcpServers[0]!;
  const connectionsBeforeCrash = harness.connections;

  const s1Turn = await server.startTurn({ threadId: s1, deliveryId: 's1-turn-1', input: [{ kind: 'text', text: 'Work S1' }] });
  const s2Turn = await server.startTurn({ threadId: s2, deliveryId: 's2-turn-1', input: [{ kind: 'text', text: 'Work S2' }] });
  await waitFor(() => pending.has(s1) && pending.has(s2));

  pending.get(s1)!.fail(-32002, 'Session not found');
  await waitFor(() => events.some(event => event.threadId === s1 && event.kind === 'turn_end'));

  assert.equal(harness.connections, connectionsBeforeCrash, 'router connection must stay alive');
  assert.ok(events.some(event => event.threadId === s1 && event.kind === 'error' && event.text.includes('Session not found')));
  assert.equal(await server.executionUse(s1), 'unknown', 'crashed S1 must be unloaded');
  assert.equal(await server.executionUse(s2), 'busy', 'sibling S2 must remain active');

  const s1OldMcpListBefore = await postMcp(
    s1McpBefore.url,
    { jsonrpc: '2.0', id: 10, method: 'tools/list' },
    { Authorization: s1McpBefore.headers[0]!.value },
  );
  assert.equal(s1OldMcpListBefore.status, 200, 'non-fatal prompt failure delays MCP token revocation until next attach');

  const s1OldMcpCallBefore = await postMcp(
    s1McpBefore.url,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_agent_message', arguments: { requestId: 'r1', taskId: 'coord-1', text: 'hi' } } },
    { Authorization: s1McpBefore.headers[0]!.value },
  );
  assert.equal(s1OldMcpCallBefore.status, 200);
  const s1OldMcpCallResult = s1OldMcpCallBefore.json.result as { isError: boolean; content: { text: string }[] };
  assert.equal(s1OldMcpCallResult.isError, true);
  assert.match(s1OldMcpCallResult.content[0]?.text ?? '', /inactive turn/i);

  const s2McpRes = await postMcp(
    s2Mcp.url,
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_agent_message', arguments: { requestId: 'r2', taskId: 'coord-1', text: 'still alive' } } },
    { Authorization: s2Mcp.headers[0]!.value },
  );
  assert.equal(s2McpRes.status, 200);
  const s2McpResult = s2McpRes.json.result as { isError: boolean };
  assert.equal(s2McpResult.isError, false);

  pending.get(s2)!.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' complete' } });
  pending.get(s2)!.complete('end_turn');
  await waitFor(() => events.some(event => event.threadId === s2 && event.turnId === s2Turn && event.kind === 'turn_end'));
  const s2Snap = await server.inspect(s2);
  assert.equal(s2Snap.status, 'completed');
  assert.ok(s2Snap.outputs.some(out => out.text.includes('started agy-session-2 complete')));

  harness.sessions.get(s1)!.historyUpdates = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:s1-turn-1]\nWork S1' } },
    { sessionUpdate: 'tool_call', toolCallId: 'crashed-tool', kind: 'execute', status: 'failed', title: 'bash' },
  ];
  const reloadedS1 = await server.inspect(s1);
  assert.equal(reloadedS1.status, 'interrupted');
  assert.ok(reloadedS1.seenInputIds.includes('s1-turn-1'));
  assert.equal(harness.sessions.get(s1)!.currentModel, 'gemini-4-neon');
  assert.equal(harness.sessions.get(s1)!.currentThoughtLevel, 'high');
  assert.notEqual(s1Turn, '');

  const s1OldMcpAfter = await postMcp(
    s1McpBefore.url,
    { jsonrpc: '2.0', id: 11, method: 'tools/list' },
    { Authorization: s1McpBefore.headers[0]!.value },
  );
  assert.equal(s1OldMcpAfter.status, 403, 'previous MCP token must be revoked once attachSession binds a fresh token');

  const s1McpAfter = harness.sessions.get(s1)!.mcpServers[0]!;
  assert.notEqual(s1McpAfter.url, s1McpBefore.url);
  const s1NewMcpRes = await postMcp(
    s1McpAfter.url,
    { jsonrpc: '2.0', id: 12, method: 'tools/list' },
    { Authorization: s1McpAfter.headers[0]!.value },
  );
  assert.equal(s1NewMcpRes.status, 200);

  pending.delete(s1);
  const s1Turn2 = await server.startTurn({ threadId: s1, deliveryId: 's1-turn-2', input: [{ kind: 'text', text: 'Retry S1' }] });
  await waitFor(() => pending.has(s1));
  pending.get(s1)!.complete('end_turn');
  await waitFor(() => events.some(event => event.threadId === s1 && event.turnId === s1Turn2 && event.kind === 'turn_end'));
  assert.equal((await server.inspect(s1)).status, 'completed');
});

test('native permission approval lifecycle: own nonce MCP auto-approved, impersonated MCP & run_command gated, confirm/reject/duplicate/uncertain boundaries', async t => {
  let activeControl: ActivePromptControl | null = null;
  let responseMode: 'confirm' | 'timeout' | 'disconnect' = 'confirm';

  const harness = new FakeAcpHarness({
    onPrompt: control => {
      activeControl = control;
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'planning' } });
    },
    onClientResponse: async (response, h) => {
      if (response.id === 'perm-own-mcp') return;
      if (responseMode === 'confirm' && activeControl) {
        activeControl.sendUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId: `tool-${String(response.id)}`,
          status: 'completed',
          title: 'done',
        });
      } else if (responseMode === 'disconnect') {
        h.disconnect('connection dropped waiting for approval confirmation');
      }
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { requestTimeoutMs: 80 });

  const sessionId = await server.createThread({
    taskId: 'task-approval',
    role: 'coordinator',
    cwd: anchorCwd,
    instructions: 'Approval test',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  await server.startTurn({ threadId: sessionId, deliveryId: 'appr-1', input: [{ kind: 'text', text: 'Run tools' }] });
  await waitFor(() => activeControl !== null);

  const ownToolName = `mcp_${server.mcpBridge.serverNameForRole('coordinator')}_send_group_message`;
  activeControl!.sendServerRequest('perm-own-mcp', 'session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'tc-own', name: ownToolName, kind: 'other', title: ownToolName },
    options: [
      { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject-1', kind: 'reject_once', name: 'Reject once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-own-mcp'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-own-mcp')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-1' } },
  );
  assert.equal((await server.inspect(sessionId)).requests.length, 0);

  activeControl!.sendServerRequest('perm-fake-mcp', 'session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'tc-fake', name: 'mcp_agent_loop_send_group_message', kind: 'other', title: 'impersonator' },
    options: [
      { optionId: 'allow-fake', kind: 'allow_once' },
      { optionId: 'reject-fake', kind: 'reject_once' },
    ],
  });
  const fakeReq = (await server.inspect(sessionId)).requests.find(r => r.prompt.includes('mcp_agent_loop_send_group_message'));
  assert.ok(fakeReq);
  assert.equal(fakeReq.kind, 'approval');
  assert.equal(harness.clientResponses.some(r => r.id === 'perm-fake-mcp'), false);

  responseMode = 'confirm';
  assert.equal(await server.respondApproval({ request: fakeReq, decision: 'reject' }), 'confirmed');
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-fake-mcp')?.result,
    { outcome: { outcome: 'selected', optionId: 'reject-fake' } },
  );
  await assert.rejects(server.respondApproval({ request: fakeReq, decision: 'reject' }), RejectedInputError);

  activeControl!.sendServerRequest('perm-cmd-1', 'session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'tc-cmd-1', name: 'run_command', kind: 'execute', title: 'echo hello' },
    options: [
      { optionId: 'allow-cmd', kind: 'allow_once' },
      { optionId: 'reject-cmd', kind: 'reject_once' },
    ],
  });
  const cmdReq = (await server.inspect(sessionId)).requests.find(r => r.prompt.includes('run_command'));
  assert.ok(cmdReq);
  assert.equal(cmdReq.kind, 'approval');
  assert.equal(await server.respondApproval({ request: cmdReq, decision: 'approve' }), 'confirmed');
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-cmd-1')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-cmd' } },
  );

  responseMode = 'timeout';
  activeControl!.sendServerRequest('perm-timeout', 'session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'tc-timeout', name: 'run_command', kind: 'execute', title: 'sleep 1' },
    options: [
      { optionId: 'allow-t', kind: 'allow_once' },
      { optionId: 'reject-t', kind: 'reject_once' },
    ],
  });
  const timeoutReq = (await server.inspect(sessionId)).requests.find(r => r.prompt.includes('sleep 1'));
  assert.ok(timeoutReq);
  const pendingApproval = server.respondApproval({ request: timeoutReq, decision: 'approve' });
  await assert.rejects(server.respondApproval({ request: timeoutReq, decision: 'approve' }), RejectedInputError);
  assert.equal(await pendingApproval, 'uncertain');

  responseMode = 'disconnect';
  activeControl!.sendServerRequest('perm-drop', 'session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'tc-drop', name: 'run_command', kind: 'execute', title: 'echo drop' },
    options: [
      { optionId: 'allow-d', kind: 'allow_once' },
      { optionId: 'reject-d', kind: 'reject_once' },
    ],
  });
  const dropReq = (await server.inspect(sessionId)).requests.find(r => r.prompt.includes('echo drop'));
  assert.ok(dropReq);
  assert.equal(await server.respondApproval({ request: dropReq, decision: 'approve' }), 'uncertain');
});

test('interactive multi-question (elicitation/create): single-select, multi-select, write-in, Codex answers format, and malformed input rejection', async t => {
  let activeControl: ActivePromptControl | null = null;
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      activeControl = control;
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'asking' } });
    },
    onClientResponse: () => {
      activeControl?.sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: ' received answers' },
      });
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);
  const sessionId = await server.createThread({
    taskId: 'task-elic',
    cwd: anchorCwd,
    instructions: 'Questions',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  await server.startTurn({ threadId: sessionId, deliveryId: 'q-turn-1', input: [{ kind: 'text', text: 'Ask me' }] });
  await waitFor(() => activeControl !== null);

  const multiSchema = {
    type: 'object',
    properties: {
      env: {
        type: 'string',
        title: 'Target environment',
        oneOf: [
          { const: 'staging', title: 'Staging' },
          { const: 'prod', title: 'Production' },
        ],
      },
      env_other: { type: 'string', title: 'Other environment' },
      checks: {
        type: 'array',
        title: 'Verification checks',
        items: {
          type: 'string',
          anyOf: [
            { const: 'unit', title: 'Unit Tests' },
            { const: 'e2e', title: 'E2E Suite' },
          ],
        },
      },
      checks_other: { type: 'string', title: 'Other checks' },
      notes: { type: 'string', title: 'Additional notes' },
    },
    required: ['env', 'checks', 'notes'],
  };

  activeControl!.sendServerRequest('elic-1', 'elicitation/create', {
    sessionId,
    toolCallId: 'tc-elic-1',
    mode: 'form',
    message: 'Confirm rollout plan',
    requestedSchema: multiSchema,
  });
  const req1 = (await server.inspect(sessionId)).requests[0];
  assert.ok(req1);
  assert.equal(req1.kind, 'question');
  assert.match(req1.prompt, /Target environment/);
  assert.match(req1.prompt, /Verification checks \(multi-select\)/);

  await assert.rejects(server.reply({ request: req1, text: '   ' }), RejectedInputError);
  await assert.rejects(server.reply({ request: req1, text: 'not-json' }), RejectedInputError);
  await assert.rejects(server.reply({ request: req1, text: JSON.stringify({ env: 'staging' }) }), RejectedInputError);
  await assert.rejects(
    server.reply({ request: req1, text: JSON.stringify({ env: 'staging', checks: ['unit'], notes: 'ok', forged: 'x' }) }),
    RejectedInputError,
  );
  await assert.rejects(
    server.reply({ request: req1, text: JSON.stringify({ env: ['staging', 'prod'], checks: ['unit'], notes: 'ok' }) }),
    RejectedInputError,
  );

  await server.reply({
    request: req1,
    text: JSON.stringify({
      env: 'Staging',
      checks: ['Unit Tests', 'canary-smoke'],
      notes: 'Ship after smoke pass',
    }),
  });
  assert.deepEqual(harness.clientResponses.find(r => r.id === 'elic-1')?.result, {
    action: 'accept',
    content: {
      env: 'staging',
      env_other: '',
      checks: ['unit'],
      checks_other: 'canary-smoke',
      notes: 'Ship after smoke pass',
    },
  });

  activeControl!.sendServerRequest('elic-2', 'elicitation/create', {
    sessionId,
    toolCallId: 'tc-elic-2',
    mode: 'form',
    message: 'Second prompt',
    requestedSchema: multiSchema,
  });
  const req2 = (await server.inspect(sessionId)).requests[0];
  assert.ok(req2);

  await assert.rejects(
    server.reply({ request: req2, text: JSON.stringify({ answers: { env: { answers: ['staging'] } } }) }),
    RejectedInputError,
  );
  await server.reply({
    request: req2,
    text: JSON.stringify({
      answers: {
        env: { answers: ['preview-cluster'] },
        checks: { answers: ['unit', 'e2e'] },
        notes: { answers: ['Looks good'] },
      },
    }),
  });
  assert.deepEqual(harness.clientResponses.find(r => r.id === 'elic-2')?.result, {
    action: 'accept',
    content: {
      env_other: 'preview-cluster',
      checks: ['unit', 'e2e'],
      checks_other: '',
      notes: 'Looks good',
    },
  });

  activeControl!.sendServerRequest('elic-3', 'elicitation/create', {
    sessionId,
    toolCallId: 'tc-elic-3',
    mode: 'form',
    requestedSchema: {
      type: 'object',
      properties: {
        color: { type: 'string', title: 'Color', enum: ['red', 'blue'] },
      },
    },
  });
  const req3 = (await server.inspect(sessionId)).requests[0];
  assert.ok(req3);
  await assert.rejects(server.reply({ request: req3, text: 'green' }), RejectedInputError);
  await server.reply({ request: req3, text: 'blue' });
  assert.deepEqual(harness.clientResponses.find(r => r.id === 'elic-3')?.result, {
    action: 'accept',
    content: { color: 'blue' },
  });
  activeControl!.complete('end_turn');
});

test('loopback AgyMcpBridge security fencing: token-derived identity, active/ended turn, stale epoch, and HTTP 403 auth checks', async t => {
  const pending = new Map<string, ActivePromptControl>();
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      pending.set(control.sessionId, control);
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'running' } });
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);

  const projectCalls: { threadId: string; turnId: string; connectionEpoch: string; tool: string; args: unknown }[] = [];
  server.setProjectHandler(async req => {
    projectCalls.push({
      threadId: req.threadId,
      turnId: req.turnId,
      connectionEpoch: req.connectionEpoch,
      tool: req.call.tool,
      args: req.call.arguments,
    });
    return { accepted: true, callerThreadId: req.threadId, turnId: req.turnId };
  });
  const s1 = await server.createThread({ taskId: 'task-alpha', role: 'coordinator', cwd: anchorCwd, instructions: 'A', model: 'gemini-4-carbon', reasoningEffort: 'low' });
  const s2 = await server.createThread({ taskId: 'task-beta', role: 'worker', cwd: anchorCwd, instructions: 'B', model: 'gemini-4-carbon', reasoningEffort: 'low' });
  const mcp1 = harness.sessions.get(s1)!.mcpServers[0]!;
  const mcp2 = harness.sessions.get(s2)!.mcpServers[0]!;
  const token1 = mcp1.url.split('/mcp/')[1]!;
  const token2 = mcp2.url.split('/mcp/')[1]!;
  const baseUrl = mcp1.url.slice(0, mcp1.url.indexOf('/mcp/'));

  const expectedCoordinatorTools = [
    'send_agent_message',
    'send_group_message',
    'manage_reminder',
    'project_board',
    'manage_business_task',
    'manage_worker',
    'manage_decision',
    'manage_project_rule',
  ];
  const expectedWorkerTools = [
    'send_agent_message',
    'manage_reminder',
    'project_board',
  ];

  assert.deepEqual(agyCoordinatorHostTools.map(tool => tool.name), expectedCoordinatorTools);
  assert.deepEqual(agyWorkerHostTools.map(tool => tool.name), expectedWorkerTools);
  assert.ok(!JSON.stringify(agyCoordinatorHostTools).includes('"project_action"'));
  assert.ok(!JSON.stringify(agyCoordinatorHostTools).includes('"open_group"'));
  assert.ok(!JSON.stringify(agyWorkerHostTools).includes('"project_action"'));
  assert.ok(!JSON.stringify(agyWorkerHostTools).includes('"open_group"'));
  assert.ok(!JSON.stringify(agyWorkerHostTools).includes('"send_group_message"'));
  assert.ok(!JSON.stringify(agyWorkerHostTools).includes('"manage_project_rule"'));

  const coordinatorGuidance = server.promptGuidanceForRole('coordinator');
  const workerGuidance = server.promptGuidanceForRole('worker');
  for (const toolName of expectedCoordinatorTools) {
    assert.ok(coordinatorGuidance.includes(toolName), `Coordinator prompt guidance must mention ${toolName}`);
  }
  for (const toolName of expectedWorkerTools) {
    assert.ok(workerGuidance.includes(toolName), `Worker prompt guidance must mention ${toolName}`);
  }
  for (const coordinatorOnly of ['send_group_message', 'manage_business_task', 'manage_worker', 'manage_decision', 'manage_project_rule', 'project_action']) {
    assert.ok(!workerGuidance.includes(coordinatorOnly), `Worker prompt guidance must omit ${coordinatorOnly}`);
  }

  const coordToolsRes = await postMcp(mcp1.url, { jsonrpc: '2.0', id: 'list-coord', method: 'tools/list' }, { Authorization: `Bearer ${token1}` });
  const workerToolsRes = await postMcp(mcp2.url, { jsonrpc: '2.0', id: 'list-worker', method: 'tools/list' }, { Authorization: `Bearer ${token2}` });
  assert.equal(coordToolsRes.status, 200);
  assert.equal(workerToolsRes.status, 200);
  const coordTools = (coordToolsRes.json.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
  const workerTools = (workerToolsRes.json.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
  assert.deepEqual(coordTools.map(tool => tool.name), expectedCoordinatorTools);
  assert.deepEqual(workerTools.map(tool => tool.name), expectedWorkerTools);
  const coordSchemaJson = JSON.stringify(coordTools);
  const workerSchemaJson = JSON.stringify(workerTools);
  assert.ok(coordSchemaJson.includes('"dispatch"'));
  assert.ok(!workerSchemaJson.includes('"dispatch"'));
  assert.ok(!coordSchemaJson.includes('"project_action"'));
  assert.ok(!workerSchemaJson.includes('"project_action"'));
  assert.ok(!coordSchemaJson.includes('"open_group"'));
  assert.ok(!workerSchemaJson.includes('"open_group"'));
  assert.ok(!coordSchemaJson.includes('"ensure_workspace"'));
  assert.ok(!workerSchemaJson.includes('"ensure_workspace"'));
  assert.ok(!workerSchemaJson.includes('"manage_project_rule"'));

  const turn1 = await server.startTurn({ threadId: s1, deliveryId: 'mcp-turn-1', input: [{ kind: 'text', text: 'Run' }] });
  const turn2 = await server.startTurn({ threadId: s2, deliveryId: 'mcp-worker-turn-1', input: [{ kind: 'text', text: 'Run worker' }] });
  await waitFor(() => pending.has(s1) && pending.has(s2));
  void turn2;

  for (const forbidden of [
    { id: 'worker-group-blocked', name: 'send_group_message', arguments: { requestId: 'w-grp-1', text: 'Forbidden worker group post' } },
    { id: 'worker-rule-blocked', name: 'manage_project_rule', arguments: { action: 'upsert', requestId: 'w-rule-1', key: 'k', kind: 'rule', scope: { kind: 'project' }, text: 'Forbidden' } },
    { id: 'worker-record-blocked', name: 'record', arguments: { requestId: 'w-rec-1', key: 'k', text: 'Forbidden' } },
    { id: 'worker-legacy-blocked', name: 'project_action', arguments: { action: 'status' } },
  ]) {
    const blocked = await postMcp(
      mcp2.url,
      {
        jsonrpc: '2.0',
        id: forbidden.id,
        method: 'tools/call',
        params: { name: forbidden.name, arguments: forbidden.arguments },
      },
      { Authorization: `Bearer ${token2}` },
    );
    assert.equal(blocked.status, 200);
    const blockedResult = blocked.json.result as { isError: boolean; content: { text: string }[] };
    assert.equal(blockedResult.isError, true);
    assert.match(blockedResult.content[0]!.text, new RegExp(`Unsupported host tool: ${forbidden.name}`));
  }

  const coordLegacyBlocked = await postMcp(
    mcp1.url,
    {
      jsonrpc: '2.0',
      id: 'coord-legacy-blocked',
      method: 'tools/call',
      params: { name: 'project_action', arguments: { action: 'status' } },
    },
    { Authorization: `Bearer ${token1}` },
  );
  assert.equal(coordLegacyBlocked.status, 200);
  const coordLegacyResult = coordLegacyBlocked.json.result as { isError: boolean; content: { text: string }[] };
  assert.equal(coordLegacyResult.isError, true);
  assert.match(coordLegacyResult.content[0]!.text, /Unsupported host tool: project_action/);
  assert.equal(projectCalls.length, 0, 'disallowed tools/actions must be rejected before invoking projectHandler');
  pending.get(s2)!.complete('end_turn');

  assert.equal((await postMcp(`${baseUrl}/mcp/`, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 403);
  assert.equal(
    (await postMcp(`${baseUrl}/mcp/forged-token`, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: 'Bearer forged-token' })).status,
    403,
  );
  assert.equal(
    (await postMcp(mcp1.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { Authorization: `Bearer ${token2}` })).status,
    403,
    'mismatched Bearer vs path token must return HTTP 403',
  );
  assert.equal(
    (await postMcp(`${baseUrl}/mcp/${token2}`, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { Authorization: `Bearer ${token1}` })).status,
    403,
  );

  const okRes = await postMcp(
    mcp1.url,
    {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'send_group_message', arguments: { requestId: 'msg-1', text: 'Hello from S1' } },
    },
    { Authorization: `Bearer ${token1}` },
  );
  assert.equal(okRes.status, 200);
  const okPayload = okRes.json.result as { isError: boolean; content: { text: string }[] };
  assert.equal(okPayload.isError, false);
  const parsedValue = JSON.parse(okPayload.content[0]!.text) as { accepted: boolean; callerThreadId: string; turnId: string };
  assert.equal(parsedValue.accepted, true);
  assert.equal(parsedValue.callerThreadId, s1);
  assert.equal(parsedValue.turnId, turn1);

  const forgedRes = await postMcp(
    mcp1.url,
    {
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'send_group_message',
        arguments: { requestId: 'msg-forged', text: 'Spoof', taskId: 'task-beta', threadId: s2 },
      },
    },
    { Authorization: `Bearer ${token1}` },
  );
  assert.equal(forgedRes.status, 200);
  assert.equal((forgedRes.json.result as { isError: boolean }).isError, true);
  assert.equal(projectCalls.length, 1, 'forged extra identity arguments must not invoke handler');

  const observedBridgeCalls: { taskId: string | null; threadId: string | null; args: unknown }[] = [];
  const standaloneBridge = new AgyMcpBridge(async call => {
    observedBridgeCalls.push({ taskId: call.taskId, threadId: call.threadId, args: call.arguments });
    return { ok: true };
  });
  t.after(() => standaloneBridge.close());
  const issued = await standaloneBridge.issueSessionServer({
    threadId: 'thread-owner',
    taskId: 'task-owner',
    connectionEpoch: 'epoch-1',
  });
  const bridgeCall = await postMcp(
    issued.config.url,
    {
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'send_agent_message', arguments: { requestId: 'r-agent', taskId: 'task-victim', text: 'Note' } },
    },
    { Authorization: issued.config.headers[0]!.value },
  );
  assert.equal(bridgeCall.status, 200);
  assert.equal(observedBridgeCalls[0]?.taskId, 'task-owner');
  assert.equal(observedBridgeCalls[0]?.threadId, 'thread-owner');

  pending.get(s1)!.complete('end_turn');
  await waitFor(() => !server.isActiveTurn({ threadId: s1, turnId: turn1, connectionEpoch: projectCalls[0]!.connectionEpoch }));
  const endedRes = await postMcp(
    mcp1.url,
    {
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'send_group_message', arguments: { requestId: 'msg-after', text: 'Late call' } },
    },
    { Authorization: `Bearer ${token1}` },
  );
  assert.equal(endedRes.status, 200);
  const endedResult = endedRes.json.result as { isError: boolean; content: { text: string }[] };
  assert.equal(endedResult.isError, true);
  assert.match(endedResult.content[0]!.text, /inactive turn/i);

  const oldEpoch = projectCalls[0]!.connectionEpoch;
  harness.disconnect('rotate epoch');
  await server.recover();
  const afterReconnectOldToken = await postMcp(
    mcp1.url,
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: 'send_group_message', arguments: { requestId: 'msg-old-tok', text: 'Old token' } },
    },
    { Authorization: `Bearer ${token1}` },
  );
  assert.equal(afterReconnectOldToken.status, 403);

  pending.delete(s1);
  await server.startTurn({ threadId: s1, deliveryId: 'mcp-turn-2', input: [{ kind: 'text', text: 'Run again' }] });
  await waitFor(() => pending.has(s1));
  const staleEpochServer = await server.mcpBridge.issueSessionServer({
    threadId: s1,
    taskId: 'task-alpha',
    role: 'coordinator',
    connectionEpoch: oldEpoch,
  });
  const staleRes = await postMcp(
    staleEpochServer.config.url,
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'send_group_message', arguments: { requestId: 'msg-stale-epoch', text: 'Stale epoch' } },
    },
    { Authorization: staleEpochServer.config.headers[0]!.value },
  );
  assert.equal(staleRes.status, 200);
  const staleResult = staleRes.json.result as { isError: boolean; content: { text: string }[] };
  assert.equal(staleResult.isError, true);
  assert.match(staleResult.content[0]!.text, /stale or closed connection epoch/i);
  pending.get(s1)!.complete('end_turn');
});

test('mid-turn crash session/load replay reconciliation recovers delivery & batch IDs, detects interrupted tail, and readHistory spawns no worker', async t => {
  const harness = new FakeAcpHarness();
  const { server, anchorCwd } = await createServer(t, harness);

  const emptyHistory = await server.readHistory('persisted-session-1');
  assert.deepEqual(emptyHistory, []);
  assert.equal(harness.connections, 0, 'readHistory must not connect or spawn agy workers');
  assert.equal(harness.calls.length, 0);

  const batchMarker = encodeURIComponent(JSON.stringify(['batch-id-1', 'batch-id-2']));
  harness.sessions.set('persisted-session-1', {
    sessionId: 'persisted-session-1',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: `[agent-loop-delivery:delivery-turn-1]\n[agent-loop-batch:${batchMarker}]\nInitial work` },
      },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'First turn completed.' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:' } },
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'delivery-turn-2]\nRun command' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Starting command...' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-crash', kind: 'execute', name: 'run_command', status: 'failed', title: 'sleep 30' },
    ],
  });

  const snapshot = await server.inspect('persisted-session-1', 'System instructions', 'gemini-4-neon', 'xhigh', 'task-reconcile');
  assert.equal(snapshot.status, 'interrupted');
  assert.deepEqual(snapshot.seenInputIds, ['delivery-turn-1', 'batch-id-1', 'batch-id-2', 'delivery-turn-2']);
  assert.equal(snapshot.outputs.length, 1);
  assert.equal(snapshot.outputs[0]?.phase, 'progress');
  assert.equal(snapshot.outputs[0]?.text, 'Starting command...');
  assert.match(snapshot.error ?? '', /failed or was interrupted/i);

  const callsBeforeReadHistory = harness.calls.length;
  assert.deepEqual(await server.readHistory('persisted-session-1'), []);
  assert.equal(harness.calls.length, callsBeforeReadHistory);
});

test('steer rejects explicitly with RejectedInputError and summarizeTitle delegates to headless runner with AbortSignal cancellation', async t => {
  const harness = new FakeAcpHarness();
  const capturedTitleInputs: AgyTitleRunInput[] = [];
  const { server, anchorCwd } = await createServer(
    t,
    harness,
    { titleModel: 'gemini-4-carbon-low', titleTimeoutMs: 5_000 },
    {
      titleRunner: async input => {
        capturedTitleInputs.push(input);
        if (input.signal?.aborted) throw new Error('aborted');
        if (input.text.includes('WAIT_FOR_ABORT')) {
          await new Promise<void>((_, reject) => {
            input.signal?.addEventListener('abort', () => reject(new Error('title aborted')), { once: true });
          });
        }
        return 'Concise task title';
      },
    },
  );

  await assert.rejects(
    server.steer({
      threadId: 'agy-session-1',
      turnId: 'turn-1',
      deliveryId: 'd-steer',
      input: [{ kind: 'text', text: 'Interrupt me' }],
    }),
    RejectedInputError,
  );
  assert.equal(harness.connections, 0);

  const title = await server.summarizeTitle({
    taskId: 'task-title-1',
    cwd: anchorCwd,
    text: 'Investigate intermittent login timeout in staging cluster',
  });
  assert.equal(title, 'Concise task title');
  assert.equal(capturedTitleInputs[0]?.model, 'gemini-4-carbon-low');
  assert.equal(capturedTitleInputs[0]?.effort, 'low');

  const preAborted = new AbortController();
  preAborted.abort(new Error('already cancelled'));
  await assert.rejects(
    server.summarizeTitle({ taskId: 'task-title-2', cwd: anchorCwd, text: 'Anything', signal: preAborted.signal }),
  );

  const inFlight = new AbortController();
  const pendingTitle = server.summarizeTitle({
    taskId: 'task-title-3',
    cwd: anchorCwd,
    text: 'WAIT_FOR_ABORT',
    signal: inFlight.signal,
  });
  await waitFor(() => capturedTitleInputs.length === 2);
  inFlight.abort();
  await assert.rejects(pendingTitle, /aborted/i);

  const slowServer = new AgyAppServer({
    anchorCwd,
    executable: process.execPath,
    requestTimeoutMs: 1_000,
    titleTimeoutMs: 10_000,
    env: { ...process.env },
  });
  t.after(() => slowServer.close());
  const childAbort = new AbortController();
  childAbort.abort();
  await assert.rejects(
    slowServer.summarizeTitle({ taskId: 'task-child', cwd: anchorCwd, text: 'Slow task', signal: childAbort.signal }),
  );

  await server.close();
  await assert.rejects(
    server.summarizeTitle({ taskId: 'task-after-close', cwd: anchorCwd, text: 'Closed' }),
    /closed/i,
  );
});

test('transport crash during session/prompt dispatch rejects startTurn with UncertainOperationError instead of falsely acknowledging delivery', async t => {
  const harness = new FakeAcpHarness({
    onPrompt: (_control, _session, h) => {
      h.disconnect('process crashed mid-prompt dispatch');
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { promptAckDelayMs: 50 });
  const sessionId = await server.createThread({
    taskId: 'task-crash-prompt',
    cwd: anchorCwd,
    instructions: 'Crash test',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  await assert.rejects(
    server.startTurn({
      threadId: sessionId,
      deliveryId: 'lost-dispatch-1',
      input: [{ kind: 'text', text: 'Crash before ack' }],
    }),
    UncertainOperationError,
  );
});

test('session/load replay detects interrupted turns for unfinished, failed, or tool-ended turns without a final agent response', async t => {
  const harness = new FakeAcpHarness();
  const { server, anchorCwd } = await createServer(t, harness);

  harness.sessions.set('unfinished-tool-session', {
    sessionId: 'unfinished-tool-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-unfinished]\nCheck repo' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me inspect the repo first.' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'execute', name: 'run_command', status: 'in_progress', title: 'git status' },
    ],
  });
  const unfinished = await server.inspect('unfinished-tool-session', 'Inst', 'gemini-4-carbon', 'low', 'task-1', 'worker', anchorCwd);
  assert.equal(unfinished.status, 'interrupted');
  assert.equal(unfinished.outputs[0]?.phase, 'progress');
  assert.equal(unfinished.outputs[0]?.text, 'Let me inspect the repo first.');

  harness.sessions.set('failed-tool-session', {
    sessionId: 'failed-tool-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-failed]\nRun check' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running command now...' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-2', kind: 'execute', name: 'run_command', status: 'failed', title: 'npm test' },
    ],
  });
  const failed = await server.inspect('failed-tool-session', 'Inst', 'gemini-4-carbon', 'low', 'task-2', 'worker', anchorCwd);
  assert.equal(failed.status, 'interrupted');
  assert.equal(failed.outputs[0]?.phase, 'progress');
  assert.equal(failed.outputs[0]?.text, 'Running command now...');

  harness.sessions.set('tool-ended-no-final-session', {
    sessionId: 'tool-ended-no-final-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-tool-only]\nInvestigate #2199' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-2b', kind: 'execute', name: 'run_command', status: 'completed', title: 'git grep' },
    ],
  });
  const toolOnly = await server.inspect('tool-ended-no-final-session', 'Inst', 'gemini-4-carbon', 'low', 'task-2b', 'worker', anchorCwd);
  assert.equal(toolOnly.status, 'interrupted');
  assert.equal(toolOnly.outputs.length, 0);
  assert.match(toolOnly.error ?? '', /without a subsequent final agent response/i);

  harness.sessions.set('tool-ended-with-progress-and-thought-session', {
    sessionId: 'tool-ended-with-progress-and-thought-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-tool-thought]\nInvestigate #2199' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Step 3/6 inspecting monitor hooks.' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-2c', kind: 'execute', name: 'run_command', status: 'completed', title: 'gh pr list' },
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking about next verification command...' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '   \n  ' } },
    ],
  });
  const toolThenThought = await server.inspect('tool-ended-with-progress-and-thought-session', 'Inst', 'gemini-4-carbon', 'low', 'task-2c', 'worker', anchorCwd);
  assert.equal(toolThenThought.status, 'interrupted');
  assert.equal(toolThenThought.outputs.length, 1);
  assert.equal(toolThenThought.outputs[0]?.phase, 'progress');
  assert.equal(toolThenThought.outputs[0]?.text, 'Step 3/6 inspecting monitor hooks.   \n  ');
  assert.match(toolThenThought.error ?? '', /without a subsequent final agent response/i);

  harness.sessions.set('failed-tool-then-final-session', {
    sessionId: 'failed-tool-then-final-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-recover-final]\nRun check' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-2d', kind: 'execute', name: 'run_command', status: 'failed', title: 'npm test' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Handled the error and finished.' } },
    ],
  });
  const failedThenFinal = await server.inspect('failed-tool-then-final-session', 'Inst', 'gemini-4-carbon', 'low', 'task-2d', 'worker', anchorCwd);
  assert.equal(failedThenFinal.status, 'completed');
  assert.equal(failedThenFinal.outputs.length, 1);
  assert.equal(failedThenFinal.outputs[0]?.phase, 'final');
  assert.equal(failedThenFinal.outputs[0]?.text, 'Handled the error and finished.');

  harness.sessions.set('completed-turn-session', {
    sessionId: 'completed-turn-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-complete]\nRun check' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running command...' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-3', kind: 'execute', name: 'run_command', status: 'completed', title: 'npm test' },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All tests passed.' } },
    ],
  });
  const completed = await server.inspect('completed-turn-session', 'Inst', 'gemini-4-carbon', 'low', 'task-3', 'worker', anchorCwd);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.outputs.length, 1);
  assert.equal(completed.outputs[0]?.phase, 'final');
  assert.equal(completed.outputs[0]?.text, 'All tests passed.');
});

test('fresh AgyAppServer after restart passes project cwd to session/load instead of falling back to anchorCwd', async t => {
  const harness = new FakeAcpHarness();
  const projectDir = await mkdtemp(join(tmpdir(), 'agy-project-cwd-'));
  t.after(() => rm(projectDir, { recursive: true, force: true }));
  const { server: first } = await createServer(t, harness);
  const sessionId = await first.createThread({
    taskId: 'task-restart-cwd',
    role: 'worker',
    cwd: projectDir,
    instructions: 'Initial instructions',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  await first.close();

  const { server: restarted, anchorCwd } = await createServer(t, harness);
  assert.notEqual(projectDir, anchorCwd);
  await restarted.inspect(sessionId, 'Initial instructions', 'gemini-4-carbon', 'low', 'task-restart-cwd', 'worker', projectDir);

  const loadCall = harness.calls.findLast(call => call.method === 'session/load');
  assert.equal(loadCall?.params?.cwd, projectDir);
  assert.equal(harness.sessions.get(sessionId)?.cwd, projectDir);
});

test('releaseThread closes session, revokes MCP token, drops local state, retries on transient close error, and handles -32002 cleanly', async t => {
  let closeAttempts = 0;
  let closeMode: 'ok' | 'transient-once' | 'not-found' = 'ok';
  const harness = new FakeAcpHarness({
    onClose: (_sessionId, session, { reply, fail }) => {
      closeAttempts += 1;
      if (closeMode === 'transient-once' && closeAttempts === 1) {
        fail(-32603, 'Temporary session close failure');
        return;
      }
      if (closeMode === 'not-found') {
        fail(-32002, 'Session not found');
        return;
      }
      if (session) session.closed = true;
      reply({});
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);

  const s1 = await server.createThread({
    taskId: 'task-rel-1',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Release contract',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  const s1Mcp = harness.sessions.get(s1)!.mcpServers[0]!;
  assert.equal(await server.executionUse(s1), 'idle');
  assert.equal(
    (await postMcp(s1Mcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: s1Mcp.headers[0]!.value })).status,
    200,
  );

  await server.releaseThread(s1);
  assert.equal(harness.sessions.get(s1)?.closed, true);
  assert.equal(await server.executionUse(s1), 'unknown');
  assert.equal(
    (await postMcp(s1Mcp.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: s1Mcp.headers[0]!.value })).status,
    403,
  );

  closeAttempts = 0;
  closeMode = 'transient-once';
  const s2 = await server.createThread({
    taskId: 'task-rel-2',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Retry close contract',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  const s2Mcp = harness.sessions.get(s2)!.mcpServers[0]!;
  const connectionsBefore = harness.connections;

  await assert.rejects(server.releaseThread(s2), /Temporary session close failure/);
  assert.equal(harness.connections, connectionsBefore, 'transient close RPC error must keep transport healthy');
  assert.equal(await server.executionUse(s2), 'idle', 'session entry must be retained for retry');
  assert.equal(
    (await postMcp(s2Mcp.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { Authorization: s2Mcp.headers[0]!.value })).status,
    200,
  );

  await server.releaseThread(s2);
  assert.equal(closeAttempts, 2);
  assert.equal(harness.sessions.get(s2)?.closed, true);
  assert.equal(await server.executionUse(s2), 'unknown');
  assert.equal(
    (await postMcp(s2Mcp.url, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { Authorization: s2Mcp.headers[0]!.value })).status,
    403,
  );

  closeMode = 'not-found';
  const s3 = await server.createThread({
    taskId: 'task-rel-3',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Already closed contract',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  const s3Mcp = harness.sessions.get(s3)!.mcpServers[0]!;
  await server.releaseThread(s3);
  assert.equal(await server.executionUse(s3), 'unknown');
  assert.equal(
    (await postMcp(s3Mcp.url, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, { Authorization: s3Mcp.headers[0]!.value })).status,
    403,
  );
});

test('releaseThread waits for pending session/load before closing and reloads cleanly via session/load and session/resume with fresh MCP tokens', async t => {
  let loadStarted = false;
  let releaseLoadGate: (() => void) | null = null;
  let blockNextLoad = false;

  const harness = new FakeAcpHarness({
    onAttach: async method => {
      if (method === 'session/load' && blockNextLoad) {
        blockNextLoad = false;
        loadStarted = true;
        await new Promise<void>(resolve => { releaseLoadGate = resolve; });
      }
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);

  const sessionId = await server.createThread({
    taskId: 'task-rel-load',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Reload contract',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  const initialMcp = harness.sessions.get(sessionId)!.mcpServers[0]!;
  await server.releaseThread(sessionId);
  assert.equal(await server.executionUse(sessionId), 'unknown');

  blockNextLoad = true;
  const inspectPromise = server.inspect(sessionId, 'Reload contract', 'gemini-4-neon', 'high', 'task-rel-load', 'worker', anchorCwd);
  await waitFor(() => loadStarted);

  const closesBeforeRelease = harness.calls.filter(call => call.method === 'session/close').length;
  const releasePromise = server.releaseThread(sessionId);
  await delay(10);
  assert.equal(harness.calls.filter(call => call.method === 'session/close').length, closesBeforeRelease, 'must wait for pending load to settle');

  releaseLoadGate!();
  await Promise.all([inspectPromise, releasePromise]);

  const duringLoadMcp = harness.sessions.get(sessionId)!.mcpServers[0]!;
  assert.notEqual(duringLoadMcp.url, initialMcp.url);
  assert.equal(harness.calls.filter(call => call.method === 'session/close').length, closesBeforeRelease + 1);
  assert.equal(harness.sessions.get(sessionId)?.closed, true);
  assert.equal(await server.executionUse(sessionId), 'unknown');
  assert.equal(
    (await postMcp(duringLoadMcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: duringLoadMcp.headers[0]!.value })).status,
    403,
    'MCP token issued by the in-flight load must be revoked once released',
  );

  const callsBeforeInspectReload = harness.calls.length;
  await server.inspect(sessionId, 'Reload contract', 'gemini-4-neon', 'high', 'task-rel-load', 'worker', anchorCwd);
  assert.ok(harness.calls.slice(callsBeforeInspectReload).some(call => call.method === 'session/load'));
  const reloadedMcp = harness.sessions.get(sessionId)!.mcpServers[0]!;
  assert.notEqual(reloadedMcp.url, duringLoadMcp.url);
  assert.equal(
    (await postMcp(reloadedMcp.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: reloadedMcp.headers[0]!.value })).status,
    200,
  );
  assert.equal(await server.executionUse(sessionId), 'idle');

  await server.releaseThread(sessionId);
  const callsBeforeResumeReload = harness.calls.length;
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));
  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'after-release-resume',
    input: [{ kind: 'text', text: 'Continue after release' }],
  });
  await waitFor(() => events.some(event => event.threadId === sessionId && event.kind === 'turn_end'));
  assert.ok(harness.calls.slice(callsBeforeResumeReload).some(call => call.method === 'session/resume'));
  const resumedMcp = harness.sessions.get(sessionId)!.mcpServers[0]!;
  assert.notEqual(resumedMcp.url, reloadedMcp.url);
  assert.equal(
    (await postMcp(resumedMcp.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { Authorization: resumedMcp.headers[0]!.value })).status,
    200,
  );
});

test('idle per-session worker exit (-32002 before update) reloads via session/load, restores profile/MCP/cwd, avoids spurious events, and isolates sibling sessions', async t => {
  const projectCwd = await realpath(await mkdtemp(join(tmpdir(), 'agy-idle-reload-cwd-')));
  t.after(() => rm(projectCwd, { recursive: true, force: true }));

  const pending = new Map<string, ActivePromptControl>();
  const observedPrompts: {
    sessionId: string;
    cwd: string;
    model: string;
    thought: string | null;
    mode: string;
    instructions: string;
    mcpUrl: string;
  }[] = [];

  const harness = new FakeAcpHarness({
    resetOnAttach: true,
    initialModel: 'gemini-4-carbon',
    initialThoughtLevel: 'low',
    initialMode: 'default',
    onPrompt: (control, session) => {
      observedPrompts.push({
        sessionId: control.sessionId,
        cwd: session.cwd,
        model: session.currentModel,
        thought: session.currentThoughtLevel,
        mode: session.currentMode,
        instructions: session.systemPromptAppend,
        mcpUrl: session.mcpServers[0]?.url ?? '',
      });
      if (control.sessionId === 'agy-session-2') {
        pending.set(control.sessionId, control);
        control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 's2 running' } });
        return;
      }
      const blocks = (control.prompt as { type: string; text?: string }[] | undefined) ?? [];
      const userText = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
      session.historyUpdates.push(
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: userText } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 's1 ok' } },
      );
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 's1 ok' } });
      control.complete('end_turn');
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { permissionMode: 'accept-edits' });
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));
  server.setProjectHandler(async req => ({ ok: true, threadId: req.threadId }));

  const s1 = await server.createThread({
    taskId: 'task-idle-s1',
    role: 'worker',
    cwd: projectCwd,
    instructions: 'Strict S1 instructions',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
  });
  const s2 = await server.createThread({
    taskId: 'task-active-s2',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Sibling S2 instructions',
    model: 'claude-opus-5-5',
    reasoningEffort: 'medium',
  });

  const s1Turn1 = await server.startTurn({
    threadId: s1,
    deliveryId: 'idle-s1-msg-1',
    input: [{ kind: 'text', text: 'Initial S1 message' }],
  });
  await waitFor(() => events.some(event => event.threadId === s1 && event.turnId === s1Turn1 && event.kind === 'turn_end'));

  const s2Turn1 = await server.startTurn({
    threadId: s2,
    deliveryId: 'sibling-s2-msg-1',
    input: [{ kind: 'text', text: 'Long sibling turn' }],
  });
  await waitFor(() => pending.has(s2));

  const oldS1Mcp = harness.sessions.get(s1)!.mcpServers[0]!;
  const s2Mcp = harness.sessions.get(s2)!.mcpServers[0]!;
  const connectionsBefore = harness.connections;
  const callsBefore = harness.calls.length;
  const eventsBefore = events.length;

  harness.sessions.get(s1)!.closed = true;

  const s1Turn2 = await server.startTurn({
    threadId: s1,
    deliveryId: 'idle-s1-msg-2',
    input: [{ kind: 'text', text: 'After idle worker exit' }],
  });
  await waitFor(() => events.slice(eventsBefore).some(event => event.threadId === s1 && event.turnId === s1Turn2 && event.kind === 'turn_end'));

  assert.equal(harness.connections, connectionsBefore, 'shared ACP router must stay alive');
  const s1Calls = harness.calls
    .slice(callsBefore)
    .filter(call => call.params?.sessionId === s1)
    .map(call => call.method === 'session/set_config_option' ? `${call.method}:${call.params?.configId}=${call.params?.value}` : call.method);
  assert.deepEqual(s1Calls, [
    'session/prompt',
    'session/load',
    'session/set_config_option:model=gemini-4-neon',
    'session/set_config_option:thought_level=xhigh',
    'session/set_mode',
    'session/prompt',
  ]);

  const newS1Mcp = harness.sessions.get(s1)!.mcpServers[0]!;
  assert.notEqual(newS1Mcp.url, oldS1Mcp.url, 'reload must issue a fresh MCP token');
  assert.equal(
    (await postMcp(oldS1Mcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: oldS1Mcp.headers[0]!.value })).status,
    403,
    'previous MCP token must be revoked',
  );
  assert.equal(
    (await postMcp(newS1Mcp.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: newS1Mcp.headers[0]!.value })).status,
    200,
    'reloaded MCP token must be active',
  );

  const s1SecondPrompt = observedPrompts.filter(item => item.sessionId === s1).at(-1);
  assert.deepEqual(s1SecondPrompt, {
    sessionId: s1,
    cwd: projectCwd,
    model: 'gemini-4-neon',
    thought: 'xhigh',
    mode: 'accept-edits',
    instructions: 'Strict S1 instructions',
    mcpUrl: newS1Mcp.url,
  });

  const s1Events = events.slice(eventsBefore).filter(event => event.threadId === s1);
  assert.equal(s1Events.some(event => event.kind === 'error'), false, 'silent dead-worker reload must emit zero error events');
  assert.deepEqual(
    s1Events.filter(event => event.kind === 'turn_start' || event.kind === 'turn_end').map(event => ({ kind: event.kind, turnId: event.turnId })),
    [
      { kind: 'turn_start', turnId: s1Turn2 },
      { kind: 'turn_end', turnId: s1Turn2 },
    ],
  );

  assert.equal(await server.executionUse(s2), 'busy', 'sibling S2 must remain unaffected');
  const s2McpRes = await postMcp(
    s2Mcp.url,
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_agent_message', arguments: { requestId: 'sib-1', taskId: 'coord-1', text: 'alive' } } },
    { Authorization: s2Mcp.headers[0]!.value },
  );
  assert.equal(s2McpRes.status, 200);
  assert.equal((s2McpRes.json.result as { isError: boolean }).isError, false);
  pending.get(s2)!.complete('end_turn');
  await waitFor(() => events.some(event => event.threadId === s2 && event.turnId === s2Turn1 && event.kind === 'turn_end'));
});

test('ControlPlaneRuntime + AgyAppServer recovers dead idle coordinator worker across follow-up messages without uncertain deadlock or false notices', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-agy-dead-worker-e2e-')));
  const deliveredTexts: string[] = [];
  const harness = new FakeAcpHarness({
    resetOnAttach: true,
    onPrompt: (control, session) => {
      const blocks = (control.prompt as { type: string; text?: string }[] | undefined) ?? [];
      const userText = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
      deliveredTexts.push(userText);
      const replyText = `handled-${deliveredTexts.length}`;
      session.historyUpdates.push(
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: userText } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
      );
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } });
      control.complete('end_turn');
    },
  });
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 400, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: harness.transportFactory, titleRunner: async ({ text }) => text.slice(0, 24) || 'Task' },
  );
  const feishu = new FeishuFake();
  const config = configSchema.parse({
    dataDir: root,
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      worker: [{ backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'high' }],
    },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });
  const loop = new ControlPlaneRuntime(
    config,
    { github: new GitHubFake(), feishu, codex: new CodexFake(), agy },
    new ControlPlaneStore(root),
  );
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  await loop.tick();
  const project = loop.store.projects.project('app');
  assert.ok(project);
  const coordinatorId = project.coordinatorTaskId;
  const coordinatorBefore = loop.store.actors.task(coordinatorId);
  assert.ok(coordinatorBefore.chatId);

  const waitCoordinatorIdle = async () => {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      await loop.tick();
      const task = loop.store.actors.task(coordinatorId);
      if (task.threadId && task.status === 'idle') return task;
      await delay(10);
    }
    assert.fail('Coordinator did not reach idle within timeout');
  };

  await waitCoordinatorIdle();
  deliveredTexts.length = 0;

  await loop.receive({
    id: 'coord-msg-1',
    chatId: coordinatorBefore.chatId,
    senderId: 'owner',
    chatType: 'group',
    text: 'Message one before idle exit',
    attachments: [],
    createdAt: Date.now(),
  });
  const afterMsg1 = await waitCoordinatorIdle();
  assert.ok(afterMsg1.threadId);
  assert.equal(loop.store.mailbox.input(coordinatorId, 'coord-msg-1')?.status, 'delivered');

  const connectionsBefore = harness.connections;
  const loadsBefore = harness.calls.filter(call => call.method === 'session/load').length;
  harness.sessions.get(afterMsg1.threadId)!.closed = true;

  await loop.receive({
    id: 'coord-msg-2',
    chatId: coordinatorBefore.chatId,
    senderId: 'owner',
    chatType: 'group',
    text: 'Message two after idle worker exit',
    attachments: [],
    createdAt: Date.now() + 1,
  });
  await waitCoordinatorIdle();

  await loop.receive({
    id: 'coord-msg-3',
    chatId: coordinatorBefore.chatId,
    senderId: 'owner',
    chatType: 'group',
    text: 'Message three proves mailbox unblocked',
    attachments: [],
    createdAt: Date.now() + 2,
  });
  await waitCoordinatorIdle();

  assert.equal(loop.store.mailbox.input(coordinatorId, 'coord-msg-1')?.status, 'delivered');
  assert.equal(loop.store.mailbox.input(coordinatorId, 'coord-msg-2')?.status, 'delivered');
  assert.equal(loop.store.mailbox.input(coordinatorId, 'coord-msg-3')?.status, 'delivered');
  assert.equal(loop.store.mailbox.hasInputs(coordinatorId, { statuses: ['delivering', 'uncertain'] }), false);
  assert.equal(harness.connections, connectionsBefore);
  assert.equal(harness.calls.filter(call => call.method === 'session/load').length, loadsBefore + 1);
  assert.equal(deliveredTexts.length, 3);
  assert.match(deliveredTexts[0]!, /Message one before idle exit/);
  assert.match(deliveredTexts[1]!, /Message two after idle worker exit/);
  assert.match(deliveredTexts[2]!, /Message three proves mailbox unblocked/);
  assert.equal(
    feishu.sent.some(msg => /不确定|未自动重发|Session not found/.test(msg.text)),
    false,
    'must not post false uncertain delivery notices to Feishu',
  );
});

test('dead-session reload idempotency guard skips duplicate prompt when replay already contains deliveryId and throws uncertain on partial batch', async t => {
  const harness = new FakeAcpHarness({ resetOnAttach: true });
  const { server, anchorCwd } = await createServer(t, harness);
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));

  const sessionId = await server.createThread({
    taskId: 'task-idemp',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Idempotency guard',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });

  const session = harness.sessions.get(sessionId)!;
  session.historyUpdates.push(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:already-persisted-1]\nAlready saved' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Persisted answer' } },
  );
  session.closed = true;

  const callsBeforeFull = harness.calls.length;
  const eventsBeforeFull = events.length;
  const reconciledTurnId = await server.startTurn({
    threadId: sessionId,
    deliveryId: 'already-persisted-1',
    input: [{ kind: 'text', text: 'Already saved' }],
  });

  const callsAfterFull = harness.calls.slice(callsBeforeFull);
  assert.equal(callsAfterFull.filter(call => call.method === 'session/prompt').length, 1, 'must not resend prompt once deliveryId is found in replay');
  assert.equal(callsAfterFull.filter(call => call.method === 'session/load').length, 1);
  assert.match(reconciledTurnId, /^reconciled:/);
  assert.equal(events.slice(eventsBeforeFull).length, 0, 'reconciled already-persisted delivery must not emit bogus turn events');

  const inspected = await server.inspect(sessionId);
  assert.ok(inspected.seenInputIds.includes('already-persisted-1'));
  assert.ok(inspected.outputs.some(out => out.text === 'Persisted answer'));

  session.historyUpdates.push(
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:partial-1]\nBatch start' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial answer' } },
  );
  session.closed = true;
  const callsBeforePartial = harness.calls.length;

  await assert.rejects(
    server.startTurn({
      threadId: sessionId,
      deliveryId: 'partial-1',
      additionalDeliveryIds: ['partial-2'],
      input: [{ kind: 'text', text: 'Partial batch' }],
    }),
    UncertainOperationError,
  );
  const callsAfterPartial = harness.calls.slice(callsBeforePartial);
  assert.equal(callsAfterPartial.filter(call => call.method === 'session/prompt').length, 1, 'partial batch must not resend prompt');
  assert.equal(callsAfterPartial.filter(call => call.method === 'session/load').length, 1);
});

test('dead-session reload is bounded to one retry when session/load returns -32002 or second session/prompt also returns -32002', async t => {
  let failLoadWithNotFound = false;
  let forcePromptNotFound = false;

  const harness = new FakeAcpHarness({
    onAttach: (method, _sessionId, _session, controls) => {
      if (method === 'session/load' && failLoadWithNotFound) {
        controls.fail(-32002, 'Session not found on disk');
      }
    },
    onPrompt: control => {
      if (forcePromptNotFound) {
        control.fail(-32002, 'Session not found after reload');
        return;
      }
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
      control.complete('end_turn');
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));

  const missingDiskSession = await server.createThread({
    taskId: 'task-missing-disk',
    cwd: anchorCwd,
    instructions: 'Missing on disk',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  harness.sessions.get(missingDiskSession)!.closed = true;
  failLoadWithNotFound = true;
  const callsBeforeMissing = harness.calls.length;

  await assert.rejects(
    server.startTurn({
      threadId: missingDiskSession,
      deliveryId: 'missing-disk-1',
      input: [{ kind: 'text', text: 'Hello' }],
    }),
    /Session not found on disk/,
  );
  const missingCalls = harness.calls.slice(callsBeforeMissing);
  assert.equal(missingCalls.filter(call => call.method === 'session/prompt').length, 1);
  assert.equal(missingCalls.filter(call => call.method === 'session/load').length, 1);

  failLoadWithNotFound = false;
  const persistentFailSession = await server.createThread({
    taskId: 'task-double-fail',
    cwd: anchorCwd,
    instructions: 'Double fail',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  harness.sessions.get(persistentFailSession)!.closed = true;
  forcePromptNotFound = true;
  const callsBeforeDouble = harness.calls.length;

  await assert.rejects(
    server.startTurn({
      threadId: persistentFailSession,
      deliveryId: 'double-fail-1',
      input: [{ kind: 'text', text: 'Hello again' }],
    }),
    /Session not found after reload/,
  );
  const doubleCalls = harness.calls.slice(callsBeforeDouble);
  assert.equal(doubleCalls.filter(call => call.method === 'session/prompt').length, 2, 'must retry prompt at most once');
  assert.equal(doubleCalls.filter(call => call.method === 'session/load').length, 1, 'must reload session at most once');
  assert.ok(events.some(event => event.threadId === persistentFailSession && event.kind === 'error' && event.text.includes('Session not found after reload')));
});

test('applyAndVerifyConfig does not wrap -32002 session-not-found on session/set_config_option into InvalidExecutionProfileError', async t => {
  let failConfigId: 'model' | 'thought_level' | null = null;
  let failCode = -32002;
  let failMessage = 'Session not found';

  const harness = new FakeAcpHarness({
    onSetConfigOption: ({ configId }, _session, controls) => {
      if (failConfigId === configId) {
        controls.fail(failCode, failMessage);
      }
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);

  failConfigId = 'model';
  failCode = -32002;
  failMessage = 'Session not found';
  await assert.rejects(
    server.createThread({
      taskId: 'task-cfg-model-gone',
      cwd: anchorCwd,
      instructions: 'Model config session gone',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    }),
    error => {
      assert.equal(error instanceof InvalidExecutionProfileError, false, '-32002 on model set_config_option must not become InvalidExecutionProfileError');
      assert.match(error instanceof Error ? error.message : String(error), /Session not found/);
      return true;
    },
  );

  failConfigId = 'thought_level';
  failCode = -32002;
  failMessage = 'Session not found';
  await assert.rejects(
    server.createThread({
      taskId: 'task-cfg-effort-gone',
      cwd: anchorCwd,
      instructions: 'Effort config session gone',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    }),
    error => {
      assert.equal(error instanceof InvalidExecutionProfileError, false, '-32002 on thought_level set_config_option must not become InvalidExecutionProfileError');
      assert.match(error instanceof Error ? error.message : String(error), /Session not found/);
      return true;
    },
  );

  failConfigId = 'thought_level';
  failCode = -32602;
  failMessage = 'Invalid thought_level';
  await assert.rejects(
    server.createThread({
      taskId: 'task-cfg-effort-invalid',
      cwd: anchorCwd,
      instructions: 'Effort config genuinely invalid',
      model: 'gemini-4-neon',
      reasoningEffort: 'xhigh',
    }),
    InvalidExecutionProfileError,
  );
});

test('ControlPlaneRuntime auto-recovers a worker interrupted right after a completed tool call across restart instead of stranding it idle', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-agy-tool-gap-recover-')));
  const recoveredPrompts: string[] = [];
  const harness = new FakeAcpHarness({
    resetOnAttach: true,
    onPrompt: (control, session) => {
      const blocks = (control.prompt as { type: string; text?: string }[] | undefined) ?? [];
      const userText = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
      if (session.sessionId === 'worker-session-2199') {
        recoveredPrompts.push(userText);
      }
      const replyText = session.sessionId === 'worker-session-2199'
        ? 'Resumed after interruption and completed the report.'
        : 'Coordinator noted status.';
      session.historyUpdates.push(
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: userText } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } },
      );
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } });
      control.complete('end_turn');
    },
  });

  const store = new ControlPlaneStore(root);
  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'app',
    sourceId: 'project:app',
    prompt: 'Coordinate App',
    contextDirectory: root,
    skillPath: null,
    createdAt: 1_000,
  });
  store.actors.saveTask({
    ...coord,
    status: 'idle',
    executionStatus: 'idle',
    chatId: 'oc_app_coord',
    threadId: 'coord-session-1',
    threadBackend: 'agy',
    threadNode: 'local',
    updatedAt: 1_010,
  });
  const worker = store.actors.createWorker({
    id: 'worker-2199',
    projectId: 'app',
    sourceId: 'project:app:dispatch:coord-1:ro-2199',
    contextDirectory: root,
    skillPath: null,
    displayTitle: 'OpenTest#2199 只读调研',
    prompt: 'Investigate #2199 and report findings.',
    dispatchedAt: 1_020,
    dispatchRequestId: 'ro-2199',
    dispatchedByActorId: coord.id,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
    createdAt: 1_020,
  });
  store.actors.saveTask({
    ...worker,
    status: 'running',
    executionStatus: 'running',
    threadId: 'worker-session-2199',
    threadBackend: 'agy',
    threadNode: 'local',
    turnId: 'live-turn-before-restart',
    updatedAt: 1_030,
  });
  store.close();

  harness.sessions.set('coord-session-1', {
    sessionId: 'coord-session-1',
    cwd: root,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-neon',
    currentThoughtLevel: 'xhigh',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:coord-init]\nStart' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Coordinator ready.' } },
    ],
  });
  harness.sessions.set('worker-session-2199', {
    sessionId: 'worker-session-2199',
    cwd: root,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-neon',
    currentThoughtLevel: 'high',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:ro-2199-init]\nInvestigate #2199' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-gh-pr', kind: 'execute', name: 'run_command', status: 'completed', title: 'gh pr list' },
    ],
  });

  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 400, promptAckDelayMs: 5, permissionMode: 'bypass' },
    { transportFactory: harness.transportFactory, titleRunner: async ({ text }) => text.slice(0, 24) || 'Task' },
  );
  const config = configSchema.parse({
    dataDir: root,
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'xhigh' },
      worker: [{ backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' }],
    },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });
  const loop = new ControlPlaneRuntime(
    config,
    { github: new GitHubFake(), feishu: new FeishuFake(), codex: new CodexFake(), agy },
    new ControlPlaneStore(root),
  );
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.recover();
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    await loop.tick();
    if (recoveredPrompts.length > 0 && loop.store.actors.task(worker.id).status === 'idle') break;
    await delay(15);
  }

  assert.equal(recoveredPrompts.length, 1, 'interrupted worker after tool_end must receive automatic recovery continuation');
  assert.match(recoveredPrompts[0]!, /confirmed interrupted/i);
  const finalWorker = loop.store.actors.task(worker.id);
  assert.equal(finalWorker.status, 'idle');
  assert.equal(finalWorker.executionStatus, 'completed');
  assert.equal(loop.store.actors.lastFinalSummary(worker.id), 'Resumed after interruption and completed the report.');
});

test('role-scoped MCP server naming isolates coordinator and worker schemas and permission auto-approval', async t => {
  const activeControls = new Map<string, ActivePromptControl>();
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      activeControls.set(control.sessionId, control);
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ready' } });
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { requestTimeoutMs: 80 });

  const coordinatorSessionId = await server.createThread({
    taskId: 'task-coord-iso',
    role: 'coordinator',
    cwd: anchorCwd,
    instructions: 'Coordinator session',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  const workerSessionId = await server.createThread({
    taskId: 'task-worker-iso',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Worker session',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });

  const coordMcp = harness.sessions.get(coordinatorSessionId)?.mcpServers[0];
  const workerMcp = harness.sessions.get(workerSessionId)?.mcpServers[0];
  assert.ok(coordMcp);
  assert.ok(workerMcp);
  const expectedCoordServerName = server.mcpBridge.serverNameForRole('coordinator');
  const expectedWorkerServerName = server.mcpBridge.serverNameForRole('worker');
  assert.notEqual(expectedCoordServerName, expectedWorkerServerName);
  assert.equal(coordMcp.name, expectedCoordServerName);
  assert.equal(workerMcp.name, expectedWorkerServerName);
  assert.notEqual(coordMcp.name, workerMcp.name, 'coordinator and worker must not share the same MCP server name');
  assert.match(coordMcp.name, /^agent_loop_[a-f0-9]+_coordinator$/);
  assert.match(workerMcp.name, /^agent_loop_[a-f0-9]+_worker$/);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedCoordServerName}_manage_decision`, 'coordinator'), true);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedWorkerServerName}_send_agent_message`, 'worker'), true);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedWorkerServerName}_manage_decision`, 'worker'), false);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedCoordServerName}_send_agent_message`, 'worker'), false);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedWorkerServerName}_send_agent_message`, 'coordinator'), false);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedCoordServerName}_manage_decision`), true);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedWorkerServerName}_send_agent_message`), true);
  assert.equal(server.mcpBridge.isOwnMcpPermissionTool(`mcp_${expectedWorkerServerName}_manage_decision`), false);

  await server.startTurn({ threadId: coordinatorSessionId, deliveryId: 'coord-iso-1', input: [{ kind: 'text', text: 'decide' }] });
  await server.startTurn({ threadId: workerSessionId, deliveryId: 'worker-iso-1', input: [{ kind: 'text', text: 'work' }] });
  await waitFor(() => activeControls.has(coordinatorSessionId) && activeControls.has(workerSessionId));

  const coordControl = activeControls.get(coordinatorSessionId)!;
  const workerControl = activeControls.get(workerSessionId)!;

  const coordOwnTool = `mcp_${coordMcp.name}_manage_decision`;
  coordControl.sendServerRequest('perm-coord-own', 'session/request_permission', {
    sessionId: coordinatorSessionId,
    toolCall: { toolCallId: 'tc-coord-own', name: coordOwnTool, kind: 'other', title: coordOwnTool },
    options: [
      { optionId: 'allow-coord-own', kind: 'allow_once' },
      { optionId: 'reject-coord-own', kind: 'reject_once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-coord-own'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-coord-own')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-coord-own' } },
  );
  assert.equal((await server.inspect(coordinatorSessionId)).requests.length, 0);

  const workerOwnTool = `mcp_${workerMcp.name}_send_agent_message`;
  workerControl.sendServerRequest('perm-worker-own', 'session/request_permission', {
    sessionId: workerSessionId,
    toolCall: { toolCallId: 'tc-worker-own', name: workerOwnTool, kind: 'other', title: workerOwnTool },
    options: [
      { optionId: 'allow-worker-own', kind: 'allow_once' },
      { optionId: 'reject-worker-own', kind: 'reject_once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-worker-own'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-worker-own')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-worker-own' } },
  );
  assert.equal((await server.inspect(workerSessionId)).requests.length, 0);

  const workerCoordOnlyTool = `mcp_${workerMcp.name}_manage_decision`;
  workerControl.sendServerRequest('perm-worker-coord-tool', 'session/request_permission', {
    sessionId: workerSessionId,
    toolCall: { toolCallId: 'tc-worker-coord-tool', name: workerCoordOnlyTool, kind: 'other', title: workerCoordOnlyTool },
    options: [
      { optionId: 'allow-wc', kind: 'allow_once' },
      { optionId: 'reject-wc', kind: 'reject_once' },
    ],
  });
  const workerCoordToolReq = (await server.inspect(workerSessionId)).requests.find(r => r.prompt.includes(workerCoordOnlyTool));
  assert.ok(workerCoordToolReq, 'worker session must not auto-approve coordinator-only MCP tool');
  assert.equal(harness.clientResponses.some(r => r.id === 'perm-worker-coord-tool'), false);

  const workerUsingCoordServer = `mcp_${coordMcp.name}_send_agent_message`;
  workerControl.sendServerRequest('perm-worker-coord-server', 'session/request_permission', {
    sessionId: workerSessionId,
    toolCall: { toolCallId: 'tc-worker-coord-server', name: workerUsingCoordServer, kind: 'other', title: workerUsingCoordServer },
    options: [
      { optionId: 'allow-wcs', kind: 'allow_once' },
      { optionId: 'reject-wcs', kind: 'reject_once' },
    ],
  });
  const workerCoordServerReq = (await server.inspect(workerSessionId)).requests.find(r => r.prompt.includes(workerUsingCoordServer));
  assert.ok(workerCoordServerReq, 'worker session must not auto-approve coordinator MCP server name');
  assert.equal(harness.clientResponses.some(r => r.id === 'perm-worker-coord-server'), false);

  const coordUsingWorkerServer = `mcp_${workerMcp.name}_send_agent_message`;
  coordControl.sendServerRequest('perm-coord-worker-server', 'session/request_permission', {
    sessionId: coordinatorSessionId,
    toolCall: { toolCallId: 'tc-coord-worker-server', name: coordUsingWorkerServer, kind: 'other', title: coordUsingWorkerServer },
    options: [
      { optionId: 'allow-cws', kind: 'allow_once' },
      { optionId: 'reject-cws', kind: 'reject_once' },
    ],
  });
  const coordWorkerServerReq = (await server.inspect(coordinatorSessionId)).requests.find(r => r.prompt.includes(coordUsingWorkerServer));
  assert.ok(coordWorkerServerReq, 'coordinator session must not auto-approve worker MCP server name');
  assert.equal(harness.clientResponses.some(r => r.id === 'perm-coord-worker-server'), false);
});
