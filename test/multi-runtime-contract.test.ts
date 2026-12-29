import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  AgyAppServer,
  type AgyTransport,
  type AgyTransportFactory,
  type AgyTransportHandlers,
} from '../src/adapters/agy.js';
import type { AgyMcpServerConfig } from '../src/adapters/agy-mcp.js';
import { CodexAppServer } from '../src/adapters/codex.js';
import { configSchema } from '../src/config.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import {
  ExecutionBackendMismatchError,
  UncertainOperationError,
  type ExecutionSnapshot,
  type PendingRequest,
  type Task,
} from '../src/domain.js';
import {
  boundWorkerProfile,
  InvalidExecutionProfileError,
  validateExecutionProfileForBackend,
  workerCapabilityFromProfile,
  type ExecutionBackend,
  type ExecutionCapabilities,
  type ExecutionProfile,
} from '../src/execution.js';
import type { ExecutionEvent, ExecutionHistory } from '../src/execution-events.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type {
  ExecutionHistoryPort,
  ExecutionPort,
  FeishuCardDelivery,
  FeishuPort,
  ProjectRequest,
} from '../src/ports.js';
import {
  coordinatorHostToolNames,
  coordinatorToolCallSchema,
  workerHostToolNames,
  workerToolCallSchema,
} from '../src/tools.js';
import { coordinatorProjectTools, workerProjectTools } from '../src/adapters/codex.js';
import { agyCoordinatorHostTools, agyWorkerHostTools } from '../src/adapters/agy-mcp.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';

const agyCoordinatorProfile: ExecutionProfile = {
  backend: 'agy',
  model: 'gemini-4-neon',
  reasoningEffort: 'xhigh',
};
const agyWorkerProfile: ExecutionProfile = {
  backend: 'agy',
  model: 'claude-opus-5-5',
  reasoningEffort: 'high',
};
const codexCoordinatorProfile: ExecutionProfile = {
  backend: 'codex',
  model: 'gpt-6.1-sol',
  reasoningEffort: 'high',
};
const codexWorkerProfile: ExecutionProfile = {
  backend: 'codex',
  model: 'gpt-6.1-sol',
  reasoningEffort: 'xhigh',
};

const modelCatalog: Record<string, string[] | null> = {
  'gemini-4-carbon': ['low', 'medium', 'high'],
  'gemini-4-neon': ['low', 'medium', 'high', 'xhigh'],
  'claude-opus-5-5': ['low', 'medium', 'high'],
  'gemini-pro-orchestrator': null,
};

interface ContractAcpSession {
  sessionId: string;
  cwd: string;
  mcpServers: AgyMcpServerConfig[];
  currentModel: string;
  currentThoughtLevel: string | null;
  currentMode: string;
  historyUpdates: Record<string, unknown>[];
  closed: boolean;
}

interface ContractPromptControl {
  rpcId: string | number;
  sessionId: string;
  prompt: unknown;
  sendUpdate(update: Record<string, unknown>): void;
  sendServerRequest(id: string | number, method: string, params: Record<string, unknown>): void;
  complete(stopReason?: string): void;
}

class ContractAcpHarness {
  readonly sessions = new Map<string, ContractAcpSession>();
  readonly activePrompts = new Map<string, ContractPromptControl>();
  readonly promptHistory: { sessionId: string; prompt: unknown }[] = [];
  readonly approvalResponses: { id: string | number; result: unknown }[] = [];
  readonly observedCreates: { sessionId: string; model: string; effort: string | null }[] = [];
  connections = 0;
  dropOnNextPrompt = false;
  recordDroppedPromptToHistory = false;
  approvalMode: 'confirm' | 'uncertain-disconnect' = 'confirm';
  autoComplete = true;
  private nextSession = 0;
  private currentConnection = 0;
  private currentHandlers: AgyTransportHandlers | null = null;

  readonly transportFactory: AgyTransportFactory = async (handlers: AgyTransportHandlers): Promise<AgyTransport> => {
    const connection = ++this.connections;
    this.currentConnection = connection;
    this.currentHandlers = handlers;
    let closed = false;
    return {
      send: async line => {
        if (closed) throw new Error('transport closed');
        const msg = JSON.parse(line) as {
          id?: string | number;
          method?: string;
          params?: Record<string, unknown>;
          result?: unknown;
        };
        if (msg.method === undefined && msg.id !== undefined) {
          this.approvalResponses.push({ id: msg.id, result: msg.result });
          if (this.approvalMode === 'uncertain-disconnect') {
            this.disconnect('lost approval confirmation');
          } else {
            const active = [...this.activePrompts.values()][0];
            active?.sendUpdate({
              sessionUpdate: 'tool_call_update',
              toolCallId: `tool-${String(msg.id)}`,
              status: 'completed',
              title: 'approved',
            });
          }
          return;
        }
        if (msg.method === undefined) return;
        queueMicrotask(() => {
          if (closed || this.currentConnection !== connection) return;
          this.handleRpc(connection, handlers, msg.id, msg.method!, msg.params ?? {});
        });
      },
      close: async () => {
        closed = true;
        if (this.currentConnection === connection) this.currentHandlers = null;
      },
    };
  };

  disconnect(reason = 'simulated disconnect'): void {
    const handlers = this.currentHandlers;
    this.currentHandlers = null;
    handlers?.error(new Error(reason));
  }

  private configOptions(session: ContractAcpSession) {
    const list: { id: string; currentValue: string; options: { value: string }[] }[] = [
      {
        id: 'model',
        currentValue: session.currentModel,
        options: Object.keys(modelCatalog).map(value => ({ value })),
      },
    ];
    const efforts = modelCatalog[session.currentModel];
    if (efforts) {
      list.push({
        id: 'thought_level',
        currentValue: session.currentThoughtLevel ?? efforts[0]!,
        options: efforts.map(value => ({ value })),
      });
    }
    return list;
  }

  private handleRpc(
    connection: number,
    handlers: AgyTransportHandlers,
    id: string | number | undefined,
    method: string,
    params: Record<string, unknown>,
  ): void {
    const reply = (result: unknown) => {
      if (this.currentConnection !== connection || id === undefined) return;
      handlers.message(JSON.stringify({ jsonrpc: '2.0', id, result }));
    };
    const fail = (code: number, message: string) => {
      if (this.currentConnection !== connection || id === undefined) return;
      handlers.message(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
    };

    switch (method) {
      case 'initialize':
        reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
        return;
      case 'session/new': {
        const sessionId = `agy-thread-${++this.nextSession}`;
        const session: ContractAcpSession = {
          sessionId,
          cwd: String(params.cwd ?? ''),
          mcpServers: (params.mcpServers as AgyMcpServerConfig[] | undefined) ?? [],
          currentModel: 'gemini-4-carbon',
          currentThoughtLevel: 'low',
          currentMode: 'default',
          historyUpdates: [],
          closed: false,
        };
        this.sessions.set(sessionId, session);
        reply({ sessionId, configOptions: this.configOptions(session) });
        return;
      }
      case 'session/load':
      case 'session/resume': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session) {
          fail(-32002, 'Session not found');
          return;
        }
        if (typeof params.cwd === 'string' && params.cwd) session.cwd = params.cwd;
        session.mcpServers = (params.mcpServers as AgyMcpServerConfig[] | undefined) ?? [];
        session.closed = false;
        session.currentModel = 'gemini-4-carbon';
        session.currentThoughtLevel = 'low';
        if (method === 'session/load') {
          for (const update of session.historyUpdates) {
            handlers.message(JSON.stringify({
              jsonrpc: '2.0',
              method: 'session/update',
              params: { sessionId, update },
            }));
          }
        }
        reply({ configOptions: this.configOptions(session) });
        return;
      }
      case 'session/set_config_option': {
        const session = this.sessions.get(String(params.sessionId ?? ''));
        if (!session) { fail(-32002, 'Session not found'); return; }
        if (params.configId === 'model') {
          session.currentModel = String(params.value ?? '');
          const efforts = modelCatalog[session.currentModel];
          session.currentThoughtLevel = efforts ? efforts[0]! : null;
        } else if (params.configId === 'thought_level') {
          session.currentThoughtLevel = String(params.value ?? '');
        }
        const existing = this.observedCreates.find(entry => entry.sessionId === session.sessionId);
        if (existing) {
          existing.model = session.currentModel;
          existing.effort = session.currentThoughtLevel;
        } else {
          this.observedCreates.push({ sessionId: session.sessionId, model: session.currentModel, effort: session.currentThoughtLevel });
        }
        reply({ configOptions: this.configOptions(session) });
        return;
      }
      case 'session/set_mode': {
        const session = this.sessions.get(String(params.sessionId ?? ''));
        if (session) session.currentMode = String(params.modeId ?? '');
        reply({});
        return;
      }
      case 'session/close': {
        const session = this.sessions.get(String(params.sessionId ?? ''));
        if (session) session.closed = true;
        reply({});
        return;
      }
      case 'session/cancel': {
        const active = this.activePrompts.get(String(params.sessionId ?? ''));
        active?.complete('cancelled');
        return;
      }
      case 'session/prompt': {
        const sessionId = String(params.sessionId ?? '');
        const session = this.sessions.get(sessionId);
        if (!session || id === undefined) { fail(-32002, 'Session not found'); return; }
        const promptBlocks = (params.prompt as { type: string; text?: string }[] | undefined) ?? [];
        const promptText = promptBlocks.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n');
        this.promptHistory.push({ sessionId, prompt: params.prompt });

        if (this.dropOnNextPrompt) {
          this.dropOnNextPrompt = false;
          if (this.recordDroppedPromptToHistory) {
            session.historyUpdates.push(
              { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: promptText } },
              { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Persisted after ack drop.' } },
            );
          }
          this.disconnect('prompt ack lost');
          return;
        }

        const control: ContractPromptControl = {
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
            if (this.activePrompts.get(sessionId) === control) this.activePrompts.delete(sessionId);
            session.historyUpdates.push(
              { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: promptText } },
              { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } },
            );
            reply({ stopReason });
          },
        };
        this.activePrompts.set(sessionId, control);
        if (this.autoComplete) {
          control.sendUpdate({
            sessionUpdate: 'tool_call',
            toolCallId: `tc-${sessionId}-${this.promptHistory.length}`,
            kind: 'execute',
            name: 'run_command',
            status: 'completed',
            title: 'echo agy',
          });
          control.sendUpdate({
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `agy-response-${this.promptHistory.length}` },
          });
          control.complete('end_turn');
        }
        return;
      }
      default:
        fail(-32601, `Method not found: ${method}`);
    }
  }
}

class ContractCodexBackend extends CodexFake {
  readonly backend = 'codex' as const;
  readonly capabilities: ExecutionCapabilities = {
    backend: 'codex',
    supportsMidTurnSteer: true,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: true,
  };
  epoch = 'codex-epoch-1';
  projectHandler: ((request: ProjectRequest) => Promise<unknown>) | null = null;
  respondApprovalOutcome: 'confirmed' | 'uncertain' = 'confirmed';
  hideSeenInputIds = new Set<string>();
  readonly observedProfiles: { threadId: string; model?: string; reasoningEffort?: string }[] = [];

  setProjectHandler(handler: (request: ProjectRequest) => Promise<unknown>): void {
    this.projectHandler = handler;
  }

  override async inspect(...args: Parameters<ExecutionPort['inspect']>): Promise<ExecutionSnapshot> {
    const [threadId, _instructions, model, reasoningEffort] = args;
    this.observedProfiles.push({ threadId, model, reasoningEffort });
    const snap = await super.inspect(...args);
    snap.seenInputIds = snap.seenInputIds.filter(id => !this.hideSeenInputIds.has(id));
    return snap;
  }

  override async activity(...args: Parameters<ExecutionPort['activity']>) {
    const [threadId, _instructions, model, reasoningEffort] = args;
    this.observedProfiles.push({ threadId, model, reasoningEffort });
    const act = await super.activity(...args);
    if (act.kind === 'running') {
      return { ...act, connectionEpoch: this.epoch };
    }
    return act;
  }

  override isActiveTurn(identity: { threadId: string; turnId: string; connectionEpoch: string }): boolean {
    const snap = this.threads.get(identity.threadId);
    if (!snap) return false;
    return identity.connectionEpoch === this.epoch && snap.status === 'running' && snap.turnId === identity.turnId;
  }

  override async respondApproval(input: Parameters<ExecutionPort['respondApproval']>[0]): Promise<'confirmed' | 'uncertain'> {
    this.approvals.push(structuredClone(input));
    if (this.respondApprovalOutcome === 'uncertain') {
      return 'uncertain';
    }
    const snap = this.snapshot(input.request.threadId);
    snap.requests = snap.requests.filter(req => req.id !== input.request.id);
    return 'confirmed';
  }

  emitEvent(event: ExecutionEvent): void {
    this.onEvent?.(event);
  }
}

class CardFeishuFake implements FeishuPort {
  private readonly base = new FeishuFake();
  cardCounter = 0;

  get approvals() { return this.base.approvals; }
  get sent() { return this.base.sent; }
  get groups() { return this.base.groups; }

  ensureGroup(input: Parameters<FeishuPort['ensureGroup']>[0]) { return this.base.ensureGroup(input); }
  verifyGroup(chatId: string) { return this.base.verifyGroup(chatId); }
  dissolveGroup(chatId: string) { return this.base.dissolveGroup(chatId); }
  send(input: Parameters<FeishuPort['send']>[0]) { return this.base.send(input); }
  download(input: Parameters<FeishuPort['download']>[0]) { return this.base.download(input); }
  history(input: Parameters<FeishuPort['history']>[0]) { return this.base.history(input); }
  start(...args: Parameters<FeishuPort['start']>) { return this.base.start(...args); }
  close() { return this.base.close(); }

  async sendApproval(input: Parameters<FeishuPort['sendApproval']>[0]): Promise<FeishuCardDelivery> {
    await this.base.sendApproval(input);
    const seq = ++this.cardCounter;
    return {
      kind: 'native_approval',
      requestId: input.request.id,
      cardId: `card-${seq}`,
      messageId: `msg-card-${seq}`,
      sequence: 1,
      uuid: `uuid-card-${seq}`,
    };
  }
}

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Condition not satisfied within ${timeoutMs}ms`);
}

async function tickUntil(loop: ControlPlaneRuntime, check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await loop.tick();
    if (check()) return;
    await delay(10);
  }
  assert.fail(`Tick condition not satisfied within ${timeoutMs}ms`);
}

const stubTitleRunner = async (input: { text: string }) => input.text.trim().slice(0, 24) || 'Task';

async function setupSingleBackendFixture(t: TestContext, backend: ExecutionBackend) {
  const root = await realpath(await mkdtemp(join(tmpdir(), `agent-contract-${backend}-`)));
  const coordinator = backend === 'codex' ? codexCoordinatorProfile : agyCoordinatorProfile;
  const worker = backend === 'codex' ? codexWorkerProfile : agyWorkerProfile;
  const config = configSchema.parse({
    dataDir: root,
    execution: { coordinator, worker: [worker] },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });

  const codex = new ContractCodexBackend();
  const agyHarness = new ContractAcpHarness();
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 400, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  const feishu = new CardFeishuFake();
  const ports = {
    github: new GitHubFake(),
    feishu,
    codex,
    agy,
  };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  await loop.tick();
  const project = loop.store.projects.project('app');
  assert.ok(project);
  const coordinatorTaskId = project.coordinatorTaskId;

  const dispatchResult = await loop.projectCall(
    coordinatorTaskId,
    coordinatorToolCallSchema.parse({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: `dispatch-${backend}`,
        title: `Execute contract task (${backend})`,
        prompt: 'Execute contract task.',
        execution: worker,
        newTask: { title: `Execute contract task (${backend})` },
      },
    }),
  );
  const workerTaskId = z.object({ taskId: z.string() }).parse(dispatchResult).taskId;
  await loop.lanes.drain();
  await loop.tick();

  if (backend === 'codex') {
    const task = loop.store.actors.task(workerTaskId);
    assert.ok(task.threadId);
    codex.complete(task.threadId, 'Initial done');
  }
  await tickUntil(loop, () => loop.store.actors.task(workerTaskId).status === 'idle');
  assert.equal(loop.store.actors.task(workerTaskId).chatId, null, 'Worker must never create an independent Feishu group');

  return {
    root,
    config,
    get loop() { return loop; },
    codex,
    agy,
    agyHarness,
    feishu,
    coordinatorTaskId,
    workerTaskId,
    async restart() {
      await loop.close();
      loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
      await loop.recover();
    },
  };
}

for (const backend of ['codex', 'agy'] as const) {
  test(`[${backend}] contract: delivery idempotency & unknown-outcome barrier blocks queued input until inspect reconciles seenInputIds`, async t => {
    const f = await setupSingleBackendFixture(t, backend);
    const worker = f.loop.store.actors.task(f.workerTaskId);
    assert.ok(worker.threadId);
    assert.equal(worker.chatId, null);

    const m1Key = `msg-lost-${backend}`;
    const m2Key = `msg-queued-${backend}`;
    const m1Id = `dashboard:${m1Key}`;
    const m2Id = `dashboard:${m2Key}`;
    const m1Text = 'First follow-up whose ack gets lost';
    const m2Text = 'Second follow-up queued behind unknown barrier';

    if (backend === 'codex') {
      f.codex.loseInputAck = true;
      f.codex.hideSeenInputIds.add(m1Id);
    } else {
      f.agyHarness.dropOnNextPrompt = true;
      f.agyHarness.recordDroppedPromptToHistory = false;
    }

    const attemptsBefore = backend === 'codex'
      ? f.codex.starts.filter(s => s.threadId === worker.threadId).length
      : f.agyHarness.promptHistory.filter(p => p.sessionId === worker.threadId).length;

    await f.loop.workbench.sendWorkerMessage({
      taskId: f.workerTaskId,
      text: m1Text,
      idempotencyKey: m1Key,
      mirrorToFeishu: false,
      interruptCurrentTurn: false,
    });
    await f.loop.lanes.drain();
    assert.equal(f.loop.store.mailbox.input(f.workerTaskId, m1Id)?.status, 'uncertain');

    if (backend === 'agy') {
      await f.agy.recover();
    }

    await f.loop.workbench.sendWorkerMessage({
      taskId: f.workerTaskId,
      text: m2Text,
      idempotencyKey: m2Key,
      mirrorToFeishu: false,
      interruptCurrentTurn: false,
    });
    await f.loop.lanes.drain();
    await f.loop.tick();
    assert.equal(f.loop.store.mailbox.input(f.workerTaskId, m1Id)?.status, 'uncertain');
    assert.equal(f.loop.store.mailbox.input(f.workerTaskId, m2Id)?.status, 'pending');
    const attemptsWhileBlocked = backend === 'codex'
      ? f.codex.starts.filter(s => s.threadId === worker.threadId).length
      : f.agyHarness.promptHistory.filter(p => p.sessionId === worker.threadId).length;
    assert.equal(attemptsWhileBlocked, attemptsBefore + 1, 'must not replay m1 or skip ahead to m2 while uncertain');

    if (backend === 'codex') {
      f.codex.hideSeenInputIds.delete(m1Id);
      f.codex.complete(worker.threadId, 'm1 completed on server');
    } else {
      const session = f.agyHarness.sessions.get(worker.threadId)!;
      session.historyUpdates.push(
        { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: `[agent-loop-delivery:${m1Id}]\n${m1Text}` } },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'm1 reconciled' } },
      );
      f.agyHarness.disconnect('force fresh session/load');
      await f.agy.recover();
    }

    await f.loop.tick();
    await f.loop.lanes.drain();
    assert.equal(f.loop.store.mailbox.input(f.workerTaskId, m1Id)?.status, 'delivered');
    assert.equal(f.loop.store.mailbox.input(f.workerTaskId, m2Id)?.status, 'delivered');
    const attemptsAfterReconcile = backend === 'codex'
      ? f.codex.starts.filter(s => s.threadId === worker.threadId).length
      : f.agyHarness.promptHistory.filter(p => p.sessionId === worker.threadId).length;
    assert.equal(attemptsAfterReconcile, attemptsBefore + 2, 'exactly one attempt for m1 and one for m2');
  });

  test(`[${backend}] contract: Worker native approval suspends to workbench card without creating a Worker group, and lost confirmation transitions to terminal uncertain without replay`, async t => {
    const f = await setupSingleBackendFixture(t, backend);
    const worker = f.loop.store.actors.task(f.workerTaskId);
    const coordinator = f.loop.store.actors.task(f.coordinatorTaskId);
    assert.ok(worker.threadId && coordinator.chatId);
    assert.equal(worker.chatId, null);

    if (backend === 'agy') {
      f.agyHarness.autoComplete = false;
      f.agyHarness.approvalMode = 'uncertain-disconnect';
    } else {
      f.codex.respondApprovalOutcome = 'uncertain';
    }

    await f.loop.workbench.sendWorkerMessage({
      taskId: f.workerTaskId,
      text: 'Run command requiring approval',
      idempotencyKey: `trigger-approval-${backend}`,
      mirrorToFeishu: false,
      interruptCurrentTurn: false,
    });
    await waitFor(() => {
      const current = f.loop.store.actors.task(f.workerTaskId);
      return current.status === 'running' && current.turnId !== null;
    });

    const running = f.loop.store.actors.task(f.workerTaskId);
    assert.ok(running.threadId && running.turnId);

    if (backend === 'codex') {
      const snap = f.codex.snapshot(running.threadId);
      snap.requests = [{
        id: 'codex-appr-1',
        threadId: running.threadId,
        turnId: running.turnId,
        kind: 'approval',
        method: 'item/commandExecution/requestApproval',
        payload: { command: 'rm -rf ./tmp' },
        prompt: 'Approve command: rm -rf ./tmp',
        isBlocking: true,
        connectionEpoch: f.codex.epoch,
      }];
    } else {
      await waitFor(() => f.agyHarness.activePrompts.has(running.threadId!));
      f.agyHarness.activePrompts.get(running.threadId!)!.sendServerRequest('agy-appr-1', 'session/request_permission', {
        sessionId: running.threadId,
        toolCall: { toolCallId: 'tc-appr-1', name: 'run_command', kind: 'execute', title: 'echo gated' },
        options: [
          { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
          { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
        ],
      });
    }

    await f.loop.tick();
    assert.equal(f.feishu.approvals.length, 0, 'Worker native approvals must not send Feishu approval cards');
    assert.equal(f.loop.store.actors.task(f.workerTaskId).chatId, null, 'Worker native approvals must not create a Worker group');
    assert.equal(f.feishu.groups.size, 1, 'Only the coordinator project group may exist');
    assert.ok(
      f.feishu.sent.some(msg => msg.chatId === coordinator.chatId && msg.text.includes(f.workerTaskId) && !msg.text.includes('applink.feishu.cn')),
      'Coordinator group must receive a concise workbench approval reminder without applink',
    );
    const pendingReq = f.loop.store.actors.task(f.workerTaskId).requests[0];
    assert.ok(pendingReq);
    const cardBefore = f.loop.store.outbox.interruptCardForRequest(pendingReq.id);
    assert.equal(cardBefore?.chatId, 'dashboard');
    assert.equal(cardBefore?.cardId, null);
    assert.equal(cardBefore?.status, 'pending');

    await f.loop.workbench.respondApproval({
      taskId: f.workerTaskId,
      requestId: pendingReq.id,
      threadId: running.threadId,
      turnId: pendingReq.turnId,
      epoch: pendingReq.connectionEpoch,
      decision: 'approve',
      idempotencyKey: `act-${backend}`,
    });

    await waitFor(() => f.loop.store.outbox.approvals(f.workerTaskId).some(item => item.status === 'uncertain'));
    const approvalRecord = f.loop.store.outbox.approvals(f.workerTaskId)[0];
    assert.equal(approvalRecord?.status, 'uncertain');
    assert.equal(f.loop.store.outbox.interruptCardForRequest(pendingReq.id)?.status, 'uncertain');

    if (backend === 'agy') {
      await f.agy.recover();
    }
    await f.loop.tick();
    await f.loop.tick();

    const replayCount = backend === 'codex'
      ? f.codex.approvals.length
      : f.agyHarness.approvalResponses.length;
    assert.equal(replayCount, 1, 'unconfirmed approval must never be replayed');
  });

  test(`[${backend}] contract: turn-end vs new-message race obeys backend steer capability`, async t => {
    const f = await setupSingleBackendFixture(t, backend);
    const worker = f.loop.store.actors.task(f.workerTaskId);
    assert.ok(worker.threadId);
    assert.equal(worker.chatId, null);

    if (backend === 'codex') {
      await f.loop.workbench.sendWorkerMessage({
        taskId: f.workerTaskId,
        text: 'Start active work',
        idempotencyKey: 'codex-race-turn-1',
        mirrorToFeishu: false,
      interruptCurrentTurn: false,
      });
      await waitFor(() => f.loop.store.mailbox.input(f.workerTaskId, 'dashboard:codex-race-turn-1')?.status === 'delivered');
      const startsBefore = f.codex.starts.filter(s => s.threadId === worker.threadId).length;
      f.codex.raceOnSteer = true;

      await f.loop.workbench.sendWorkerMessage({
        taskId: f.workerTaskId,
        text: 'Message arriving right as turn ends',
        idempotencyKey: 'codex-race-turn-2',
        mirrorToFeishu: false,
      interruptCurrentTurn: false,
      });
      await waitFor(() => f.loop.store.mailbox.input(f.workerTaskId, 'dashboard:codex-race-turn-2')?.status === 'delivered');
      assert.equal(f.codex.starts.filter(s => s.threadId === worker.threadId).length, startsBefore + 1);
    } else {
      f.agyHarness.autoComplete = false;
      await f.loop.workbench.sendWorkerMessage({
        taskId: f.workerTaskId,
        text: 'Long running turn',
        idempotencyKey: 'agy-race-turn-1',
        mirrorToFeishu: false,
      interruptCurrentTurn: false,
      });
      await waitFor(() => f.agyHarness.activePrompts.has(worker.threadId!));
      const promptsDuringTurn1 = f.agyHarness.promptHistory.filter(p => p.sessionId === worker.threadId).length;

      await f.loop.workbench.sendWorkerMessage({
        taskId: f.workerTaskId,
        text: 'Queued mid-turn follow-up',
        idempotencyKey: 'agy-race-turn-2',
        mirrorToFeishu: false,
      interruptCurrentTurn: false,
      });
      await f.loop.tick();
      assert.equal(f.loop.store.mailbox.input(f.workerTaskId, 'dashboard:agy-race-turn-2')?.status, 'pending');
      assert.equal(
        f.agyHarness.promptHistory.filter(p => p.sessionId === worker.threadId).length,
        promptsDuringTurn1,
        'agy must not dispatch mid-turn prompt before turn_end',
      );

      f.agyHarness.autoComplete = true;
      f.agyHarness.activePrompts.get(worker.threadId)!.complete('end_turn');
      await waitFor(() => f.loop.store.mailbox.input(f.workerTaskId, 'dashboard:agy-race-turn-2')?.status === 'delivered');
      assert.equal(
        f.agyHarness.promptHistory.filter(p => p.sessionId === worker.threadId).length,
        promptsDuringTurn1 + 1,
      );
    }
  });

  test(`[${backend}] contract: stale turn and rotated connectionEpoch are fenced for coordinator send_group_message and Worker send_agent_message`, async t => {
    const f = await setupSingleBackendFixture(t, backend);
    const coordinator = f.loop.store.actors.task(f.coordinatorTaskId);
    const worker = f.loop.store.actors.task(f.workerTaskId);
    assert.ok(coordinator.threadId && coordinator.chatId && worker.threadId);
    assert.equal(worker.chatId, null);

    if (backend === 'codex') {
      f.codex.complete(coordinator.threadId, 'Coordinator ready');
    }
    await tickUntil(f.loop, () => f.loop.store.actors.task(f.coordinatorTaskId).status === 'idle');

    if (backend === 'agy') {
      f.agyHarness.autoComplete = false;
    }

    await f.loop.receive({
      id: `fence-coord-turn-1-${backend}`,
      chatId: coordinator.chatId,
      senderId: 'owner',
      chatType: 'group',
      text: 'Execute coordinator tool during active turn',
      attachments: [],
      createdAt: Date.now(),
    });
    await f.loop.workbench.sendWorkerMessage({
      taskId: f.workerTaskId,
      text: 'Execute worker agent message during active turn',
      idempotencyKey: `fence-worker-turn-1-${backend}`,
      mirrorToFeishu: false,
      interruptCurrentTurn: false,
    });
    await waitFor(() => {
      const c = f.loop.store.actors.task(f.coordinatorTaskId);
      const w = f.loop.store.actors.task(f.workerTaskId);
      return c.status === 'running' && c.turnId !== null && w.status === 'running' && w.turnId !== null;
    });

    const runningCoord = f.loop.store.actors.task(f.coordinatorTaskId);
    const runningWorker = f.loop.store.actors.task(f.workerTaskId);
    assert.ok(runningCoord.threadId && runningCoord.turnId && runningWorker.threadId && runningWorker.turnId);
    const activeCoordTurnId = runningCoord.turnId;

    if (backend === 'codex') {
      assert.ok(f.codex.projectHandler);
      const liveEpoch = f.codex.epoch;
      const ok = await f.codex.projectHandler({
        threadId: runningCoord.threadId,
        turnId: activeCoordTurnId,
        callId: 'call-live',
        connectionEpoch: liveEpoch,
        call: { tool: 'send_group_message', arguments: { requestId: 'gm-live-codex', text: 'Active coordinator message' } },
      });
      assert.equal((ok as { accepted?: boolean }).accepted, true);

      const workerAgentOk = await f.codex.projectHandler({
        threadId: runningWorker.threadId,
        turnId: runningWorker.turnId,
        callId: 'call-worker-agent',
        connectionEpoch: liveEpoch,
        call: {
          tool: 'send_agent_message',
          arguments: { requestId: 'am-live-codex', taskId: f.coordinatorTaskId, text: 'Worker progress summary' },
        },
      });
      assert.equal((workerAgentOk as { accepted?: boolean }).accepted, true);

      await assert.rejects(
        f.codex.projectHandler({
          threadId: runningWorker.threadId,
          turnId: runningWorker.turnId,
          callId: 'call-worker-group-forbidden',
          connectionEpoch: liveEpoch,
          call: { tool: 'send_group_message', arguments: { requestId: 'gm-worker-forbid', text: 'Forbidden worker post' } },
        }),
        z.ZodError,
      );

      await assert.rejects(
        f.codex.projectHandler({
          threadId: runningCoord.threadId,
          turnId: activeCoordTurnId,
          callId: 'call-stale-epoch',
          connectionEpoch: 'codex-epoch-stale',
          call: { tool: 'send_group_message', arguments: { requestId: 'gm-stale-epoch', text: 'Forged epoch' } },
        }),
        /original active task turn/,
      );

      f.codex.complete(runningCoord.threadId, 'Turn 1 complete');
      await assert.rejects(
        f.codex.projectHandler({
          threadId: runningCoord.threadId,
          turnId: activeCoordTurnId,
          callId: 'call-late-turn',
          connectionEpoch: liveEpoch,
          call: { tool: 'send_group_message', arguments: { requestId: 'gm-late', text: 'Too late' } },
        }),
        /original active task turn/,
      );
    } else {
      await waitFor(() => f.agyHarness.activePrompts.has(runningCoord.threadId!) && f.agyHarness.activePrompts.has(runningWorker.threadId!));
      const coordMcp = f.agyHarness.sessions.get(runningCoord.threadId)!.mcpServers[0]!;
      const workerMcp = f.agyHarness.sessions.get(runningWorker.threadId)!.mcpServers[0]!;
      const postTool = async (
        name: string,
        args: Record<string, unknown>,
        url = coordMcp.url,
        auth = coordMcp.headers[0]!.value,
      ) => {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: auth },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: String(args.requestId ?? name),
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        return { status: res.status, body: (await res.json()) as { result?: { isError?: boolean; content?: { text: string }[] } } };
      };

      const ok = await postTool('send_group_message', { requestId: 'gm-live-agy', text: 'Active coordinator agy msg' });
      assert.equal(ok.status, 200);
      assert.equal(ok.body.result?.isError, false);

      const workerAgentOk = await postTool(
        'send_agent_message',
        { requestId: 'am-live-agy', taskId: f.coordinatorTaskId, text: 'Worker progress summary' },
        workerMcp.url,
        workerMcp.headers[0]!.value,
      );
      assert.equal(workerAgentOk.status, 200);
      assert.equal(workerAgentOk.body.result?.isError, false);

      const workerGroupRejected = await postTool(
        'send_group_message',
        { requestId: 'gm-worker-forbid-agy', text: 'Forbidden worker post' },
        workerMcp.url,
        workerMcp.headers[0]!.value,
      );
      assert.equal(workerGroupRejected.status, 200);
      assert.equal(workerGroupRejected.body.result?.isError, true);
      assert.match(workerGroupRejected.body.result?.content?.[0]?.text ?? '', /Unsupported host tool: send_group_message/);
      f.agyHarness.activePrompts.get(runningWorker.threadId)!.complete('end_turn');

      f.agyHarness.activePrompts.get(runningCoord.threadId)!.complete('end_turn');
      await waitFor(() => !f.agyHarness.activePrompts.has(runningCoord.threadId!));
      const afterEnd = await postTool('send_group_message', { requestId: 'gm-after-end-agy', text: 'Late coordinator msg' });
      assert.equal(afterEnd.status, 200);
      assert.equal(afterEnd.body.result?.isError, true);
      assert.match(afterEnd.body.result?.content?.[0]?.text ?? '', /inactive turn/i);

      f.agyHarness.disconnect('rotate epoch');
      await f.agy.recover();
      const oldTokenRes = await postTool('send_group_message', { requestId: 'gm-old-tok', text: 'Old token' });
      assert.equal(oldTokenRes.status, 403);

      await f.loop.tick();
      await f.loop.receive({
        id: 'fence-coord-turn-2-agy',
        chatId: coordinator.chatId,
        senderId: 'owner',
        chatType: 'group',
        text: 'Second coordinator turn',
        attachments: [],
        createdAt: Date.now() + 2,
      });
      await waitFor(() => f.agyHarness.activePrompts.has(runningCoord.threadId!));
      const forgedStale = await f.agy.mcpBridge.issueSessionServer({
        threadId: runningCoord.threadId,
        taskId: f.coordinatorTaskId,
        role: 'coordinator',
        connectionEpoch: 'stale-epoch-xyz',
      });
      const staleRes = await postTool(
        'send_group_message',
        { requestId: 'gm-stale-epoch-agy', text: 'Stale epoch' },
        forgedStale.config.url,
        forgedStale.config.headers[0]!.value,
      );
      assert.equal(staleRes.status, 200);
      assert.equal(staleRes.body.result?.isError, true);
      assert.match(staleRes.body.result?.content?.[0]?.text ?? '', /stale or closed connection epoch/i);
      f.agyHarness.activePrompts.get(runningCoord.threadId)!.complete('end_turn');
    }
  });
}

test('contract: disconnect/restart state reconciliation & backend fault isolation keeps agy running when codex is offline', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-fault-isolation-')));
  const config = configSchema.parse({
    dataDir: root,
    execution: {
      coordinator: agyCoordinatorProfile,
      worker: [agyWorkerProfile, codexWorkerProfile],
    },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });

  const codex = new ContractCodexBackend();
  const agyHarness = new ContractAcpHarness();
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 500, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  const feishu = new CardFeishuFake();
  const ports = { github: new GitHubFake(), feishu, codex, agy };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.project('app')!.coordinatorTaskId;

  const agyWorkerId = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-agy',
      title: 'Run on agy',
      prompt: 'Run on agy',
      execution: agyWorkerProfile,
      newTask: { title: 'Run on agy', source: { kind: 'manual' } },
    },
  })).taskId;
  const codexWorkerId = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-codex',
      title: 'Run on codex',
      prompt: 'Run on codex',
      execution: codexWorkerProfile,
      newTask: { title: 'Run on codex', source: { kind: 'manual' } },
    },
  })).taskId;

  await tickUntil(loop, () => loop.store.actors.task(agyWorkerId).status === 'idle');

  codex.inspectError = new UncertainOperationError('codex daemon offline');
  codex.recoveryError = new UncertainOperationError('codex daemon unreachable');

  await loop.executionRouter.recover();

  await loop.close();
  const agy2 = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 500, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  loop = new ControlPlaneRuntime(config, { ...ports, agy: agy2 }, new ControlPlaneStore(root));
  await loop.recover();

  const agyWorker = loop.store.actors.task(agyWorkerId);
  assert.ok(agyWorker.threadId);
  assert.equal(agyWorker.chatId, null);
  await loop.workbench.sendWorkerMessage({
    taskId: agyWorkerId,
    text: 'Continue agy work even though codex is offline',
    idempotencyKey: 'agy-while-codex-offline',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await waitFor(() => loop.store.mailbox.input(agyWorkerId, 'dashboard:agy-while-codex-offline')?.status === 'delivered');
  await tickUntil(loop, () => loop.store.actors.task(agyWorkerId).status === 'idle');
  const codexWorkerAfterFault = loop.store.actors.task(codexWorkerId);
  assert.equal(codexWorkerAfterFault.executionStatus, 'unknown');
  assert.match(codexWorkerAfterFault.recovery.lastError ?? '', /codex daemon offline/);
  assert.equal(loop.store.actors.task(agyWorkerId).status, 'idle');
  assert.equal(loop.store.actors.task(agyWorkerId).executionStatus, 'completed');
});

test('invalid execution config combinations and absolute agy appDataDir are explicitly rejected', () => {
  const base = (execution: unknown, agyBackend?: Record<string, unknown>) => ({
    execution: {
      ...(execution as Record<string, unknown>),
      ...(agyBackend ? { backends: { agy: agyBackend } } : {}),
    },
    feishu: { userOpenId: 'owner' },
  });

  const invalidCases: { name: string; input: unknown; profileError?: ExecutionProfile }[] = [
    {
      name: 'unknown backend dsh',
      input: base({ coordinator: { backend: 'dsh', model: 'm1', reasoningEffort: 'high' }, worker: codexWorkerProfile }),
      profileError: { backend: 'dsh', model: 'm1', reasoningEffort: 'high' },
    },
    {
      name: 'codex with default effort',
      input: base({ coordinator: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'default' }, worker: codexWorkerProfile }),
      profileError: { backend: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'default' },
    },
    {
      name: 'agy with none effort',
      input: base({ coordinator: agyCoordinatorProfile, worker: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'none' } }),
      profileError: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'none' },
    },
    {
      name: 'agy with minimal effort',
      input: base({ coordinator: agyCoordinatorProfile, worker: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'minimal' } }),
      profileError: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'minimal' },
    },
    {
      name: 'claude-opus-5-5 with xhigh',
      input: base({ coordinator: agyCoordinatorProfile, worker: { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'xhigh' } }),
      profileError: { backend: 'agy', model: 'claude-opus-5-5', reasoningEffort: 'xhigh' },
    },
    {
      name: 'gemini-pro-orchestrator with high',
      input: base({ coordinator: { backend: 'agy', model: 'gemini-pro-orchestrator', reasoningEffort: 'high' }, worker: agyWorkerProfile }),
      profileError: { backend: 'agy', model: 'gemini-pro-orchestrator', reasoningEffort: 'high' },
    },
    {
      name: 'conflicting embedded slug effort vs reasoningEffort',
      input: base({ coordinator: agyCoordinatorProfile, worker: { backend: 'agy', model: 'claude-opus-5-5-high', reasoningEffort: 'low' } }),
      profileError: { backend: 'agy', model: 'claude-opus-5-5-high', reasoningEffort: 'low' },
    },
    {
      name: 'absolute agy.appDataDir',
      input: base({ coordinator: agyCoordinatorProfile, worker: agyWorkerProfile }, { appDataDir: '/tmp/absolute-agy-dir' }),
    },
  ];

  for (const item of invalidCases) {
    const parsed = configSchema.safeParse(item.input);
    assert.equal(parsed.success, false, `Expected configSchema to reject: ${item.name}`);
    if (item.profileError) {
      if (item.profileError.backend === 'dsh') {
        assert.throws(() => validateExecutionProfileForBackend('worker', item.profileError!), /Unsupported execution backend/);
      } else {
        assert.throws(() => validateExecutionProfileForBackend('worker', item.profileError!), InvalidExecutionProfileError);
      }
    }
  }
});

test('cross-backend mismatch rejects observing a codex-bound thread under agy coordinator config without explicit migration', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-backend-mismatch-')));
  const config = configSchema.parse({
    dataDir: root,
    execution: { coordinator: codexCoordinatorProfile, worker: [codexWorkerProfile, agyWorkerProfile] },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });
  const codex = new ContractCodexBackend();
  const agyHarness = new ContractAcpHarness();
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 500, promptAckDelayMs: 5 },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  const loop = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu: new CardFeishuFake(),
    codex,
    agy,
  }, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.project('app')!.coordinatorTaskId;
  const boundCoord = loop.store.actors.task(coordId);
  assert.ok(boundCoord.threadId);
  assert.equal(boundCoord.threadBackend, 'codex');

  config.execution.coordinator = agyCoordinatorProfile;
  await loop.tick();

  const afterMismatch = loop.store.actors.task(coordId);
  assert.equal(afterMismatch.threadId, boundCoord.threadId);
  assert.equal(afterMismatch.threadBackend, 'codex');
  assert.match(afterMismatch.reason ?? '', /belongs to backend codex, expected agy/);
  assert.equal(agyHarness.connections, 0, 'agy backend must never be touched on cross-backend mismatch');

  const mismatchError = new ExecutionBackendMismatchError(coordId, boundCoord.threadId, 'codex', 'agy');
  assert.equal(afterMismatch.reason, mismatchError.message);
});

test('AgyAppServer and CodexAppServer inherit full host and .env credentials without stripping', async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'agent-env-inherit-')));
  const envFile = join(dir, '.env');
  const expectedEnv = {
    FEISHU_APP_ID: 'cli_inherited_app',
    FEISHU_APP_SECRET: 'feishu_inherited_secret',
    GITHUB_TOKEN: 'ghp_inherited_token',
    CUSTOM_DOTENV_KEY: 'custom_inherited_value',
  } as const;
  await writeFile(
    envFile,
    Object.entries(expectedEnv).map(([k, v]) => `${k}=${v}`).join('\n') + '\n',
    'utf8',
  );

  const trackedNames = Object.keys(expectedEnv);
  const saved = new Map<string, string | undefined>(trackedNames.map(k => [k, process.env[k]]));
  for (const key of trackedNames) delete process.env[key];

  const acpDumpPath = join(dir, 'acp-env.json');
  const titleDumpPath = join(dir, 'title-env.json');
  const codexDumpPath = join(dir, 'codex-env.json');
  const stubPath = join(dir, 'backend-env-stub.mjs');
  await writeFile(
    stubPath,
    [
      `#!${process.execPath}`,
      `import { writeFileSync } from 'node:fs';`,
      `import { createInterface } from 'node:readline';`,
      `const mode = process.argv[2];`,
      `if (mode === 'acp') {`,
      `  writeFileSync(${JSON.stringify(acpDumpPath)}, JSON.stringify(process.env));`,
      `  const rl = createInterface({ input: process.stdin });`,
      `  const opts = [`,
      `    { id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] },`,
      `    { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }] },`,
      `  ];`,
      `  rl.on('line', line => {`,
      `    if (!line.trim()) return;`,
      `    const msg = JSON.parse(line);`,
      `    if (msg.id === undefined) return;`,
      `    let result = {};`,
      `    if (msg.method === 'initialize') result = { protocolVersion: 1, agentCapabilities: { loadSession: true } };`,
      `    else if (msg.method === 'session/new') result = { sessionId: 'env-stub-1', configOptions: opts };`,
      `    else if (msg.method === 'session/set_config_option') result = { configOptions: opts };`,
      `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');`,
      `  });`,
      `} else if (mode === 'app-server') {`,
      `  writeFileSync(${JSON.stringify(codexDumpPath)}, JSON.stringify(process.env));`,
      `  process.stderr.write('stub codex daemon exit\\n');`,
      `  process.exit(1);`,
      `} else {`,
      `  writeFileSync(${JSON.stringify(titleDumpPath)}, JSON.stringify(process.env));`,
      `  process.stdout.write(JSON.stringify({ response: JSON.stringify({ title: 'Inherited Env Title' }) }) + '\\n');`,
      `}`,
    ].join('\n') + '\n',
    'utf8',
  );
  await chmod(stubPath, 0o755);

  const agy = new AgyAppServer({
    executable: stubPath,
    anchorCwd: join(dir, 'anchor'),
    requestTimeoutMs: 5_000,
    titleTimeoutMs: 5_000,
  });
  const codex = new CodexAppServer({
    executable: stubPath,
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    requestTimeoutMs: 5_000,
  });

  t.after(async () => {
    await agy.close().catch(() => undefined);
    await codex.close().catch(() => undefined);
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await rm(dir, { recursive: true, force: true });
  });

  process.loadEnvFile(envFile);

  const threadId = await agy.createThread({
    taskId: 'env-inherit-task',
    cwd: dir,
    instructions: 'Check env inheritance',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  assert.equal(threadId, 'env-stub-1');

  const title = await agy.summarizeTitle({
    taskId: 'env-inherit-task',
    cwd: dir,
    text: 'Check env inheritance in title runner',
  });
  assert.equal(title, 'Inherited Env Title');

  await assert.rejects(() => codex.createThread({ cwd: dir, instructions: 'Check codex env' }));

  const acpEnv = JSON.parse(await readFile(acpDumpPath, 'utf8')) as Record<string, string>;
  const titleEnv = JSON.parse(await readFile(titleDumpPath, 'utf8')) as Record<string, string>;
  const codexEnv = JSON.parse(await readFile(codexDumpPath, 'utf8')) as Record<string, string>;

  for (const [key, value] of Object.entries(expectedEnv)) {
    assert.equal(acpEnv[key], value, `agy ACP child must inherit ${key}`);
    assert.equal(titleEnv[key], value, `agy title child must inherit ${key}`);
    assert.equal(codexEnv[key], value, `codex child must inherit ${key}`);
  }
});

test('mixed heterogeneous orchestration runs agy coordinator, new agy worker, and legacy codex worker in one ControlPlaneRuntime with offline-safe dashboard', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-heterogeneous-')));
  const config = configSchema.parse({
    dataDir: root,
    execution: {
      coordinator: agyCoordinatorProfile,
      worker: [agyWorkerProfile, codexWorkerProfile],
    },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });

  const codex = new ContractCodexBackend();
  const agyHarness = new ContractAcpHarness();
  const agy1 = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 500, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  const feishu = new CardFeishuFake();

  let loop = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu, codex, agy: agy1 }, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  const coordId = loop.store.projects.project('app')!.coordinatorTaskId;
  await tickUntil(loop, () => loop.store.actors.task(coordId).status === 'idle');

  const legacyWorkerId = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-legacy-codex',
      title: 'Historical codex worker task',
      prompt: 'Historical codex worker task.',
      execution: codexWorkerProfile,
      newTask: { title: 'Historical codex worker task', source: { kind: 'manual' } },
    },
  })).taskId;
  await loop.lanes.drain();
  await loop.tick();
  const legacyBefore = loop.store.actors.task(legacyWorkerId);
  assert.ok(legacyBefore.threadId && legacyBefore.turnId);
  codex.complete(legacyBefore.threadId, 'Legacy first turn done');
  await loop.tick();

  await loop.close();
  {
    const db = new DatabaseSync(join(root, 'tasks.sqlite'));
    try {
      assert.throws(() => db.prepare('UPDATE actors SET thread_backend = NULL WHERE id = ?').run(legacyWorkerId), /CHECK constraint failed/);
    } finally {
      db.close();
    }
  }

  const agy2 = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 500, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  loop = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu, codex, agy: agy2 }, new ControlPlaneStore(root));
  await loop.recover();

  const restoredLegacy = loop.store.actors.task(legacyWorkerId);
  assert.equal(restoredLegacy.threadBackend, 'codex');
  assert.deepEqual(restoredLegacy.workerExecution ? boundWorkerProfile(restoredLegacy.workerExecution) : null, codexWorkerProfile);

  const agyWorkerId = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-new-agy',
      title: 'New agy worker task',
      prompt: 'New agy worker task.',
      execution: agyWorkerProfile,
      newTask: { title: 'New agy worker task', source: { kind: 'manual' } },
    },
  })).taskId;

  await loop.projectCall(coordId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'collab-to-codex',
      taskId: legacyWorkerId,
      text: 'Please coordinate API schema with the new agy worker.',
    },
  });
  await loop.lanes.drain();
  await loop.tick();

  await tickUntil(loop, () => loop.store.actors.task(agyWorkerId).status === 'idle');
  const agyWorkerTask = loop.store.actors.task(agyWorkerId);
  assert.ok(agyWorkerTask.threadId);
  assert.equal(agyWorkerTask.threadBackend, 'agy');
  assert.deepEqual(agyWorkerTask.workerExecution ? boundWorkerProfile(agyWorkerTask.workerExecution) : null, agyWorkerProfile);

  const coordTask = loop.store.actors.task(coordId);
  assert.equal(coordTask.threadBackend, 'agy');
  const coordObserved = agyHarness.observedCreates.find(entry => entry.sessionId === coordTask.threadId);
  const agyWorkerObserved = agyHarness.observedCreates.find(entry => entry.sessionId === agyWorkerTask.threadId);
  assert.equal(coordObserved?.model, 'gemini-4-neon');
  assert.equal(coordObserved?.effort, 'xhigh');
  assert.equal(agyWorkerObserved?.model, 'claude-opus-5-5');
  assert.equal(agyWorkerObserved?.effort, 'high');

  const codexTaskRunning = loop.store.actors.task(legacyWorkerId);
  assert.ok(codexTaskRunning.threadId && codexTaskRunning.turnId);
  assert.equal(codexTaskRunning.threadBackend, 'codex');
  assert.ok(codex.starts.some(s => s.threadId === codexTaskRunning.threadId && s.input.some(i => i.kind === 'text' && i.text.includes('coordinate API schema'))));
  const codexObs = codex.observedProfiles.filter(o => o.threadId === codexTaskRunning.threadId);
  assert.ok(codexObs.length > 0 && codexObs.every(o => o.model === 'gpt-6.1-sol' && o.reasoningEffort === 'xhigh'));

  const codexTurnId = codexTaskRunning.turnId;
  const now = Date.now();
  codex.emitEvent({
    threadId: codexTaskRunning.threadId,
    turnId: codexTurnId,
    itemId: null,
    kind: 'turn_start',
    label: '本轮开始',
    text: 'inProgress',
    createdAt: now,
  });
  codex.emitEvent({
    threadId: codexTaskRunning.threadId,
    turnId: codexTurnId,
    itemId: 'codex-tool-1',
    kind: 'tool_start',
    label: '命令 · running',
    text: '$ npm test',
    createdAt: now + 1,
  });
  codex.emitEvent({
    threadId: codexTaskRunning.threadId,
    turnId: codexTurnId,
    itemId: 'codex-tool-1',
    kind: 'tool_end',
    label: '命令 · completed',
    text: '$ npm test',
    createdAt: now + 2,
  });
  codex.emitEvent({
    threadId: codexTaskRunning.threadId,
    turnId: codexTurnId,
    itemId: 'codex-msg-1',
    kind: 'agent_message',
    label: '最终回答',
    isFinalAnswer: true,
    text: 'Codex worker confirmed API schema.',
    createdAt: now + 3,
  });
  codex.complete(codexTaskRunning.threadId, 'Codex worker confirmed API schema.');
  codex.emitEvent({
    threadId: codexTaskRunning.threadId,
    turnId: codexTurnId,
    itemId: null,
    kind: 'turn_end',
    label: '本轮结束',
    text: 'completed',
    createdAt: now + 4,
  });
  await loop.tick();

  let forbiddenHistoryCalls = 0;
  const offlineHistoryPort: ExecutionHistoryPort = {
    async readHistory() {
      forbiddenHistoryCalls++;
      throw new Error('Offline backend must not be touched');
    },
  };
  const agyConnectionsBeforeDashboard = agyHarness.connections;
  const readOnlyStore = new ControlPlaneStore(root, { readOnly: true });
  t.after(() => readOnlyStore.close());
  const readOnlyLive = new LiveExecution(offlineHistoryPort, 4096, readOnlyStore);
  const reader = new ProjectDashboardReader(readOnlyStore, readOnlyLive);

  const overview = reader.overview();
  const cardCoord = overview.tasks.find(item => item.id === coordId);
  const cardAgyWorker = overview.tasks.find(item => item.id === agyWorkerId);
  const cardCodexWorker = overview.tasks.find(item => item.id === legacyWorkerId);
  assert.equal(cardCoord?.threadBackend, 'agy');
  assert.equal(cardAgyWorker?.threadBackend, 'agy');
  assert.equal(cardCodexWorker?.threadBackend, 'codex');

  const agyDetail = await reader.taskDetail(agyWorkerId);
  const codexDetail = await reader.taskDetail(legacyWorkerId);
  assert.equal(agyDetail?.history.kind, 'available');
  assert.equal(codexDetail?.history.kind, 'available');
  assert.ok((agyDetail?.timeline.length ?? 0) > 0);
  assert.ok(agyDetail?.events.some(e => e.kind === 'agent_message' && e.text.includes('agy-response')));
  assert.ok(codexDetail?.events.some(e => e.kind === 'agent_message' && e.text.includes('Codex worker confirmed API schema.')));
  assert.equal(forbiddenHistoryCalls, 0, 'read-only dashboard must read normalized SQLite projection without touching offline backends');
  assert.equal(agyHarness.connections, agyConnectionsBeforeDashboard, 'dashboard reads must never spawn agy workers');
});

test('explicit paused-task cross-backend migration (codex -> agy) enforces immutability/preconditions, preserves multi-generation history, and supports forceOfflineAbandon', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-migration-')));
  const config = configSchema.parse({
    dataDir: root,
    execution: {
      coordinator: agyCoordinatorProfile,
      worker: [codexWorkerProfile, agyWorkerProfile],
    },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: root, repositories: [] }],
  });

  const codex = new ContractCodexBackend();
  const agyHarness = new ContractAcpHarness();
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 500, promptAckDelayMs: 5, permissionMode: 'default' },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  const feishu = new CardFeishuFake();
  const loop = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu,
    codex,
    agy,
  }, new ControlPlaneStore(root));
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.project('app')!.coordinatorTaskId;

  const workerId = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-mig-codex',
      title: 'Start on codex then migrate to agy',
      prompt: 'Start on codex then migrate to agy.',
      execution: codexWorkerProfile,
      newTask: { title: 'Start on codex then migrate to agy', source: { kind: 'manual' } },
    },
  })).taskId;
  await loop.lanes.drain();
  await loop.tick();

  const runningWorker = loop.store.actors.task(workerId);
  assert.ok(runningWorker.threadId && runningWorker.turnId);
  const oldCodexThreadId = runningWorker.threadId;
  const originalSource = structuredClone(runningWorker.workerExecution!.source);

  codex.emitEvent({
    threadId: oldCodexThreadId,
    turnId: runningWorker.turnId,
    itemId: 'codex-gen1-msg',
    kind: 'agent_message',
    label: '最终回答',
    isFinalAnswer: true,
    text: 'Generation 1 output from codex.',
    createdAt: Date.now(),
  });

  const tampered = structuredClone(loop.store.actors.task(workerId));
  tampered.workerExecution!.capability = workerCapabilityFromProfile(agyWorkerProfile);
  assert.throws(() => loop.store.actors.saveTask(tampered), /Worker execution identity is immutable/);

  await assert.rejects(
    loop.migrateExecution({
      taskId: workerId,
      targetProfile: agyWorkerProfile,
      requestId: 'mig-while-running',
      actor: 'operator:test',
    }),
    /requires a paused task/,
  );

  codex.complete(oldCodexThreadId, 'Generation 1 output from codex.');
  await loop.tick();
  assert.equal(loop.store.actors.task(workerId).status, 'idle');
  await assert.rejects(
    loop.migrateExecution({
      taskId: workerId,
      targetProfile: agyWorkerProfile,
      requestId: 'mig-while-idle',
      actor: 'operator:test',
    }),
    /requires a paused task/,
  );

  await loop.control(workerId, 'pause');
  assert.equal(loop.store.actors.task(workerId).status, 'paused');

  const withReq = loop.store.actors.task(workerId);
  withReq.requests = [{
    id: 'pending-req-block',
    threadId: oldCodexThreadId,
    turnId: withReq.turnId ?? 'turn-1',
    kind: 'approval',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    prompt: 'Pending approval',
    isBlocking: true,
    connectionEpoch: codex.epoch,
  }];
  loop.store.actors.saveTask(withReq);
  await assert.rejects(
    loop.migrateExecution({
      taskId: workerId,
      targetProfile: agyWorkerProfile,
      requestId: 'mig-blocked-req',
      actor: 'operator:test',
    }),
    /unresolved native requests/,
  );
  withReq.requests = [];
  loop.store.actors.saveTask(withReq);

  const fakeAction = {
    id: 'pending-appr-block',
    taskId: workerId,
    threadId: oldCodexThreadId,
    turnId: 'turn-1',
    requestId: 'req-1',
    decision: 'approve' as const,
    chatId: 'dashboard',
    senderId: 'dashboard:operator:mig',
    epoch: codex.epoch,
  };
  loop.store.outbox.queueApproval(fakeAction);
  await assert.rejects(
    loop.migrateExecution({
      taskId: workerId,
      targetProfile: agyWorkerProfile,
      requestId: 'mig-blocked-appr',
      actor: 'operator:test',
    }),
    /unresolved approvals/,
  );
  loop.store.outbox.markApproval(loop.store.outbox.approvalKey(fakeAction), 'confirmed');

  loop.store.mailbox.receive(workerId, {
    id: 'unknown-inflight-block',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'Uncertain msg',
    attachments: [],
    createdAt: Date.now(),
  });
  loop.store.mailbox.markInput('unknown-inflight-block', 'uncertain');
  await assert.rejects(
    loop.migrateExecution({
      taskId: workerId,
      targetProfile: agyWorkerProfile,
      requestId: 'mig-blocked-input',
      actor: 'operator:test',
    }),
    /unresolved in-flight inputs/,
  );
  loop.store.mailbox.markInput('unknown-inflight-block', 'delivered');

  const migRequest = {
    taskId: workerId,
    targetProfile: agyWorkerProfile,
    requestId: 'mig-clean-1',
    actor: 'operator:test',
    reason: 'Move paused worker to agy Claude',
  };
  const receipt1 = await loop.migrateExecution(migRequest);
  const receiptReplay = await loop.migrateExecution(migRequest);
  assert.deepEqual(receiptReplay, receipt1, 'identical requestId + args must replay idempotently');

  await assert.rejects(
    loop.migrateExecution({ ...migRequest, targetProfile: codexWorkerProfile }),
    /different content|different parameters/,
  );

  const migrated = loop.store.actors.task(workerId);
  assert.equal(migrated.status, 'paused');
  assert.equal(migrated.threadId, null);
  assert.equal(migrated.threadBackend, null);
  assert.equal(migrated.executionStatus, 'unbound');
  assert.deepEqual(migrated.workerExecution ? boundWorkerProfile(migrated.workerExecution) : null, agyWorkerProfile);
  assert.deepEqual(migrated.workerExecution?.source, originalSource, 'original workerExecution.source must be preserved');
  assert.equal(migrated.workerExecution?.migrations?.length, 1);
  const migEntry = migrated.workerExecution?.migrations?.[0];
  assert.deepEqual(migEntry?.from, codexWorkerProfile);
  assert.deepEqual(migEntry?.to, agyWorkerProfile);
  assert.equal(migEntry?.previousThreadId, oldCodexThreadId);
  assert.equal(migEntry?.previousThreadBackend, 'codex');
  assert.equal(migEntry?.requestId, 'mig-clean-1');
  assert.equal(migEntry?.actor, 'operator:test');
  assert.equal(loop.store.actors.archivedThread(oldCodexThreadId)?.actorId, workerId);
  assert.equal(loop.store.actors.archivedThread(oldCodexThreadId)?.backend, 'codex');
  assert.ok(codex.releasedThreads.includes(oldCodexThreadId));

  const readStore = new ControlPlaneStore(root, { readOnly: true });
  t.after(() => readStore.close());
  const reader = new ProjectDashboardReader(readStore, new LiveExecution(undefined, 4096, readStore));
  const detailWhileUnbound = await reader.taskDetail(workerId);
  assert.equal(detailWhileUnbound?.threadId, null);
  assert.equal(detailWhileUnbound?.history.kind, 'available');
  assert.ok(detailWhileUnbound?.events.some(e => e.text.includes('Generation 1 output from codex.')));
  assert.ok(detailWhileUnbound?.events.some(e => e.label === '执行底座迁移' && e.text.includes('claude-opus-5-5')));

  await loop.control(workerId, 'resume');
  await tickUntil(loop, () => {
    const tNow = loop.store.actors.task(workerId);
    return tNow.threadId !== null && tNow.status === 'idle';
  });

  const resumed = loop.store.actors.task(workerId);
  assert.ok(resumed.threadId && resumed.threadId !== oldCodexThreadId);
  assert.equal(resumed.threadBackend, 'agy');
  const agyObs = agyHarness.observedCreates.find(entry => entry.sessionId === resumed.threadId);
  assert.equal(agyObs?.model, 'claude-opus-5-5');
  assert.equal(agyObs?.effort, 'high');

  const detailAfterResume = await reader.taskDetail(workerId);
  assert.ok(detailAfterResume?.events.some(e => e.text.includes('Generation 1 output from codex.')));
  assert.ok(detailAfterResume?.events.some(e => e.label === '执行底座迁移'));
  assert.ok(detailAfterResume?.events.some(e => e.threadId === resumed.threadId && e.kind === 'agent_message'));

  const offlineWorkerId = z.object({ taskId: z.string() }).parse(await loop.projectCall(coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-offline-failed',
      title: 'Worker whose codex backend dies',
      prompt: 'Worker whose codex backend dies.',
      execution: codexWorkerProfile,
      newTask: { title: 'Worker whose codex backend dies', source: { kind: 'manual' } },
    },
  })).taskId;
  await loop.lanes.drain();
  await loop.tick();
  const offlineWorker = loop.store.actors.task(offlineWorkerId);
  assert.ok(offlineWorker.threadId);
  const failedThreadId = offlineWorker.threadId;

  offlineWorker.status = 'failed';
  offlineWorker.reason = 'Codex backend permanently unreachable';
  loop.store.actors.saveTask(offlineWorker);
  codex.inspectError = new Error('codex offline');

  await assert.rejects(
    loop.migrateExecution({
      taskId: offlineWorkerId,
      targetProfile: agyWorkerProfile,
      requestId: 'mig-offline-no-flag',
      actor: 'operator',
      reason: 'Offline abandon without flag',
    }),
    /requires a paused task/,
  );

  const abandoned = await loop.migrateExecution({
    taskId: offlineWorkerId,
    targetProfile: agyWorkerProfile,
    requestId: 'mig-offline-forced',
    actor: 'operator',
    reason: 'Abandon offline codex thread',
    forceOfflineAbandon: true,
  });
  assert.equal(abandoned.previousThreadId, failedThreadId);
  assert.equal(abandoned.previousThreadBackend, 'codex');
  assert.deepEqual(abandoned.toProfile, agyWorkerProfile);
  const afterForce = loop.store.actors.task(offlineWorkerId);
  assert.equal(afterForce.status, 'paused');
  assert.equal(afterForce.threadId, null);
  assert.deepEqual(afterForce.workerExecution ? boundWorkerProfile(afterForce.workerExecution) : null, agyWorkerProfile);
  assert.ok(loop.store.actors.readExecutionEvents(offlineWorkerId).some(e => e.label === '执行底座迁移' && e.text.includes('forceOfflineAbandon')));
});

test('AGY restart recovery restores project cwd across fresh adapter instance and defaults permissionMode to default', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-agy-restart-cwd-')));
  const projectDir = await realpath(await mkdtemp(join(tmpdir(), 'agent-agy-project-dir-')));
  const anchorDir = join(root, 'agy-runtime-cwd');
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  const config = configSchema.parse({
    dataDir: root,
    execution: { coordinator: agyCoordinatorProfile, worker: [agyWorkerProfile] },
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'App', directory: projectDir, repositories: [] }],
  });
  assert.equal(config.execution.backends.agy.permissionMode, 'default');

  const agyHarness = new ContractAcpHarness();
  const feishu = new CardFeishuFake();
  const github = new GitHubFake();
  let agy = new AgyAppServer(
    { anchorCwd: anchorDir, requestTimeoutMs: 400, promptAckDelayMs: 5 },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  let loop = new ControlPlaneRuntime(config, { github, feishu, agy }, new ControlPlaneStore(root));
  t.after(async () => { await loop.close(); });

  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.project('app')!.coordinatorTaskId;
  await tickUntil(loop, () => {
    const task = loop.store.actors.task(coordId);
    return task.threadId !== null && task.status === 'idle';
  });
  const threadId = loop.store.actors.task(coordId).threadId!;
  assert.equal(agyHarness.sessions.get(threadId)?.cwd, projectDir);

  await loop.close();
  agy = new AgyAppServer(
    { anchorCwd: anchorDir, requestTimeoutMs: 400, promptAckDelayMs: 5 },
    { transportFactory: agyHarness.transportFactory, titleRunner: stubTitleRunner },
  );
  loop = new ControlPlaneRuntime(config, { github, feishu, agy }, new ControlPlaneStore(root));
  await loop.recover();

  assert.equal(agyHarness.sessions.get(threadId)?.cwd, projectDir);
  assert.notEqual(agyHarness.sessions.get(threadId)?.cwd, anchorDir);
});

test('multi-runtime host tool surface parity: Codex and AGY expose the exact 8 coordinator + 3 worker tools and reject legacy project_action and worker rule/record tools', async t => {
  assert.deepEqual(coordinatorProjectTools.map(tool => tool.name), [...coordinatorHostToolNames]);
  assert.deepEqual(agyCoordinatorHostTools.map(tool => tool.name), [...coordinatorHostToolNames]);
  assert.deepEqual(workerProjectTools.map(tool => tool.name), [...workerHostToolNames]);
  assert.deepEqual(agyWorkerHostTools.map(tool => tool.name), [...workerHostToolNames]);
  assert.equal(coordinatorHostToolNames.length, 8);
  assert.equal(workerHostToolNames.length, 3);

  assert.equal(coordinatorToolCallSchema.safeParse({ tool: 'project_action', arguments: { action: 'status' } }).success, false);
  assert.equal(workerToolCallSchema.safeParse({ tool: 'project_action', arguments: { action: 'status' } }).success, false);
  assert.equal(workerToolCallSchema.safeParse({
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'w-rule', key: 'k', kind: 'rule', scope: { kind: 'project' }, text: 'Forbidden' },
  }).success, false);
  assert.equal(workerToolCallSchema.safeParse({ tool: 'record', arguments: { requestId: 'w-rec', key: 'k', text: 'Forbidden' } }).success, false);

  const fx = await setupSingleBackendFixture(t, 'codex');
  await assert.rejects(fx.loop.projectCall(fx.coordinatorTaskId, { tool: 'project_action', arguments: { action: 'status' } } as never));
  await assert.rejects(fx.loop.projectCall(fx.workerTaskId, { tool: 'project_action', arguments: { action: 'status' } } as never));
  await assert.rejects(fx.loop.projectCall(fx.workerTaskId, {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'w-rule-rt', key: 'k', kind: 'rule', scope: { kind: 'project' }, text: 'Forbidden' },
  } as never));
  await assert.rejects(fx.loop.projectCall(fx.workerTaskId, { tool: 'record', arguments: { requestId: 'w-rec-rt', key: 'k', text: 'Forbidden' } } as never));
});
