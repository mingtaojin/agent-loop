import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgyAppServer,
  resolveAgySubprocessEnv,
  supportsConcurrentPromptVersion,
  type AgyOptions,
  type AgyTitleRunInput,
  type AgyTransport,
  type AgyTransportFactory,
  type AgyTransportHandlers,
} from '../src/adapters/agy.js';
import { AgyMcpBridge, type AgyMcpServerConfig } from '../src/adapters/agy-mcp.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { RejectedInputError, SteerDeferredError, TurnChangedError, UncertainOperationError } from '../src/domain.js';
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
  agentVersion?: string;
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
        reply({
          protocolVersion: 1,
          agentCapabilities: { loadSession: true },
          ...(this.hooks.agentVersion !== undefined
            ? { agentInfo: { name: 'Antigravity ACP Server', version: this.hooks.agentVersion } }
            : { agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' } }),
        });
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
  assert.equal(mcpServers[0]?.name, server.mcpBridge.serverName);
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
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_group_message', arguments: { requestId: 'r2', text: 'still alive' } } },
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
    cwd: anchorCwd,
    instructions: 'Approval test',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  await server.startTurn({ threadId: sessionId, deliveryId: 'appr-1', input: [{ kind: 'text', text: 'Run tools' }] });
  await waitFor(() => activeControl !== null);

  const ownToolName = `mcp_${server.mcpBridge.serverName}_send_group_message`;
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

  // Generic call_mcp_tool wrapper used by agy CLI for dynamic/lazy MCP servers.
  activeControl!.sendServerRequest('perm-own-call-mcp', 'session/request_permission', {
    sessionId,
    toolCall: {
      toolCallId: 'tc-own-wrapper',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool project_action',
      args: {
        ServerName: server.mcpBridge.serverName,
        ToolName: 'project_action',
        Arguments: { action: 'status', section: 'overview' },
      },
      rawInput: {
        ServerName: server.mcpBridge.serverName,
        ToolName: 'project_action',
        Arguments: { action: 'status', section: 'overview' },
      },
    },
    options: [
      { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
      { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-own-call-mcp'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-own-call-mcp')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow' } },
  );
  assert.equal((await server.inspect(sessionId)).requests.length, 0);

  // Wrapper payload with rawInput only and another host tool should also auto-approve.
  activeControl!.sendServerRequest('perm-own-call-mcp-raw', 'session/request_permission', {
    sessionId,
    toolCall: {
      toolCallId: 'tc-own-wrapper-raw',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool send_group_message',
      rawInput: {
        ServerName: server.mcpBridge.serverName,
        ToolName: 'send_group_message',
        Arguments: { text: 'hello' },
      },
    },
    options: [
      { optionId: 'allow-raw', kind: 'allow_once', name: 'Allow' },
      { optionId: 'deny-raw', kind: 'reject_once', name: 'Deny' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-own-call-mcp-raw'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-own-call-mcp-raw')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-raw' } },
  );
  assert.equal((await server.inspect(sessionId)).requests.length, 0);

  // Impersonator server, unknown tool, or mismatched args/rawInput via call_mcp_tool must still require approval.
  assert.equal(server.mcpBridge.isOwnMcpPermissionRequest({
    name: 'call_mcp_tool',
    args: { ServerName: 'agent_loop', ToolName: 'project_action' },
  }), false);
  assert.equal(server.mcpBridge.isOwnMcpPermissionRequest({
    name: 'call_mcp_tool',
    args: { ServerName: server.mcpBridge.serverName, ToolName: 'delete_everything' },
  }), false);
  assert.equal(server.mcpBridge.isOwnMcpPermissionRequest({
    name: 'call_mcp_tool',
    args: { ServerName: server.mcpBridge.serverName, ToolName: 'project_action' },
    rawInput: { ServerName: 'external_mcp', ToolName: 'project_action' },
  }), false);
  assert.equal(server.mcpBridge.isOwnMcpPermissionRequest({
    name: 'run_command',
    args: { ServerName: server.mcpBridge.serverName, ToolName: 'project_action' },
  }), false);

  activeControl!.sendServerRequest('perm-fake-call-mcp', 'session/request_permission', {
    sessionId,
    toolCall: {
      toolCallId: 'tc-fake-wrapper',
      name: 'call_mcp_tool',
      kind: 'execute',
      title: 'MCP Tool foreign_tool',
      args: { ServerName: 'foreign_server', ToolName: 'project_action' },
      rawInput: { ServerName: 'foreign_server', ToolName: 'project_action' },
    },
    options: [
      { optionId: 'allow-foreign', kind: 'allow_once' },
      { optionId: 'reject-foreign', kind: 'reject_once' },
    ],
  });
  const foreignReq = (await server.inspect(sessionId)).requests.find(r => r.prompt.includes('MCP Tool foreign_tool'));
  assert.ok(foreignReq);
  assert.equal(foreignReq.kind, 'approval');
  assert.equal(harness.clientResponses.some(r => r.id === 'perm-fake-call-mcp'), false);
  responseMode = 'confirm';
  assert.equal(await server.respondApproval({ request: foreignReq, decision: 'reject' }), 'confirmed');
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-fake-call-mcp')?.result,
    { outcome: { outcome: 'selected', optionId: 'reject-foreign' } },
  );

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

  const coordToolsRes = await postMcp(mcp1.url, { jsonrpc: '2.0', id: 'list-coord', method: 'tools/list' }, { Authorization: `Bearer ${token1}` });
  const workerToolsRes = await postMcp(mcp2.url, { jsonrpc: '2.0', id: 'list-worker', method: 'tools/list' }, { Authorization: `Bearer ${token2}` });
  assert.equal(coordToolsRes.status, 200);
  assert.equal(workerToolsRes.status, 200);
  const coordTools = (coordToolsRes.json.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
  const workerTools = (workerToolsRes.json.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
  assert.deepEqual(coordTools.map(tool => tool.name), ['project_action', 'send_agent_message', 'send_group_message']);
  assert.deepEqual(workerTools.map(tool => tool.name), ['project_action', 'send_agent_message', 'send_group_message']);
  const coordSchemaJson = JSON.stringify(coordTools[0]?.inputSchema);
  const workerSchemaJson = JSON.stringify(workerTools[0]?.inputSchema);
  assert.ok(coordSchemaJson.includes('"dispatch"'));
  assert.ok(!workerSchemaJson.includes('"dispatch"'));
  assert.ok(!coordSchemaJson.includes('"ensure_workspace"'));
  assert.ok(!workerSchemaJson.includes('"ensure_workspace"'));

  const turn1 = await server.startTurn({ threadId: s1, deliveryId: 'mcp-turn-1', input: [{ kind: 'text', text: 'Run' }] });
  await waitFor(() => pending.has(s1));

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

test('steer rejects inactive turn with TurnChangedError and summarizeTitle delegates to headless runner with AbortSignal cancellation', async t => {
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
    TurnChangedError,
  );
  assert.equal(harness.connections, 1);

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

test('session/load replay detects interrupted turns for unfinished or failed tools while preserving completed tool-only turns', async t => {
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

  harness.sessions.set('completed-tool-only-session', {
    sessionId: 'completed-tool-only-session',
    cwd: anchorCwd,
    systemPromptAppend: '',
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    closed: false,
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-tool-only]\nDispatch worker' } },
      { sessionUpdate: 'tool_call', toolCallId: 'tc-2b', kind: 'mcp', name: 'project_action', status: 'completed', title: 'dispatch' },
    ],
  });
  const toolOnly = await server.inspect('completed-tool-only-session', 'Inst', 'gemini-4-carbon', 'low', 'task-2b', 'coordinator', anchorCwd);
  assert.equal(toolOnly.status, 'completed');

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
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_group_message', arguments: { requestId: 'sib-1', text: 'alive' } } },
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

test('AGY startTurn sends additionalContext only on first delivery, change, or after turn failure / reconnect', async t => {
  const sentPrompts: string[] = [];
  let failNextPrompt = false;
  const harness = new FakeAcpHarness({
    onPrompt: (control, session) => {
      const blocks = (control.prompt as { type: string; text?: string }[] | undefined) ?? [];
      const joined = blocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
      sentPrompts.push(joined);
      if (failNextPrompt) {
        failNextPrompt = false;
        control.fail(-32603, 'Simulated prompt failure');
        return;
      }
      session.historyUpdates.push(
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: joined } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
      );
      control.complete('end_turn');
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);

  const sessionId = await server.createThread({
    taskId: 'task-ctx-dedup',
    role: 'coordinator',
    cwd: anchorCwd,
    instructions: 'Coordinator instructions',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });

  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd1',
    input: [{ kind: 'text', text: 'Turn 1' }],
    additionalContext: 'SNAPSHOT_V1',
  });
  assert.match(sentPrompts[0]!, /\[agent-loop-project-records\]\nSNAPSHOT_V1/);

  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd2',
    input: [{ kind: 'text', text: 'Turn 2' }],
    additionalContext: 'SNAPSHOT_V1',
  });
  assert.doesNotMatch(sentPrompts[1]!, /\[agent-loop-project-records\]/);

  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd3',
    input: [{ kind: 'text', text: 'Turn 3' }],
    additionalContext: 'SNAPSHOT_V2',
  });
  assert.match(sentPrompts[2]!, /\[agent-loop-project-records\]\nSNAPSHOT_V2/);

  failNextPrompt = true;
  await assert.rejects(
    server.startTurn({
      threadId: sessionId,
      deliveryId: 'd4',
      input: [{ kind: 'text', text: 'Turn 4' }],
      additionalContext: 'SNAPSHOT_V3',
    }),
    /Simulated prompt failure/,
  );
  assert.match(sentPrompts[3]!, /\[agent-loop-project-records\]\nSNAPSHOT_V3/);

  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd5',
    input: [{ kind: 'text', text: 'Turn 5' }],
    additionalContext: 'SNAPSHOT_V3',
  });
  assert.match(sentPrompts[4]!, /\[agent-loop-project-records\]\nSNAPSHOT_V3/, 'must resend snapshot after failed turn');

  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd6',
    input: [{ kind: 'text', text: 'Turn 6' }],
    additionalContext: 'SNAPSHOT_V3',
  });
  assert.doesNotMatch(sentPrompts[5]!, /\[agent-loop-project-records\]/);

  await server.releaseThread(sessionId);
  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd7',
    input: [{ kind: 'text', text: 'Turn 7' }],
    additionalContext: 'SNAPSHOT_V3',
  });
  assert.match(sentPrompts[6]!, /\[agent-loop-project-records\]\nSNAPSHOT_V3/, 'must resend snapshot after session release/resume');
});

test('streaming agent_message_chunk emits agent_start per segment so LiveExecution never resets', async t => {
  const feed = new LiveExecution();
  const seenKinds: ExecutionEvent['kind'][] = [];
  let resetEvents = 0;
  let releaseTurn!: () => void;
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } });
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } });
      control.sendUpdate({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'read_file', status: 'in_progress' });
      control.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'completed' });
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } });
      releaseTurn = () => control.complete('end_turn');
    },
  });
  const { server, anchorCwd } = await createServer(t, harness);
  server.setEventHandler(ev => {
    seenKinds.push(ev.kind);
    feed.publish('task-agy-stream', ev);
  });
  const before = feed.cursor;
  feed.subscribe(change => {
    if (change.event === null) resetEvents += 1;
  });

  const sessionId = await server.createThread({
    taskId: 'task-agy-stream',
    cwd: anchorCwd,
    instructions: 'Stream cleanly',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd-stream-1',
    input: [{ kind: 'text', text: 'Say hi' }],
  });

  for (let i = 0; i < 40 && !seenKinds.includes('tool_end'); i += 1) {
    await delay(10);
  }
  await delay(20);
  assert.equal(resetEvents, 0, 'streaming chunks from AGY must not trigger a LiveExecution gap reset');
  assert.notEqual(feed.since(before, 'task-agy-stream'), null);
  const current = feed.current('task-agy-stream', sessionId);
  assert.ok(current.some(item => item.kind === 'agent_message' && item.text === 'Hello world'));
  assert.ok(current.some(item => item.kind === 'agent_delta' && item.text === 'Done!'));

  releaseTurn();
  for (let i = 0; i < 40 && !seenKinds.includes('turn_end'); i += 1) {
    await delay(10);
  }
  assert.equal(resetEvents, 0);
  assert.equal(seenKinds.filter(kind => kind === 'agent_start').length, 2);
  assert.notEqual(feed.since(before, 'task-agy-stream'), null);
});

test('bypass without sandbox preserves full host env and auto-approves fallback permission requests for writable sessions', async t => {
  const baseEnv: NodeJS.ProcessEnv = {
    PATH: '/usr/bin',
    GITHUB_TOKEN: 'ghp_test_token_12345678901234567890',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    FEISHU_APP_SECRET: 'secret_value_123',
  };

  const bypassEnv = resolveAgySubprocessEnv({
    transport: { kind: 'local' },
    permissionMode: 'bypass',
    sandbox: false,
    env: baseEnv,
  });
  assert.equal(bypassEnv.GITHUB_TOKEN, baseEnv.GITHUB_TOKEN);
  assert.equal(bypassEnv.SSH_AUTH_SOCK, baseEnv.SSH_AUTH_SOCK);
  assert.equal(bypassEnv.FEISHU_APP_SECRET, baseEnv.FEISHU_APP_SECRET);

  const defaultEnv = resolveAgySubprocessEnv({
    transport: { kind: 'local' },
    permissionMode: 'default',
    sandbox: false,
    env: baseEnv,
  });
  assert.equal(defaultEnv.GITHUB_TOKEN, undefined);
  assert.equal(defaultEnv.SSH_AUTH_SOCK, undefined);
  assert.equal(defaultEnv.FEISHU_APP_SECRET, undefined);

  const sandboxedBypassEnv = resolveAgySubprocessEnv({
    transport: { kind: 'local' },
    permissionMode: 'bypass',
    sandbox: true,
    env: baseEnv,
  });
  assert.equal(sandboxedBypassEnv.GITHUB_TOKEN, undefined);

  let activeControl: ActivePromptControl | null = null;
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      activeControl = control;
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, {
    permissionMode: 'bypass',
    sandbox: false,
  });

  const writableSession = await server.createThread({
    taskId: 'task-bypass-write',
    cwd: anchorCwd,
    instructions: 'Full permission worker',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  await server.startTurn({
    threadId: writableSession,
    deliveryId: 'bypass-1',
    input: [{ kind: 'text', text: 'Run deploy script' }],
  });
  await waitFor(() => activeControl !== null);

  activeControl!.sendServerRequest('perm-bypass-cmd', 'session/request_permission', {
    sessionId: writableSession,
    toolCall: { toolCallId: 'tc-bypass-1', name: 'run_command', kind: 'execute', title: 'ssh test-high' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'allow-always', kind: 'allow_always' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-bypass-cmd'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-bypass-cmd')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-always' } },
  );
  assert.equal((await server.inspect(writableSession)).requests.length, 0);
  activeControl!.complete('end_turn');

  // Read-only side-thread sessions must still reject permission requests even in bypass mode.
  activeControl = null;
  const readOnlySession = await server.createThread({
    taskId: 'task-bypass-ro',
    cwd: anchorCwd,
    instructions: 'Read-only side thread',
    model: 'gemini-4-carbon',
    reasoningEffort: 'medium',
    readOnly: true,
  });
  await server.startTurn({
    threadId: readOnlySession,
    deliveryId: 'bypass-ro-1',
    input: [{ kind: 'text', text: 'Inspect only' }],
  });
  await waitFor(() => activeControl !== null);

  activeControl!.sendServerRequest('perm-ro-cmd', 'session/request_permission', {
    sessionId: readOnlySession,
    toolCall: { toolCallId: 'tc-ro-1', name: 'run_command', kind: 'execute', title: 'rm -rf' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-ro-cmd'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-ro-cmd')?.result,
    { outcome: { outcome: 'selected', optionId: 'reject-once' } },
  );
  activeControl!.complete('end_turn');
});

test('AgyAppServer: workspaceAccess="read-only" keeps project MCP tools while rejecting non-MCP permissions even in bypass mode', async t => {
  let activeControl: ActivePromptControl | null = null;
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      activeControl = control;
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, {
    permissionMode: 'bypass',
    sandbox: false,
  });

  const roWorkerSession = await server.createThread({
    taskId: 'task-ro-worker',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Read-only worker with coordinator reporting',
    model: 'gemini-4-carbon',
    reasoningEffort: 'medium',
    workspaceAccess: 'read-only',
  });

  // Unlike side-thread readOnly, a read-only Worker MUST still receive the project MCP server.
  const createdSession = harness.sessions.get(roWorkerSession);
  assert.ok(createdSession);
  assert.equal(createdSession.mcpServers.length, 1);

  await server.startTurn({
    threadId: roWorkerSession,
    deliveryId: 'ro-worker-1',
    input: [{ kind: 'text', text: 'Inspect repo and report findings' }],
  });
  await waitFor(() => activeControl !== null);

  // 1) Own MCP tool call (reporting to coordinator) MUST be auto-approved.
  activeControl!.sendServerRequest('perm-ro-worker-mcp', 'session/request_permission', {
    sessionId: roWorkerSession,
    toolCall: {
      toolCallId: 'tc-ro-mcp',
      name: `mcp_${createdSession.mcpServers[0]!.name}_send_agent_message`,
      kind: 'other',
      title: 'send_agent_message',
    },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-ro-worker-mcp'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-ro-worker-mcp')?.result,
    { outcome: { outcome: 'selected', optionId: 'allow-once' } },
  );

  // 2) Workspace command / write permission MUST be rejected even in bypass mode.
  activeControl!.sendServerRequest('perm-ro-worker-cmd', 'session/request_permission', {
    sessionId: roWorkerSession,
    toolCall: { toolCallId: 'tc-ro-cmd', name: 'run_command', kind: 'execute', title: 'git commit' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-ro-worker-cmd'));
  assert.deepEqual(
    harness.clientResponses.find(r => r.id === 'perm-ro-worker-cmd')?.result,
    { outcome: { outcome: 'selected', optionId: 'reject-once' } },
  );

  activeControl!.complete('end_turn');
});

test('AGY mid-turn steer injects overlapping session/prompt without premature turn_end on prior prompt handover', async t => {
  const controls: ActivePromptControl[] = [];
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      controls.push(control);
      // Mirror real agy 1.6.1 behavior: when a concurrent prompt arrives while an earlier prompt is running,
      // the server immediately completes the earlier prompt with end_turn and transfers the turn to the new prompt.
      if (controls.length >= 2) {
        const previous = controls[controls.length - 2]!;
        queueMicrotask(() => previous.complete('end_turn'));
      }
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { promptAckDelayMs: 50 });
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));
  assert.equal(server.capabilities.supportsMidTurnSteer, true);

  const sessionId = await server.createThread({
    taskId: 'task-steer-1',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Follow mid-turn directions.',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });

  const turnId = await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd-initial',
    input: [{ kind: 'text', text: 'Start initial investigation' }],
  });
  await waitFor(() => controls.length === 1);
  controls[0]!.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Investigating part 1...' } });
  await waitFor(() => events.some(e => e.kind === 'agent_delta' && e.text.includes('part 1')));

  // First mid-turn steer -> triggers controls[0] early end_turn handover
  await server.steer({
    threadId: sessionId,
    turnId,
    deliveryId: 'd-steer-1',
    input: [{ kind: 'text', text: 'Pivot to sampling bug first' }],
  });
  await waitFor(() => controls.length === 2);

  // Logical turn MUST remain active with ZERO turn_end events emitted so far!
  const midSnap = await server.inspect(sessionId);
  assert.equal(midSnap.status, 'running');
  assert.equal(midSnap.turnId, turnId);
  assert.equal(events.filter(e => e.kind === 'turn_end').length, 0);
  assert.ok(midSnap.seenInputIds.includes('d-initial'));
  assert.ok(
    midSnap.outputs.some(o => o.phase === 'progress' && o.text.includes('part 1')),
    'partial text before handover must flush as progress rather than final',
  );

  // Second consecutive mid-turn steer -> triggers controls[1] early end_turn handover
  controls[1]!.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Pivoting now...' } });
  await server.steer({
    threadId: sessionId,
    turnId,
    deliveryId: 'd-steer-2',
    input: [{ kind: 'text', text: 'Also add regression unit test' }],
  });
  await waitFor(() => controls.length === 3);
  assert.equal(events.filter(e => e.kind === 'turn_end').length, 0);
  assert.equal((await server.inspect(sessionId)).status, 'running');

  // Final prompt completes -> logical turn now concludes with exactly one turn_end and all delivery IDs recorded
  controls[2]!.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'STEER_DONE_WITH_TEST' } });
  controls[2]!.complete('end_turn');
  await waitFor(() => events.filter(e => e.kind === 'turn_end').length === 1);

  const finalSnap = await server.inspect(sessionId);
  assert.equal(finalSnap.status, 'completed');
  assert.equal(finalSnap.turnId, turnId);
  assert.ok(finalSnap.seenInputIds.includes('d-initial'));
  assert.ok(finalSnap.seenInputIds.includes('d-steer-1'));
  assert.ok(finalSnap.seenInputIds.includes('d-steer-2'));
  assert.ok(finalSnap.outputs.some(o => o.phase === 'final' && o.text.includes('STEER_DONE_WITH_TEST')));
  assert.equal(events.filter(e => e.kind === 'turn_end').length, 1);
});

test('AGY steer defers safely during pending native approval (both local pre-check and -32603 race) and auto-injects once resolved', async t => {
  const controls: ActivePromptControl[] = [];
  let rejectNextPromptWithPendingRace = false;
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      if (rejectNextPromptWithPendingRace) {
        rejectNextPromptWithPendingRace = false;
        control.fail(
          -32603,
          `Can't add this prompt to session ${control.sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
        );
        return;
      }
      controls.push(control);
      if (controls.length >= 2) {
        const prev = controls[controls.length - 2]!;
        queueMicrotask(() => prev.complete('end_turn'));
      }
    },
  });
  const { server, anchorCwd } = await createServer(t, harness, { promptAckDelayMs: 40 });
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));
  const sessionId = await server.createThread({
    taskId: 'task-steer-perm',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Respect approvals.',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });

  const turnId = await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd-base',
    input: [{ kind: 'text', text: 'Run verification' }],
  });
  await waitFor(() => controls.length === 1);

  // 1) Microsecond race: server already paused on approval before local client receives request -> returns -32603
  rejectNextPromptWithPendingRace = true;
  await assert.rejects(
    server.steer({
      threadId: sessionId,
      turnId,
      deliveryId: 'd-race-deferred',
      input: [{ kind: 'text', text: 'Steer during microsecond race' }],
    }),
    SteerDeferredError,
  );
  // Active turn MUST remain completely intact (not failed, not unloaded, no turn_end)
  assert.equal(events.filter(e => e.kind === 'turn_end').length, 0);
  assert.equal((await server.inspect(sessionId)).status, 'running');
  assert.equal((await server.inspect(sessionId)).seenInputIds.includes('d-race-deferred'), false);

  // 2) Local client observes blocking native approval -> steer pre-check rejects with SteerDeferredError without hitting RPC
  controls[0]!.sendServerRequest('perm-steer-block', 'session/request_permission', {
    sessionId,
    toolCall: { toolCallId: 'tc-block-1', name: 'run_command', kind: 'execute', title: 'npm test' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  for (let i = 0; i < 40 && (await server.inspect(sessionId)).requests.length === 0; i++) {
    await delay(10);
  }
  assert.equal((await server.inspect(sessionId)).requests.length, 1);
  const promptCallsBeforeBlockedSteer = harness.calls.filter(c => c.method === 'session/prompt').length;

  await assert.rejects(
    server.steer({
      threadId: sessionId,
      turnId,
      deliveryId: 'd-local-deferred',
      input: [{ kind: 'text', text: 'Steer while approval pending' }],
    }),
    SteerDeferredError,
  );
  assert.equal(
    harness.calls.filter(c => c.method === 'session/prompt').length,
    promptCallsBeforeBlockedSteer,
    'local blocking request pre-check must prevent sending concurrent session/prompt',
  );

  // 3) Resolve approval -> server emits update confirming progress -> subsequent steer succeeds immediately!
  const pendingReq = (await server.inspect(sessionId)).requests[0]!;
  const respondPromise = server.respondApproval({ request: pendingReq, decision: 'approve' });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-steer-block'));
  controls[0]!.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-block-1', status: 'completed', title: 'npm test' });
  assert.equal(await respondPromise, 'confirmed');
  assert.equal((await server.inspect(sessionId)).requests.length, 0);

  await server.steer({
    threadId: sessionId,
    turnId,
    deliveryId: 'd-after-approval',
    input: [{ kind: 'text', text: 'Now include latency metrics' }],
  });
  await waitFor(() => controls.length === 2);
  controls[1]!.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done with metrics.' } });
  controls[1]!.complete('end_turn');
  await waitFor(() => events.filter(e => e.kind === 'turn_end').length === 1);
  const doneSnap = await server.inspect(sessionId);
  assert.equal(doneSnap.status, 'completed');
  assert.ok(doneSnap.seenInputIds.includes('d-after-approval'));
});

test('ControlPlaneRuntime queues AGY message during pending native approval and auto-steers once approved', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-agy-steer-e2e-'));
  const controls: ActivePromptControl[] = [];
  const harness = new FakeAcpHarness({
    onPrompt: control => {
      controls.push(control);
      // Auto-complete coordinator bootstrap prompt; keep worker prompts open for manual control
      const promptJson = JSON.stringify(control.prompt);
      if (promptJson.includes('Coordinate project')) {
        control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Ready.' } });
        control.complete('end_turn');
        return;
      }
      const sameSession = controls.filter(c => c.sessionId === control.sessionId);
      if (sameSession.length >= 2) {
        const prev = sameSession[sameSession.length - 2]!;
        queueMicrotask(() => prev.complete('end_turn'));
      }
    },
  });
  const agy = new AgyAppServer({
    anchorCwd: root,
    requestTimeoutMs: 5_000,
    promptAckDelayMs: 30,
    permissionMode: 'default',
  }, { transportFactory: harness.transportFactory });
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const config = configSchema.parse({
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-carbon', reasoningEffort: 'low' },
      worker: [{ backend: 'agy', model: 'gemini-4-carbon', reasoningEffort: 'low' }],
    },
    projects: [{ id: 'steer-e2e', name: 'Steer E2E', directory: root, repositories: [] }],
  });
  const loop = new ControlPlaneRuntime(config, { agy, feishu, github });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const coordId = loop.store.projects.project('steer-e2e')!.coordinatorTaskId;
  const disp = await loop.projectAction(coordId, {
    action: 'dispatch',
    requestId: 'disp-steer-e2e',
    role: 'worker',
    prompt: 'Fix audio stutter.',
    execution: { backend: 'agy', model: 'gemini-4-carbon', reasoningEffort: 'low' },
  }) as { taskId: string };
  await loop.projectAction(coordId, {
    action: 'open_group',
    requestId: 'grp-steer-e2e',
    taskId: disp.taskId,
  });
  await loop.tick();

  const worker = loop.store.actors.task(disp.taskId);
  assert.ok(worker.threadId && worker.chatId);
  await waitFor(() => controls.some(c => c.sessionId === worker.threadId));
  const workerPrompt1 = controls.find(c => c.sessionId === worker.threadId)!;

  // Raise a blocking native permission request on the worker
  workerPrompt1.sendServerRequest('perm-e2e-1', 'session/request_permission', {
    sessionId: worker.threadId,
    toolCall: { toolCallId: 'tc-e2e', name: 'run_command', kind: 'execute', title: 'npm run test' },
    options: [
      { optionId: 'allow-once', kind: 'allow_once' },
      { optionId: 'reject-once', kind: 'reject_once' },
    ],
  });
  for (let i = 0; i < 40 && loop.store.actors.task(worker.id).requests.length === 0; i++) {
    await loop.tick();
    await delay(10);
  }
  assert.equal(loop.store.actors.task(worker.id).requests.length, 1);

  // Coordinator sends a follow-up message while approval is pending -> must queue cleanly as pending (NOT failed/uncertain!)
  const sendReceipt = await loop.projectCall(coordId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'steer-while-perm',
      taskId: worker.id,
      text: 'Also verify 96kHz sample rate switching.',
    },
  }) as { inputId: string; status: string; deliveredNow?: boolean; deliveryNotice?: string };
  await loop.lanes.drain();
  await loop.tick();

  assert.equal(sendReceipt.deliveredNow, false);
  assert.match(sendReceipt.deliveryNotice ?? '', /permission or question/i);
  assert.equal(loop.store.mailbox.input(worker.id, sendReceipt.inputId)?.status, 'pending');
  assert.equal(controls.filter(c => c.sessionId === worker.threadId).length, 1);

  // Approve the native permission -> queued follow-up automatically steers into the active turn!
  const req = loop.store.actors.task(worker.id).requests[0]!;
  await loop.commandPort().resolveNativeApproval({
    taskId: worker.id,
    requestId: req.id,
    epoch: req.connectionEpoch,
    threadId: req.threadId,
    turnId: req.turnId,
    decision: 'approve',
    channel: 'local_web',
    actorIdentity: 'operator',
  });
  await waitFor(() => harness.clientResponses.some(r => r.id === 'perm-e2e-1'));
  workerPrompt1.sendUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'tc-e2e', status: 'completed', title: 'npm run test' });
  for (let i = 0; i < 40 && loop.store.mailbox.input(worker.id, sendReceipt.inputId)?.status !== 'delivered'; i++) {
    await loop.tick();
    await delay(15);
  }
  assert.equal(loop.store.mailbox.input(worker.id, sendReceipt.inputId)?.status, 'delivered');

  assert.equal(controls.filter(c => c.sessionId === worker.threadId).length, 2);
  const workerPrompt2 = controls.filter(c => c.sessionId === worker.threadId)[1]!;
  workerPrompt2.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Verified 96kHz.' } });
  workerPrompt2.complete('end_turn');
  for (let i = 0; i < 40 && loop.store.actors.task(worker.id).executionStatus !== 'completed'; i++) {
    await loop.tick();
    await delay(15);
  }
  assert.equal(loop.store.actors.task(worker.id).executionStatus, 'completed');
});

test('AGY legacy server version (< 1.5.0) auto-downgrades supportsMidTurnSteer to false and defers steer safely', async t => {
  assert.equal(supportsConcurrentPromptVersion('1.4.9'), false);
  assert.equal(supportsConcurrentPromptVersion('1.5.0'), true);
  assert.equal(supportsConcurrentPromptVersion('1.6.1'), true);
  assert.equal(supportsConcurrentPromptVersion('2.0.0'), true);
  assert.equal(supportsConcurrentPromptVersion(undefined), true);

  const controls: ActivePromptControl[] = [];
  const harness = new FakeAcpHarness({
    agentVersion: '1.4.2',
    onPrompt: control => { controls.push(control); },
  });
  const { server, anchorCwd } = await createServer(t, harness, { promptAckDelayMs: 25 });
  const sessionId = await server.createThread({
    taskId: 'task-legacy-ver',
    role: 'worker',
    cwd: anchorCwd,
    instructions: 'Legacy server.',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  assert.equal(server.capabilities.supportsMidTurnSteer, false);

  const turnId = await server.startTurn({
    threadId: sessionId,
    deliveryId: 'd-legacy-1',
    input: [{ kind: 'text', text: 'Initial prompt' }],
  });
  await waitFor(() => controls.length === 1);

  await assert.rejects(
    server.steer({
      threadId: sessionId,
      turnId,
      deliveryId: 'd-legacy-2',
      input: [{ kind: 'text', text: 'Should defer on legacy agy' }],
    }),
    SteerDeferredError,
  );
  assert.equal(controls.length, 1);
  controls[0]!.complete('end_turn');
});
