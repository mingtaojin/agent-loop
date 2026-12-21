import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AgyAppServer,
  isTransientAgyError,
  type AgyOptions,
  type AgyTransport,
  type AgyTransportFactory,
  type AgyTransportHandlers,
} from '../src/adapters/agy.js';
import type { AgyMcpServerConfig } from '../src/adapters/agy-mcp.js';
import { configSchema } from '../src/config.js';
import { DEFAULT_MAX_RECOVERY_RETRY_DELAY_MS, recoveryBackoffDelayMs } from '../src/control/reconciler.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  CleanCreationError,
  isCleanCreationError,
  isRetryableCreationError,
  RejectedInputError,
  RetryableCreationError,
  UncertainOperationError,
} from '../src/domain.js';
import { InvalidExecutionProfileError } from '../src/execution.js';
import type { ExecutionEvent } from '../src/execution-events.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';

interface RecordedRpc {
  connection: number;
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

interface FakeConfigOption {
  id: string;
  currentValue?: string;
  options?: { value: string; name?: string }[];
}

interface FakeSession {
  sessionId: string;
  cwd: string;
  mcpServers: AgyMcpServerConfig[];
  currentModel: string;
  currentThoughtLevel: string | null;
  currentMode: string;
  historyUpdates: Record<string, unknown>[];
  closed: boolean;
}

interface ActivePromptControl {
  sessionId: string;
  sendUpdate(update: Record<string, unknown>): void;
  complete(stopReason?: string): void;
  fail(code: number, message: string): void;
}

type RpcReplyControl = {
  reply: (result: unknown) => void;
  fail: (code: number, message: string) => void;
  hang: () => void;
};

interface ResilienceHooks {
  availableModels?: Record<string, string[] | null>;
  onInitialize?: (
    connection: number,
    controls: RpcReplyControl,
  ) => void | Promise<void>;
  onNewSession?: (
    attempt: number,
    session: FakeSession,
    controls: RpcReplyControl,
    defaultConfigOptions: () => FakeConfigOption[],
  ) => void | Promise<void>;
  onAttach?: (
    attempt: number,
    method: 'session/load' | 'session/resume',
    session: FakeSession,
    controls: RpcReplyControl & { replayHistory: () => void },
    defaultConfigOptions: () => FakeConfigOption[],
  ) => void | Promise<void>;
  onSetConfigOption?: (
    params: { sessionId: string; configId: string; value: string },
    session: FakeSession | undefined,
    controls: RpcReplyControl,
  ) => void | Promise<void>;
  onClose?: (
    sessionId: string,
    session: FakeSession | undefined,
    controls: RpcReplyControl,
  ) => void | Promise<void>;
  onPrompt?: (control: ActivePromptControl, session: FakeSession) => void | Promise<void>;
}

const defaultModels: Record<string, string[] | null> = {
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
};

class ResilienceAcpHarness {
  readonly calls: RecordedRpc[] = [];
  readonly sessions = new Map<string, FakeSession>();
  readonly createdSessionOrder: string[] = [];
  connections = 0;
  newSessionAttempts = 0;
  attachAttempts = 0;

  private nextSessionSeq = 0;
  private currentConnection = 0;
  private currentHandlers: AgyTransportHandlers | null = null;
  private hooks: ResilienceHooks;

  constructor(hooks: ResilienceHooks = {}) {
    this.hooks = hooks;
  }

  updateHooks(patch: Partial<ResilienceHooks>): void {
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
        };
        this.calls.push({
          connection,
          ...(message.id !== undefined ? { id: message.id } : {}),
          ...(message.method !== undefined ? { method: message.method } : {}),
          ...(message.params !== undefined ? { params: message.params } : {}),
        });
        if (message.method === undefined) return;
        queueMicrotask(() => {
          if (closed || this.currentConnection !== connection) return;
          void this.handle(connection, handlers, message.id, message.method!, message.params ?? {});
        });
      },
      close: async () => {
        closed = true;
        if (this.currentConnection === connection) this.currentHandlers = null;
      },
    };
  };

  disconnect(reason = 'simulated ACP disconnect'): void {
    const handlers = this.currentHandlers;
    this.currentHandlers = null;
    handlers?.error(new Error(reason));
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

  private async handle(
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

    const createControl = () => {
      let handled = false;
      const controls: RpcReplyControl = {
        reply: result => {
          handled = true;
          reply(result);
        },
        fail: (code, message) => {
          handled = true;
          fail(code, message);
        },
        hang: () => {
          handled = true;
        },
      };
      return { controls, isHandled: () => handled };
    };

    switch (method) {
      case 'initialize': {
        if (this.hooks.onInitialize) {
          const { controls, isHandled } = createControl();
          await this.hooks.onInitialize(connection, controls);
          if (isHandled()) return;
        }
        reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        return;
      }
      case 'session/new': {
        const attempt = ++this.newSessionAttempts;
        const sessionId = `res-session-${++this.nextSessionSeq}`;
        const session: FakeSession = {
          sessionId,
          cwd: String(params.cwd ?? ''),
          mcpServers: (params.mcpServers as AgyMcpServerConfig[] | undefined) ?? [],
          currentModel: 'gemini-4-carbon',
          currentThoughtLevel: 'low',
          currentMode: 'default',
          historyUpdates: [],
          closed: false,
        };
        if (this.hooks.onNewSession) {
          const { controls, isHandled } = createControl();
          await this.hooks.onNewSession(
            attempt,
            session,
            controls,
            () => this.buildConfigOptions(session),
          );
          if (isHandled()) return;
        }
        this.sessions.set(sessionId, session);
        this.createdSessionOrder.push(sessionId);
        reply({ sessionId, configOptions: this.buildConfigOptions(session) });
        return;
      }
      case 'session/load':
      case 'session/resume': {
        const attempt = ++this.attachAttempts;
        const sessionId = String(params.sessionId ?? '');
        let session = this.sessions.get(sessionId);
        if (!session) {
          session = {
            sessionId,
            cwd: String(params.cwd ?? ''),
            mcpServers: [],
            currentModel: 'gemini-4-carbon',
            currentThoughtLevel: 'low',
            currentMode: 'default',
            historyUpdates: [],
            closed: false,
          };
          this.sessions.set(sessionId, session);
        }
        session.cwd = String(params.cwd ?? session.cwd);
        session.mcpServers = (params.mcpServers as AgyMcpServerConfig[] | undefined) ?? [];
        session.closed = false;
        session.currentModel = 'gemini-4-carbon';
        session.currentThoughtLevel = 'low';

        const replayHistory = () => {
          if (method !== 'session/load') return;
          for (const update of session!.historyUpdates) {
            if (this.currentConnection !== connection) return;
            handlers.message(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update },
            }));
          }
        };

        if (this.hooks.onAttach) {
          const { controls, isHandled } = createControl();
          await this.hooks.onAttach(
            attempt,
            method,
            session,
            { ...controls, replayHistory },
            () => this.buildConfigOptions(session!),
          );
          if (isHandled()) return;
        }

        replayHistory();
        reply({ configOptions: this.buildConfigOptions(session) });
        return;
      }
      case 'session/set_config_option': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        const configId = String(params.configId ?? '');
        const value = String(params.value ?? '');
        if (this.hooks.onSetConfigOption) {
          const { controls, isHandled } = createControl();
          await this.hooks.onSetConfigOption(
            { sessionId, configId, value },
            session,
            controls,
          );
          if (isHandled()) return;
        }
        if (!session || session.closed) {
          fail(-32002, 'Session not found');
          return;
        }
        if (configId === 'model') {
          session.currentModel = value;
          const catalog = this.hooks.availableModels ?? defaultModels;
          const efforts = catalog[value];
          session.currentThoughtLevel = efforts && efforts.length > 0 ? efforts[0]! : null;
        } else if (configId === 'thought_level') {
          session.currentThoughtLevel = value;
        }
        reply({ configOptions: this.buildConfigOptions(session) });
        return;
      }
      case 'session/set_mode': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session || session.closed) {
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
          const { controls, isHandled } = createControl();
          await this.hooks.onClose(sessionId, session, controls);
          if (isHandled()) return;
        }
        if (session) session.closed = true;
        reply({});
        return;
      }
      case 'session/prompt': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session || session.closed) {
          fail(-32002, 'Session not found');
          return;
        }
        const control: ActivePromptControl = {
          sessionId,
          sendUpdate: update => {
            if (this.currentConnection !== connection) return;
            handlers.message(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update },
            }));
          },
          complete: (stopReason = 'end_turn') => reply({ stopReason }),
          fail: (code, message) => fail(code, message),
        };
        if (this.hooks.onPrompt) {
          await this.hooks.onPrompt(control, session);
        } else {
          control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } });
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

async function createAgyServer(
  t: TestContext,
  harness: ResilienceAcpHarness,
  overrides: Partial<AgyOptions> = {},
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
) {
  const anchorCwd = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-agy-resilience-')));
  const server = new AgyAppServer(
    {
      anchorCwd,
      requestTimeoutMs: 120,
      promptAckDelayMs: 5,
      permissionMode: 'default',
      ...overrides,
    },
    {
      transportFactory: harness.transportFactory,
      titleRunner: async ({ text }) => text.slice(0, 24) || 'Task',
      ...(sleep ? { sleep } : {}),
    },
  );
  t.after(async () => {
    await server.close();
    await rm(anchorCwd, { recursive: true, force: true });
  });
  return { server, anchorCwd };
}

async function createRuntimeWithAgy(
  t: TestContext,
  harness: ResilienceAcpHarness,
  options: {
    agyOverrides?: Partial<AgyOptions>;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    recovery?: { maxAttempts?: number; retryDelayMs?: number; maxRetryDelayMs?: number };
    coordinatorModel?: string;
    coordinatorEffort?: 'low' | 'medium' | 'high' | 'xhigh';
  } = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-agy-runtime-res-')));
  const agy = new AgyAppServer(
    {
      anchorCwd: root,
      requestTimeoutMs: 80,
      promptAckDelayMs: 5,
      permissionMode: 'default',
      transientRetryDelaysMs: [1, 1],
      ...options.agyOverrides,
    },
    {
      transportFactory: harness.transportFactory,
      titleRunner: async ({ text }) => text.slice(0, 24) || 'Task',
      sleep: options.sleep ?? (async () => {}),
    },
  );
  const feishu = new FeishuFake();
  const config = configSchema.parse({
    dataDir: root,
    recovery: options.recovery ?? { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 60_000 },
    execution: {
      coordinator: {
        backend: 'agy',
        model: options.coordinatorModel ?? 'gemini-4-neon',
        reasoningEffort: options.coordinatorEffort ?? 'high',
      },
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
  await loop.projects.ensure();
  const coordinatorId = loop.store.projects.project('app')!.coordinatorTaskId;
  return { root, agy, feishu, config, loop, coordinatorId };
}

async function waitFor(check: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(5);
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

test('domain creation error classification and isTransientAgyError boundaries', () => {
  const uncertain = new UncertainOperationError('loadCodeAssist: Post failed: EOF');
  const invalidDefault = new InvalidExecutionProfileError('model unsupported');
  const invalidClean = new InvalidExecutionProfileError('model unsupported', { cleanCreation: true });
  const cleanNonRetry = new CleanCreationError('rejected before creation');
  const retryable = new RetryableCreationError('cold start exhausted');

  assert.equal(isCleanCreationError(uncertain), false);
  assert.equal(isRetryableCreationError(uncertain), false);
  assert.equal(isCleanCreationError(invalidDefault), false);
  assert.equal(isCleanCreationError(invalidClean), true);
  assert.equal(isRetryableCreationError(invalidClean), false);
  assert.equal(isCleanCreationError(cleanNonRetry), true);
  assert.equal(isRetryableCreationError(cleanNonRetry), false);
  assert.equal(isCleanCreationError(retryable), true);
  assert.equal(isRetryableCreationError(retryable), true);

  for (const sample of [
    'loadCodeAssist: Post "https://cloudcode-pa.googleapis.com": EOF',
    'fetchAvailableModels returned empty',
    'read tcp: unexpected EOF',
    'connect ECONNRESET',
    'request failed with ETIMEDOUT',
    'socket hang up',
    'fetch failed',
    'connection reset by peer',
    'network error while loading catalog',
    'service unavailable',
    '502 Bad Gateway',
    'HTTP/1.1 503',
    'status code: 429',
    'status: 504',
    'code: 503',
    'Error 429',
    'rate limit exceeded',
    'RATE_LIMIT_EXCEEDED: try again later',
    'resource exhausted',
    'RESOURCE_EXHAUSTED: quota',
    'rpc error: code = ResourceExhausted desc = quota exceeded',
    '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}',
    '{"error":{"code": 503,"message":"The model is overloaded. Please try again later.","status":"UNAVAILABLE"}}',
    'dial tcp 127.0.0.1:443: connect: connection refused',
  ]) {
    assert.equal(isTransientAgyError(new Error(sample)), true, `expected transient: ${sample}`);
  }

  for (const nonTransient of [
    uncertain,
    new InvalidExecutionProfileError('service unavailable'),
    new RejectedInputError('rate limit'),
    new Error('Invalid params'),
    new Error('session-502 failed validation'),
    new Error('RPC error -32500'),
    new Error('error code -500'),
    new Error('error in line 500'),
    new Error('response has 500 bytes'),
    new Error('child process failed with exit code: 500'),
    new Error('invalid opcode: 502 in binary'),
    new Error('loadCodeAssist: HTTP 401 Unauthorized: invalid credentials'),
    new Error('fetchAvailableModels: HTTP 403 Forbidden: permission denied'),
    new Error('feature is unavailable in this tier'),
  ]) {
    assert.equal(isTransientAgyError(nonTransient), false, `expected non-transient: ${String(nonTransient)}`);
  }
});

test('createThread retries cold-start missing/empty model catalog and loadCodeAssist EOF with default backoff, closing half-built sessions and revoking temp MCP tokens', async t => {
  const recordedDelays: number[] = [];
  const tempMcps: AgyMcpServerConfig[] = [];

  const harness = new ResilienceAcpHarness({
    onNewSession: (attempt, session, controls, defaultConfigOptions) => {
      tempMcps.push(session.mcpServers[0]!);
      if (attempt === 1) {
        harness.sessions.set(session.sessionId, session);
        controls.reply({ sessionId: session.sessionId, configOptions: [] });
        return;
      }
      if (attempt === 2) {
        harness.sessions.set(session.sessionId, session);
        controls.reply({
          sessionId: session.sessionId,
          configOptions: [{ id: 'model', currentValue: '', options: [] }],
        });
        return;
      }
      if (attempt === 3) {
        controls.fail(-32000, 'loadCodeAssist: Post "https://cloudcode-pa.googleapis.com": EOF');
        return;
      }
      harness.sessions.set(session.sessionId, session);
      controls.reply({ sessionId: session.sessionId, configOptions: defaultConfigOptions() });
    },
  });

  const { server, anchorCwd } = await createAgyServer(
    t,
    harness,
    {},
    async ms => { recordedDelays.push(ms); },
  );

  const sessionId = await server.createThread({
    taskId: 'task-cold-start',
    cwd: anchorCwd,
    instructions: 'Cold start test',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
  });

  assert.equal(sessionId, 'res-session-4');
  assert.deepEqual(recordedDelays, [2_000, 5_000, 10_000]);
  assert.equal(harness.sessions.get('res-session-1')?.closed, true, 'attempt 1 half-built session must be closed');
  assert.equal(harness.sessions.get('res-session-2')?.closed, true, 'attempt 2 half-built session must be closed');
  assert.equal(harness.sessions.has('res-session-3'), false, 'attempt 3 failed before session creation');
  assert.equal(harness.sessions.get(sessionId)?.currentModel, 'gemini-4-neon');
  assert.equal(harness.sessions.get(sessionId)?.currentThoughtLevel, 'xhigh');

  for (const staleMcp of tempMcps.slice(0, 3)) {
    const res = await postMcp(
      staleMcp.url,
      { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { Authorization: staleMcp.headers[0]!.value },
    );
    assert.equal(res.status, 403, 'failed attempt temp MCP token must be revoked');
  }
  const activeMcp = tempMcps[3]!;
  const activeRes = await postMcp(
    activeMcp.url,
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { Authorization: activeMcp.headers[0]!.value },
  );
  assert.equal(activeRes.status, 200);
});

test('attachSession retries transient errors on session/load and session/resume, closes broken workers, preserves previousToken until success, and deduplicates replay', async t => {
  const recordedDelays: number[] = [];
  const attemptMcps: AgyMcpServerConfig[] = [];
  let failPromptOnce = true;

  const harness = new ResilienceAcpHarness({
    onPrompt: control => {
      if (failPromptOnce) {
        failPromptOnce = false;
        control.fail(-32000, 'transient prompt interruption');
        return;
      }
      control.sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed ok' } });
      control.complete('end_turn');
    },
  });
  const { server, anchorCwd } = await createAgyServer(
    t,
    harness,
    { transientRetryDelaysMs: [10, 20] },
    async ms => { recordedDelays.push(ms); },
  );
  const events: ExecutionEvent[] = [];
  server.setEventHandler(event => events.push(event));

  const sessionId = await server.createThread({
    taskId: 'task-attach-retry',
    cwd: anchorCwd,
    instructions: 'Attach retry test',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  const previousMcp = harness.sessions.get(sessionId)!.mcpServers[0]!;

  await assert.rejects(
    server.startTurn({ threadId: sessionId, deliveryId: 'fail-turn-1', input: [{ kind: 'text', text: 'trigger unload' }] }),
    /transient prompt interruption/,
  );

  const session = harness.sessions.get(sessionId)!;
  session.historyUpdates = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:hist-1]\nHello' } },
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Single persisted answer' } },
  ];

  let previousTokenAliveDuringAttempt2 = false;
  harness.updateHooks({
    onAttach: async (attempt, _method, target, controls, defaultConfigOptions) => {
      attemptMcps.push(target.mcpServers[0]!);
      if (attempt === 1) {
        controls.replayHistory();
        controls.reply({ configOptions: [] });
        return;
      }
      if (attempt === 2) {
        const prevRes = await postMcp(
          previousMcp.url,
          { jsonrpc: '2.0', id: 99, method: 'tools/list' },
          { Authorization: previousMcp.headers[0]!.value },
        );
        previousTokenAliveDuringAttempt2 = prevRes.status === 200;
        controls.fail(-32000, 'fetchAvailableModels: EOF');
        return;
      }
      controls.replayHistory();
      controls.reply({ configOptions: defaultConfigOptions() });
    },
  });

  const callsBeforeLoad = harness.calls.length;
  const snapshot = await server.inspect(sessionId, 'Attach retry test', 'gemini-4-neon', 'high', 'task-attach-retry');

  assert.equal(previousTokenAliveDuringAttempt2, true, 'previousToken must stay alive across failed attach attempts');
  assert.deepEqual(recordedDelays, [10, 20]);
  assert.equal(snapshot.status, 'completed');
  assert.deepEqual(snapshot.seenInputIds, ['hist-1']);
  assert.equal(snapshot.outputs.length, 1, 'replay collector must reset per attempt without duplicating outputs');
  assert.equal(snapshot.outputs[0]?.text, 'Single persisted answer');

  const closeCalls = harness.calls.slice(callsBeforeLoad).filter(call => call.method === 'session/close');
  assert.equal(closeCalls.length, 1, 'only the attached broken worker (attempt 1) should be closed before retry');

  assert.equal(
    (await postMcp(previousMcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: previousMcp.headers[0]!.value })).status,
    403,
    'previousToken must be revoked after attachSession succeeds',
  );
  for (const failedMcp of attemptMcps.slice(0, 2)) {
    assert.equal(
      (await postMcp(failedMcp.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: failedMcp.headers[0]!.value })).status,
      403,
    );
  }
  const loadedMcp = attemptMcps[2]!;
  assert.equal(
    (await postMcp(loadedMcp.url, { jsonrpc: '2.0', id: 3, method: 'tools/list' }, { Authorization: loadedMcp.headers[0]!.value })).status,
    200,
  );

  harness.disconnect('connection dropped before resume retry');
  await server.recover();
  recordedDelays.length = 0;
  harness.attachAttempts = 0;
  let resumeCloses = 0;
  harness.updateHooks({
    onAttach: (attempt, method, _target, controls, defaultConfigOptions) => {
      assert.equal(method, 'session/resume');
      if (attempt === 1) {
        controls.reply({ configOptions: [] });
        return;
      }
      controls.reply({ configOptions: defaultConfigOptions() });
    },
    onClose: (_id, target, controls) => {
      resumeCloses += 1;
      if (target) target.closed = true;
      controls.reply({});
    },
  });

  const turnId = await server.startTurn({
    threadId: sessionId,
    deliveryId: 'after-resume-retry',
    input: [{ kind: 'text', text: 'Run after resume retry' }],
  });
  await waitFor(() => events.some(event => event.threadId === sessionId && event.turnId === turnId && event.kind === 'turn_end'));
  assert.equal(resumeCloses, 1);
  assert.deepEqual(recordedDelays, [10]);
  assert.equal(harness.sessions.get(sessionId)?.currentModel, 'gemini-4-neon');
  assert.equal(harness.sessions.get(sessionId)?.currentThoughtLevel, 'high');

  const closeAbortHarness = new ResilienceAcpHarness({
    onAttach: (_attempt, _method, _target, controls) => {
      controls.reply({ configOptions: [] });
    },
  });
  const closeAbort = await createAgyServer(t, closeAbortHarness, { transientRetryDelaysMs: [10_000] });
  const abortSid = await closeAbort.server.createThread({
    taskId: 'task-close-abort',
    cwd: closeAbort.anchorCwd,
    instructions: 'Abort attach backoff on close',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  closeAbortHarness.disconnect('unload before attach backoff');
  await closeAbort.server.recover();
  const closeStart = Date.now();
  const pendingAttach = closeAbort.server.inspect(abortSid, 'Abort attach backoff on close', 'gemini-4-neon', 'high');
  await waitFor(() => closeAbortHarness.calls.some(call => call.method === 'session/close' && call.params?.sessionId === abortSid));
  await delay(15);
  await closeAbort.server.close();
  await assert.rejects(pendingAttach, UncertainOperationError);
  assert.ok(Date.now() - closeStart < 2_000, 'close() must abort attachSession backoff sleep immediately without waiting 10s');
});

test('ControlPlaneRuntime retries RetryableCreationError up to recovery.maxAttempts without uncertain deadlock, and manual resume recovers cleanly after exhaustion', async t => {
  let alwaysEmptyCatalog = true;
  const harness = new ResilienceAcpHarness({
    onNewSession: (_attempt, session, controls, defaultConfigOptions) => {
      harness.sessions.set(session.sessionId, session);
      if (alwaysEmptyCatalog) {
        controls.reply({ sessionId: session.sessionId, configOptions: [] });
        return;
      }
      controls.reply({ sessionId: session.sessionId, configOptions: defaultConfigOptions() });
    },
  });

  const { loop, coordinatorId } = await createRuntimeWithAgy(t, harness, {
    agyOverrides: { transientRetryDelaysMs: [1] },
    recovery: { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  await loop.tick();
  let task = loop.store.actors.task(coordinatorId);
  assert.equal(task.threadId, null);
  assert.equal(task.status, 'pending', 'retryable creation failure must not immediately fail the task');
  assert.ok(task.recovery.nextAttemptAt !== null);
  assert.equal(loop.store.actors.operation(`${coordinatorId}:thread`), null, 'clean retryable failure must clear attempting durable_operation');

  alwaysEmptyCatalog = false;
  await delay(10);
  await loop.tick();
  task = loop.store.actors.task(coordinatorId);
  assert.ok(task.threadId, 'auto-recovery must create thread once transient fault clears');
  assert.equal(loop.store.actors.operation(`${coordinatorId}:thread`)?.status, 'confirmed');

  const harness2 = new ResilienceAcpHarness({
    onNewSession: (_attempt, session, controls, defaultConfigOptions) => {
      harness2.sessions.set(session.sessionId, session);
      if (alwaysEmptyCatalog) {
        controls.reply({ sessionId: session.sessionId, configOptions: [] });
        return;
      }
      controls.reply({ sessionId: session.sessionId, configOptions: defaultConfigOptions() });
    },
  });
  alwaysEmptyCatalog = true;
  const rt2 = await createRuntimeWithAgy(t, harness2, {
    agyOverrides: { transientRetryDelaysMs: [1] },
    recovery: { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  for (let i = 0; i < 3; i++) {
    await rt2.loop.tick();
    await delay(10);
  }
  const exhausted = rt2.loop.store.actors.task(rt2.coordinatorId);
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.recovery.attempts, 2);
  assert.equal(exhausted.recovery.nextAttemptAt, null);
  assert.equal(rt2.loop.store.actors.operation(`${rt2.coordinatorId}:thread`), null);

  alwaysEmptyCatalog = false;
  await rt2.loop.control(rt2.coordinatorId, 'resume');
  const resumed = rt2.loop.store.actors.task(rt2.coordinatorId);
  assert.ok(resumed.threadId, 'manual resume after clean exhaustion must create thread without uncertain deadlock');
  assert.equal(rt2.loop.store.actors.operation(`${rt2.coordinatorId}:thread`)?.status, 'confirmed');
});

test('createThread preserves strict uncertain anti-duplication barrier on session/new timeout, unconfirmed session/close, and disconnect during backoff', async t => {
  const timeoutHarness = new ResilienceAcpHarness({
    onNewSession: (_attempt, _session, controls) => {
      controls.hang();
    },
  });
  const rtTimeout = await createRuntimeWithAgy(t, timeoutHarness, {
    agyOverrides: { requestTimeoutMs: 40, transientRetryDelaysMs: [1, 1] },
    recovery: { maxAttempts: 3, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  await rtTimeout.loop.tick();
  assert.equal(timeoutHarness.newSessionAttempts, 1, 'session/new timeout must not retry');
  const timedOutTask = rtTimeout.loop.store.actors.task(rtTimeout.coordinatorId);
  assert.equal(timedOutTask.status, 'failed');
  assert.equal(timedOutTask.recovery.attempts, 0);
  assert.equal(rtTimeout.loop.store.actors.operation(`${rtTimeout.coordinatorId}:thread`)?.status, 'uncertain');

  await rtTimeout.loop.control(rtTimeout.coordinatorId, 'resume');
  const afterResumeTimeout = rtTimeout.loop.store.actors.task(rtTimeout.coordinatorId);
  assert.equal(afterResumeTimeout.status, 'failed');
  assert.match(afterResumeTimeout.reason ?? '', /thread 操作结果不确定，需核对原资源后恢复，未重复创建/);
  assert.equal(timeoutHarness.newSessionAttempts, 1, 'manual resume must not duplicate thread creation after uncertain timeout');

  const unclosedHarness = new ResilienceAcpHarness({
    onNewSession: (_attempt, session, controls) => {
      unclosedHarness.sessions.set(session.sessionId, session);
      controls.reply({ sessionId: session.sessionId, configOptions: [] });
    },
    onClose: (_id, _session, controls) => {
      controls.fail(-32000, 'close failed due to worker hang');
    },
  });
  const rtUnclosed = await createRuntimeWithAgy(t, unclosedHarness, {
    agyOverrides: { transientRetryDelaysMs: [1, 1] },
    recovery: { maxAttempts: 3, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  await rtUnclosed.loop.tick();
  assert.equal(unclosedHarness.newSessionAttempts, 1, 'unconfirmed session/close must stop retries immediately');
  const unclosedTask = rtUnclosed.loop.store.actors.task(rtUnclosed.coordinatorId);
  assert.equal(unclosedTask.status, 'failed');
  assert.equal(unclosedTask.recovery.attempts, 0);
  assert.equal(rtUnclosed.loop.store.actors.operation(`${rtUnclosed.coordinatorId}:thread`)?.status, 'uncertain');

  await rtUnclosed.loop.control(rtUnclosed.coordinatorId, 'resume');
  const afterResumeUnclosed = rtUnclosed.loop.store.actors.task(rtUnclosed.coordinatorId);
  assert.equal(afterResumeUnclosed.status, 'failed');
  assert.match(afterResumeUnclosed.reason ?? '', /thread 操作结果不确定，需核对原资源后恢复，未重复创建/);
  assert.equal(unclosedHarness.newSessionAttempts, 1);

  const disconnectHarness = new ResilienceAcpHarness({
    onNewSession: (_attempt, session, controls) => {
      disconnectHarness.sessions.set(session.sessionId, session);
      controls.reply({ sessionId: session.sessionId, configOptions: [] });
    },
  });
  const { server, anchorCwd } = await createAgyServer(t, disconnectHarness, {
    transientRetryDelaysMs: [10_000],
  });
  const startedAt = Date.now();
  const createPromise = server.createThread({
    taskId: 'task-disconnect-backoff',
    cwd: anchorCwd,
    instructions: 'Disconnect during backoff',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  await waitFor(() => disconnectHarness.calls.some(call => call.method === 'session/close'));
  await delay(15);
  disconnectHarness.disconnect('router crashed during backoff');
  await assert.rejects(createPromise, UncertainOperationError);
  assert.ok(Date.now() - startedAt < 2_000, 'epochAbort must wake backoff sleep immediately without waiting 10s');
});

test('genuine InvalidExecutionProfileError stops immediately with zero retries, confirms cleanup, and recovers on resume after fix', async t => {
  const harness = new ResilienceAcpHarness({
    availableModels: {
      'gemini-4-carbon': ['low', 'medium'],
    },
  });
  const { loop, coordinatorId } = await createRuntimeWithAgy(t, harness, {
    agyOverrides: { transientRetryDelaysMs: [1, 1] },
    recovery: { maxAttempts: 3, retryDelayMs: 1, maxRetryDelayMs: 10 },
    coordinatorModel: 'gemini-4-neon',
    coordinatorEffort: 'high',
  });

  await loop.tick();
  assert.equal(harness.newSessionAttempts, 1, 'genuine invalid profile must not trigger adapter retries');
  assert.equal(harness.sessions.get('res-session-1')?.closed, true, 'rejected session must be closed cleanly');
  const failed = loop.store.actors.task(coordinatorId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.recovery.attempts, 0, 'reconciler must not waste recovery attempts on InvalidExecutionProfileError');
  assert.equal(loop.store.actors.operation(`${coordinatorId}:thread`), null, 'clean invalid profile rejection must not leave uncertain lock');

  harness.updateHooks({
    availableModels: {
      'gemini-4-carbon': ['low', 'medium'],
      'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
    },
  });
  await loop.control(coordinatorId, 'resume');
  const recovered = loop.store.actors.task(coordinatorId);
  assert.ok(recovered.threadId, 'manual resume after fixing model availability must succeed');
  assert.equal(loop.store.actors.operation(`${coordinatorId}:thread`)?.status, 'confirmed');
});

test('delayed MCP revocation after single-turn failure fences tools/call and leaks zero tokens across attachSession, releaseThread, close, and disconnect fail', async t => {
  const makeServerWithFailedTurn = async () => {
    const harness = new ResilienceAcpHarness({
      onPrompt: control => {
        control.fail(-32000, 'single-turn transient prompt error');
      },
    });
    const { server, anchorCwd } = await createAgyServer(t, harness);
    const sessionId = await server.createThread({
      taskId: 'task-mcp-delay',
      cwd: anchorCwd,
      instructions: 'Delayed revocation check',
      model: 'gemini-4-carbon',
      reasoningEffort: 'low',
    });
    const mcp = harness.sessions.get(sessionId)!.mcpServers[0]!;
    await assert.rejects(
      server.startTurn({ threadId: sessionId, deliveryId: 'd1', input: [{ kind: 'text', text: 'fail once' }] }),
      /single-turn transient prompt error/,
    );
    return { harness, server, sessionId, mcp };
  };

  {
    const { harness, server, sessionId, mcp } = await makeServerWithFailedTurn();
    const pingRes = await postMcp(mcp.url, { jsonrpc: '2.0', id: 1, method: 'ping' }, { Authorization: mcp.headers[0]!.value });
    assert.equal(pingRes.status, 200);
    const listRes = await postMcp(mcp.url, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, { Authorization: mcp.headers[0]!.value });
    assert.equal(listRes.status, 200);
    const callRes = await postMcp(
      mcp.url,
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_agent_message', arguments: { requestId: 'r1', taskId: 'coord-1', text: 'hi' } } },
      { Authorization: mcp.headers[0]!.value },
    );
    assert.equal(callRes.status, 200);
    const callResult = callRes.json.result as { isError: boolean; content: { text: string }[] };
    assert.equal(callResult.isError, true);
    assert.match(callResult.content[0]?.text ?? '', /inactive turn/i);

    await server.inspect(sessionId);
    const oldAfterAttach = await postMcp(mcp.url, { jsonrpc: '2.0', id: 4, method: 'tools/list' }, { Authorization: mcp.headers[0]!.value });
    assert.equal(oldAfterAttach.status, 403);
    const newMcp = harness.sessions.get(sessionId)!.mcpServers[0]!;
    const newAfterAttach = await postMcp(newMcp.url, { jsonrpc: '2.0', id: 5, method: 'tools/list' }, { Authorization: newMcp.headers[0]!.value });
    assert.equal(newAfterAttach.status, 200);
  }

  {
    const { server, sessionId, mcp } = await makeServerWithFailedTurn();
    await server.releaseThread(sessionId);
    const res = await postMcp(mcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: mcp.headers[0]!.value });
    assert.equal(res.status, 403);
  }

  {
    const { harness, mcp } = await makeServerWithFailedTurn();
    harness.disconnect('connection dropped after single-turn failure');
    const res = await postMcp(mcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: mcp.headers[0]!.value });
    assert.equal(res.status, 403);
  }

  {
    const { server, mcp } = await makeServerWithFailedTurn();
    await server.close();
    await assert.rejects(
      postMcp(mcp.url, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, { Authorization: mcp.headers[0]!.value }),
    );
  }
});

test('recoveryBackoffDelayMs computes bounded exponential backoff safely and ActorReconciler schedules exponentially growing delays', async t => {
  assert.equal(recoveryBackoffDelayMs(1000, 0), 1000);
  assert.equal(recoveryBackoffDelayMs(1000, 1), 2000);
  assert.equal(recoveryBackoffDelayMs(1000, 2), 4000);
  assert.equal(recoveryBackoffDelayMs(1000, 3), 8000);
  assert.equal(recoveryBackoffDelayMs(1000, 6), DEFAULT_MAX_RECOVERY_RETRY_DELAY_MS);
  assert.equal(recoveryBackoffDelayMs(1000, 3, 5000), 5000);
  assert.equal(recoveryBackoffDelayMs(1000, 1_000_000, 60_000), 60_000);
  assert.equal(recoveryBackoffDelayMs(5000, 0, 1000), 5000);
  assert.equal(recoveryBackoffDelayMs(-50, -3, 1000), 1);
  assert.equal(recoveryBackoffDelayMs(Number.NaN, Number.POSITIVE_INFINITY, Number.NaN), 1);

  const parsedDefault = configSchema.parse({
    execution: {
      coordinator: { backend: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
      worker: { backend: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
    },
    feishu: { userOpenId: 'owner' },
  });
  assert.equal(parsedDefault.recovery.maxRetryDelayMs, 60_000);

  const parsedCustom = configSchema.parse({
    execution: {
      coordinator: { backend: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
      worker: { backend: 'codex', model: 'gpt-5', reasoningEffort: 'high' },
    },
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 4, retryDelayMs: 500, maxRetryDelayMs: 3000 },
  });
  assert.equal(parsedCustom.recovery.maxRetryDelayMs, 3000);

  const harness = new ResilienceAcpHarness({
    onNewSession: (_attempt, session, controls) => {
      harness.sessions.set(session.sessionId, session);
      controls.reply({ sessionId: session.sessionId, configOptions: [] });
    },
  });
  const { loop, coordinatorId } = await createRuntimeWithAgy(t, harness, {
    agyOverrides: { transientRetryDelaysMs: [] },
    recovery: { maxAttempts: 4, retryDelayMs: 100, maxRetryDelayMs: 350 },
  });

  const realNow = Date.now;
  let virtualNow = 1_700_000_000_000;
  Date.now = () => virtualNow;
  t.after(() => { Date.now = realNow; });

  const scheduledDelays: number[] = [];
  for (let i = 0; i < 4; i++) {
    await loop.tick();
    const task = loop.store.actors.task(coordinatorId);
    assert.equal(task.status, 'pending');
    assert.ok(task.recovery.nextAttemptAt !== null);
    scheduledDelays.push(task.recovery.nextAttemptAt - virtualNow);
    virtualNow = task.recovery.nextAttemptAt;
  }
  assert.deepEqual(scheduledDelays, [100, 200, 350, 350]);

  await loop.tick();
  const exhausted = loop.store.actors.task(coordinatorId);
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.recovery.attempts, 4);
  assert.equal(exhausted.recovery.nextAttemptAt, null);
});

test('attachSession closes attached workers on final/invalid failures, aborts retry on close error, and serializes concurrent waiters without revoking active MCP tokens', async t => {
  let openWorkers = 0;
  let attachMode: 'exhaust' | 'invalid-profile' | 'close-fails' = 'exhaust';
  const harness = new ResilienceAcpHarness({
    onAttach: (_attempt, _method, _session, controls) => {
      openWorkers += 1;
      if (attachMode === 'invalid-profile') {
        controls.reply({
          configOptions: [{ id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] }],
        });
        return;
      }
      controls.reply({ configOptions: [] });
    },
    onClose: (_id, target, controls) => {
      if (attachMode === 'close-fails') {
        controls.fail(-32000, 'close failed: worker hung');
        return;
      }
      openWorkers -= 1;
      if (target) target.closed = true;
      controls.reply({});
    },
  });
  const { server } = await createAgyServer(
    t,
    harness,
    { transientRetryDelaysMs: [1] },
    async () => {},
  );

  attachMode = 'exhaust';
  await assert.rejects(server.inspect('s-exhaust', 'inst', 'gemini-4-neon', 'high'), /model config option/);
  assert.equal(openWorkers, 0, 'exhausted attachSession must close the final attached worker');
  assert.equal(
    harness.calls.filter(call => call.method === 'session/close' && call.params?.sessionId === 's-exhaust').length,
    2,
  );

  attachMode = 'invalid-profile';
  await assert.rejects(server.inspect('s-invalid', 'inst', 'gemini-4-neon', 'high'), InvalidExecutionProfileError);
  assert.equal(openWorkers, 0, 'invalid-profile attachSession must close the attached worker');

  attachMode = 'close-fails';
  await assert.rejects(server.inspect('s-close-fail', 'inst', 'gemini-4-neon', 'high'), UncertainOperationError);
  assert.equal(
    harness.calls.filter(call => call.method === 'session/load' && call.params?.sessionId === 's-close-fail').length,
    1,
    'unconfirmed session/close must abort attachSession retry immediately',
  );

  let loadCount = 0;
  let releaseResume: (() => void) | undefined;
  const pendingLoads: Array<{ mcp: AgyMcpServerConfig; finish: () => void }> = [];
  const stampedeHarness = new ResilienceAcpHarness({
    onAttach: (_attempt, method, target, controls) => {
      if (method === 'session/resume') {
        controls.hang();
        releaseResume = () => controls.reply({ configOptions: [] });
        return;
      }
      loadCount += 1;
      controls.hang();
      pendingLoads.push({
        mcp: target.mcpServers[0]!,
        finish: () => {
          controls.replayHistory();
          controls.reply({ configOptions: [] });
        },
      });
    },
  });
  const stampede = await createAgyServer(t, stampedeHarness, { transientRetryDelaysMs: [1] }, async () => {});
  stampedeHarness.sessions.set('s-stampede', {
    sessionId: 's-stampede',
    cwd: stampede.anchorCwd,
    mcpServers: [],
    currentModel: 'gemini-4-carbon',
    currentThoughtLevel: 'low',
    currentMode: 'default',
    historyUpdates: [
      { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '[agent-loop-delivery:d-important]\nhello' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Answer-1' } },
    ],
    closed: false,
  });

  const resumeTurn = stampede.server.startTurn({
    threadId: 's-stampede',
    deliveryId: 'd0',
    input: [{ kind: 'text', text: 'hi' }],
  }).catch(() => undefined);
  await waitFor(() => releaseResume !== undefined);

  const callerB = stampede.server.inspect('s-stampede');
  const callerC = stampede.server.inspect('s-stampede');
  releaseResume!();
  await waitFor(() => pendingLoads.length >= 1);
  await delay(15);
  assert.equal(loadCount, 1, 'concurrent inspect waiters must not stampede into duplicate session/load RPCs');
  pendingLoads[0]!.finish();
  const [snapB, snapC] = await Promise.all([callerB, callerC]);
  await resumeTurn;
  assert.equal(snapB.status, 'completed');
  assert.equal(snapC.status, 'completed');
  assert.deepEqual(snapB.seenInputIds, ['d-important']);
  assert.deepEqual(snapC.seenInputIds, ['d-important']);
  const mcpRes = await postMcp(
    pendingLoads[0]!.mcp.url,
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { Authorization: pendingLoads[0]!.mcp.headers[0]!.value },
  );
  assert.equal(mcpRes.status, 200, 'active session MCP token must stay valid for serialized concurrent waiters');
});

test('ControlPlaneRuntime recovers pre-session/new failures, transport drops during thread-creation backoff, and Google JSON 429/503 config errors', async t => {
  let emptyCatalog = true;
  const dropHarness = new ResilienceAcpHarness({
    onNewSession: (_attempt, session, controls, defaultConfigOptions) => {
      dropHarness.sessions.set(session.sessionId, session);
      controls.reply({
        sessionId: session.sessionId,
        configOptions: emptyCatalog ? [] : defaultConfigOptions(),
      });
    },
  });
  const rtDrop = await createRuntimeWithAgy(t, dropHarness, {
    agyOverrides: { transientRetryDelaysMs: [] },
    recovery: { maxAttempts: 3, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  await rtDrop.loop.tick();
  assert.equal(rtDrop.loop.store.actors.task(rtDrop.coordinatorId).status, 'pending');
  assert.equal(rtDrop.loop.store.actors.operation(`${rtDrop.coordinatorId}:thread`), null);

  emptyCatalog = false;
  dropHarness.disconnect('agy acp process exited unexpectedly (exit code 1)');
  await delay(10);
  await rtDrop.loop.tick();
  const recoveredDrop = rtDrop.loop.store.actors.task(rtDrop.coordinatorId);
  assert.ok(recoveredDrop.threadId, 'scheduled retry without threadId must recover dropped transport before setup');
  assert.equal(rtDrop.loop.store.actors.operation(`${rtDrop.coordinatorId}:thread`)?.status, 'confirmed');

  let failInit = true;
  const initHarness = new ResilienceAcpHarness({
    onInitialize: (_connection, controls) => {
      if (failInit) {
        controls.fail(-32000, 'loadCodeAssist: Post "https://cloudcode-pa.googleapis.com": EOF');
      }
    },
  });
  const rtInit = await createRuntimeWithAgy(t, initHarness, {
    agyOverrides: { transientRetryDelaysMs: [] },
    recovery: { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  await rtInit.loop.tick();
  assert.equal(initHarness.newSessionAttempts, 0);
  assert.equal(rtInit.loop.store.actors.task(rtInit.coordinatorId).status, 'pending');
  assert.equal(rtInit.loop.store.actors.operation(`${rtInit.coordinatorId}:thread`), null, 'pre-session/new ready() failure must not deadlock durable_operations');

  failInit = false;
  await delay(10);
  await rtInit.loop.tick();
  assert.ok(rtInit.loop.store.actors.task(rtInit.coordinatorId).threadId, 'auto-recovery after pre-session/new init EOF must succeed');
  assert.equal(rtInit.loop.store.actors.operation(`${rtInit.coordinatorId}:thread`)?.status, 'confirmed');

  let rateLimitSetModel = true;
  const quotaHarness = new ResilienceAcpHarness({
    onSetConfigOption: ({ configId }, _session, controls) => {
      if (configId === 'model' && rateLimitSetModel) {
        rateLimitSetModel = false;
        controls.fail(
          -32000,
          '{"error":{"code":429,"message":"Resource has been exhausted (e.g. check quota).","status":"RESOURCE_EXHAUSTED"}}',
        );
      }
    },
  });
  const rtQuota = await createRuntimeWithAgy(t, quotaHarness, {
    agyOverrides: { transientRetryDelaysMs: [1] },
    recovery: { maxAttempts: 2, retryDelayMs: 1, maxRetryDelayMs: 10 },
  });

  await rtQuota.loop.tick();
  assert.ok(rtQuota.loop.store.actors.task(rtQuota.coordinatorId).threadId, 'Google JSON 429 on set_config_option must be treated as transient and retried');
  assert.equal(quotaHarness.newSessionAttempts, 2);
});
