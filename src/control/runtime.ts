import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import {
  errorMessage,
  type ApprovalAction,
  type IncomingMessage,
  type RuntimeHeartbeat,
  type RuntimeHeartbeatSource,
  type Task,
  type WorkerSlotPoolSnapshot,
  type WorkerSlotStatusSource,
} from '../domain.js';
import { DEFAULT_EXECUTION_NODE, type ExecutionBackend, type ExecutionRoute } from '../execution.js';
import { executionTextLimit, type ExecutionEvent } from '../execution-events.js';
import type { ExecutionPort, FeishuPort, GitHubPort, RemoteFilesPort, TurnIdentity } from '../ports.js';
import { ExecutionRouter } from '../adapters/execution-router.js';
import { ControlPlaneStore } from '../storage/index.js';
import { extractHostToolMirrorName, type ProjectToolCallInput } from '../tools.js';
import type { WorkbenchCommands } from '../dashboard/commands.js';
import { LiveExecution } from '../dashboard/live-execution.js';
import { FeishuIngress } from '../ingress/feishu-ingress.js';
import { GitHubIngress, type GitHubFilteredCommentAuditEntry, type GitHubNoiseFilterStats } from '../ingress/github-ingress.js';
import { ExecutionMigrator, type MigrateExecutionInput, type MigrateExecutionReceipt } from './execution-migrator.js';
import { GroupManager } from './group-manager.js';
import { InterruptManager } from './interrupt-manager.js';
import { KeyedLaneQueue, type ActorWakeup, type RuntimeLifecycle } from './lanes.js';
import { MailboxDriver } from './mailbox-driver.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';
import { ProjectCommandService, type ProjectCallOptions } from './project-commands.js';
import { PromptAssembler } from './prompt-assembler.js';
import { ActorReconciler, type ControlAction } from './reconciler.js';
import { ControlPlaneWatchdog } from './watchdog.js';
import { WorkbenchCommandService } from './workbench-commands.js';

const HOST_TOOL_TRACE_MAX_CHARS = Math.min(executionTextLimit, 8_192);
const HOST_TOOL_TRACE_STRING_LIMIT = 512;
const HOST_TOOL_TRACE_ARRAY_LIMIT = 16;
const HOST_TOOL_TRACE_KEYS_LIMIT = 24;
const HOST_TOOL_TRACE_MAX_DEPTH = 4;

function compactTraceValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'number') {
    return value;
  }
  if (typeof value === 'string') {
    if (value.length <= HOST_TOOL_TRACE_STRING_LIMIT) return value;
    return `${value.slice(0, HOST_TOOL_TRACE_STRING_LIMIT - 1)}…`;
  }
  if (depth >= HOST_TOOL_TRACE_MAX_DEPTH) {
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, HOST_TOOL_TRACE_ARRAY_LIMIT).map(item => compactTraceValue(item, depth + 1));
    if (value.length > HOST_TOOL_TRACE_ARRAY_LIMIT) {
      items.push(`…(+${value.length - HOST_TOOL_TRACE_ARRAY_LIMIT})`);
    }
    return items;
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>);
    const out: Record<string, unknown> = {};
    for (const [key, entryValue] of entries.slice(0, HOST_TOOL_TRACE_KEYS_LIMIT)) {
      out[key] = compactTraceValue(entryValue, depth + 1);
    }
    if (entries.length > HOST_TOOL_TRACE_KEYS_LIMIT) {
      out._omittedKeys = entries.length - HOST_TOOL_TRACE_KEYS_LIMIT;
    }
    return out;
  }
  return String(value);
}

function serializeHostToolTrace(payload: Record<string, unknown>): string {
  const full = JSON.stringify(payload);
  if (full.length <= HOST_TOOL_TRACE_MAX_CHARS) return full;
  const reduced = JSON.stringify({
    ok: payload.ok,
    tool: payload.tool,
    ...(payload.action !== undefined ? { action: payload.action } : {}),
    ...(payload.error !== undefined ? { error: payload.error } : {}),
    truncated: true,
  });
  return reduced.length <= HOST_TOOL_TRACE_MAX_CHARS
    ? reduced
    : reduced.slice(0, HOST_TOOL_TRACE_MAX_CHARS);
}

export interface ControlPlanePorts {
  github: GitHubPort;
  feishu: FeishuPort;
  codex?: ExecutionPort;
  agy?: ExecutionPort;
  execution?: ExecutionRouter;
  backends?: Partial<Record<ExecutionBackend, ExecutionPort>>;
  routes?: Readonly<Record<string, ExecutionPort>>;
  remoteFiles?: RemoteFilesPort;
}

export interface ControlPlaneRuntimeOptions {
  now?: () => number;
  watchErrorRetryMs?: number;
  onFilteredGitHubComment?: (entry: GitHubFilteredCommentAuditEntry) => void;
}

export class ControlPlaneRuntime {
  readonly store: ControlPlaneStore;
  readonly executionRouter: ExecutionRouter;
  readonly execution: LiveExecution;
  readonly projects: ProjectCommandService;
  readonly watchdog: ControlPlaneWatchdog;
  readonly workerSlots: WorkerSlotStatusSource;
  readonly heartbeatSource: RuntimeHeartbeatSource;
  readonly workbench: WorkbenchCommands;
  readonly lanes = new KeyedLaneQueue();
  private readonly groups: GroupManager;
  private readonly prompts: PromptAssembler;
  private readonly outbox: OutboxDispatcher;
  private readonly interrupts: InterruptManager;
  private readonly mailbox: MailboxDriver;
  private readonly migrator: ExecutionMigrator;
  private readonly reconciler: ActorReconciler;
  private readonly githubIngress: GitHubIngress;
  private readonly feishuIngress: FeishuIngress;
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private latestHeartbeat: RuntimeHeartbeat | null = null;
  private lastPersistedHeartbeatAt = 0;
  private lastPersistedHeartbeatStatus: 'running' | 'stopped' | null = null;
  private running = false;
  private started = false;
  private stopping = false;
  private starting: Promise<void> | null = null;
  private closing: Promise<void> | null = null;

  constructor(
    readonly config: Config,
    readonly ports: ControlPlanePorts,
    store?: ControlPlaneStore,
    options?: ControlPlaneRuntimeOptions,
  ) {
    this.store = store ?? new ControlPlaneStore(config.dataDir);
    if (ports.execution) {
      this.executionRouter = ports.execution;
    } else {
      const backends: Partial<Record<ExecutionBackend, ExecutionPort>> = {
        ...(ports.codex ? { codex: ports.codex } : {}),
        ...(ports.agy ? { agy: ports.agy } : {}),
        ...(ports.backends ?? {}),
      };
      this.executionRouter = new ExecutionRouter({
        backends,
        ...(ports.routes ? { routes: ports.routes } : {}),
        resolveRoute: threadId => this.prompts.resolveThreadRoute(threadId),
        defaultBackend: () => this.prompts.resolveDefaultBackend(),
        titleBackend: () => this.prompts.resolveTitleBackend(),
      });
    }
    if (this.executionRouter.routeKeys().length === 0) {
      throw new Error('At least one execution backend must be registered');
    }

    const reportProblem = (scope: string, error: unknown) => this.problem(scope, error);
    const lifecycle: RuntimeLifecycle = {
      isRunning: () => this.running,
      isStarted: () => this.started,
      isStopping: () => this.stopping,
    };
    const wakeup: ActorWakeup = {
      advance: actorId => this.lanes.run(actorId, () => this.reconciler.advance(actorId)),
      flush: actorId => this.lanes.run(actorId, () => this.outbox.flush(this.store.actors.task(actorId))),
      retireGroup: (actorId, chatId) => this.lanes.run(actorId, async () => {
        const current = this.store.actors.task(actorId);
        if (current.chatId === chatId) this.groups.retire(current);
      }),
    };

    this.execution = new LiveExecution(this.executionRouter, 8192, this.store);
    this.groups = new GroupManager(this.store, ports.feishu);
    this.projects = new ProjectCommandService(config, this.store, {
      verifyGroup: taskId => this.groups.verify(taskId),
    });
    this.prompts = new PromptAssembler(config, this.store, this.executionRouter, this.projects, reportProblem);
    this.outbox = new OutboxDispatcher(
      this.store, ports.feishu, this.groups, this.prompts, reportProblem,
    );
    this.interrupts = new InterruptManager(
      config, this.store, ports.feishu, this.executionRouter, this.projects, this.groups, this.prompts, this.outbox, lifecycle, wakeup, reportProblem,
    );
    this.mailbox = new MailboxDriver(
      config, this.store, ports.feishu, this.executionRouter, this.projects, this.groups, this.prompts, this.outbox, this.lanes, lifecycle,
      ports.remoteFiles,
    );
    this.migrator = new ExecutionMigrator(config, this.store, this.executionRouter, this.projects, this.lanes, lifecycle);
    this.watchdog = new ControlPlaneWatchdog(
      config, this.store, this.executionRouter, this.projects, this.outbox, this.lanes, lifecycle, reportProblem,
      {
        ...(options?.now ? { now: options.now } : {}),
        onWorkerInterrupted: taskId => this.reconciler.onWorkerSlotReleased(taskId),
      },
    );
    this.reconciler = new ActorReconciler(
      config, this.store, ports.feishu, this.executionRouter, this.projects,
      this.groups, this.prompts, this.outbox, this.interrupts, this.mailbox, this.lanes, lifecycle, reportProblem,
      () => this.watchdog.check(),
      taskId => this.watchdog.clearActor(taskId),
    );
    this.workerSlots = {
      revision: () => this.reconciler.workerSlotRevision(),
      queuedFor: taskId => this.reconciler.workerSlotQueuedFor(taskId),
      snapshot: () => this.reconciler.workerSlotStatus(),
    };
    this.heartbeatSource = {
      current: () => this.latestHeartbeat,
      businessMutationVersion: () => this.store.businessMutationVersion(),
    };
    this.projects.bindRuntimeSignals({
      watchdog: this.watchdog,
      workerSlots: this.workerSlots,
    });
    this.workbench = new WorkbenchCommandService(
      config,
      this.store,
      this.executionRouter,
      this.interrupts,
      this.reconciler,
      this.lanes,
      lifecycle,
      wakeup,
      (taskId, call, options) => this.projectCall(taskId, call, undefined, undefined, undefined, options),
      reportProblem,
    );
    this.githubIngress = new GitHubIngress(
      config,
      this.store,
      ports.github,
      this.projects,
      reportProblem,
      options
        ? {
            ...(options.onFilteredGitHubComment ? { onFilteredComment: options.onFilteredGitHubComment } : {}),
            ...(options.now ? { now: options.now } : {}),
            ...(options.watchErrorRetryMs !== undefined ? { watchErrorRetryMs: options.watchErrorRetryMs } : {}),
          }
        : undefined,
    );
    this.feishuIngress = new FeishuIngress(
      config, this.store, ports.feishu, this.groups, this.outbox, this.interrupts, lifecycle, wakeup, reportProblem,
    );

    this.executionRouter.setObservationResetHandler(() => this.execution.reset());
    this.executionRouter.setEventHandler(event => {
      try {
        const taskId = this.store.actors.taskIdForThread(event.threadId);
        if (!taskId) return;
        const task = this.store.actors.task(taskId);
        const route = task.threadBackend ? this.prompts.threadRoute(task) : this.prompts.resolveThreadRoute(event.threadId);
        const isReconciledReplay = Boolean(event.turnId?.startsWith('reconciled:'));
        const isHostToolMirror = !event.itemId?.startsWith('host-tool:')
          && (event.kind === 'tool_start' || event.kind === 'tool_end')
          && extractHostToolMirrorName(event.text) !== null;
        if (isHostToolMirror) {
          if (!isReconciledReplay) {
            try { this.watchdog.recordEvent(taskId, event); }
            catch (error) { this.problem('watchdog:' + taskId, error); }
          }
          return;
        }
        let effectiveEvent = event;
        try { effectiveEvent = this.store.actors.recordExecutionEvent(taskId, route, event); }
        catch (error) { this.problem('execution-event:' + taskId, error); }
        if (!isReconciledReplay) {
          try { this.watchdog.recordEvent(taskId, effectiveEvent); }
          catch (error) { this.problem('watchdog:' + taskId, error); }
        }
        this.execution.publish(taskId, effectiveEvent);
        if (event.kind === 'turn_end' && !this.stopping && (this.running || !this.started)
          && (this.store.mailbox.hasInputs(taskId, { statuses: ['pending'] })
            || this.reconciler.needsTurnEndAdvance(taskId)
            || this.reconciler.needsSlotReleaseAdvance(taskId, route.node))) {
          void this.lanes.run(taskId, () => this.reconciler.advance(taskId)).catch(error => this.problem(taskId, error));
        }
      } catch (error) { this.problem('debug:' + event.threadId, error); }
    });
    this.executionRouter.setProjectHandler(async request => {
      const task = this.store.actors.taskForThread(request.threadId);
      if (!task) throw new Error('Project action requires an active task');
      return this.projectCall(
        task.id,
        request.call,
        () => this.reconciler.assertActiveTask(task.id, request),
        request,
        request.callId,
      );
    });
  }

  private problem(scope: string, error: unknown): void {
    this.store.diagnostic(scope, errorMessage(error));
  }

  private heartbeat(status: 'running' | 'stopped'): void {
    const now = Date.now();
    const startedAt = status === 'running'
      ? (this.latestHeartbeat?.status === 'running' ? this.latestHeartbeat.startedAt : now)
      : (this.latestHeartbeat?.startedAt ?? now);
    this.latestHeartbeat = {
      pid: process.pid,
      status,
      intervalMs: this.config.executionPollMs,
      startedAt,
      lastSeenAt: now,
    };
    const persistIntervalMs = Math.max(this.config.executionPollMs, 10_000);
    if (status !== this.lastPersistedHeartbeatStatus || now - this.lastPersistedHeartbeatAt >= persistIntervalMs) {
      this.store.saveHeartbeat(status, this.config.executionPollMs);
      this.lastPersistedHeartbeatAt = now;
      this.lastPersistedHeartbeatStatus = status;
    }
  }

  tasks(): Task[] {
    return this.store.actors.tasks();
  }

  githubNoiseFilterStats(): GitHubNoiseFilterStats {
    return this.githubIngress.noiseFilterStats();
  }

  workerSlotStatus(): WorkerSlotPoolSnapshot {
    return this.reconciler.workerSlotStatus();
  }

  private resolveHostToolRoute(taskId: string, threadId: string): ExecutionRoute {
    const task = this.store.actors.findTask(taskId);
    if (task?.threadBackend) {
      try {
        return this.prompts.threadRoute(task);
      } catch {}
    }
    try {
      return this.prompts.resolveThreadRoute(threadId);
    } catch {}
    if (task) {
      try {
        return this.prompts.executionRoute(task);
      } catch {}
    }
    return { backend: this.prompts.resolveDefaultBackend(), node: DEFAULT_EXECUTION_NODE };
  }

  private recordHostToolEvent(
    taskId: string,
    identity: TurnIdentity,
    call: ProjectToolCallInput,
    callId: string | undefined,
    outcome: { ok: true; result: unknown } | { ok: false; error: unknown },
  ): void {
    try {
      const argsObj = call.arguments as Record<string, unknown>;
      const action = typeof argsObj.action === 'string' ? argsObj.action : null;
      const reqId = typeof argsObj.requestId === 'string' ? argsObj.requestId : undefined;
      const label = `${call.tool}${action ? `.${action}` : ''} · ${outcome.ok ? 'completed' : 'failed'}`;
      const text = serializeHostToolTrace(
        outcome.ok
          ? {
              ok: true,
              tool: call.tool,
              ...(action ? { action } : {}),
              args: compactTraceValue(call.arguments),
              result: compactTraceValue(outcome.result),
            }
          : {
              ok: false,
              tool: call.tool,
              ...(action ? { action } : {}),
              args: compactTraceValue(call.arguments),
              error: errorMessage(outcome.error).slice(0, 1_000),
            },
      );
      const event: ExecutionEvent = {
        threadId: identity.threadId,
        turnId: identity.turnId ?? null,
        itemId: `host-tool:${callId ?? reqId ?? randomUUID()}`,
        kind: 'tool_end',
        label,
        text,
        createdAt: Date.now(),
      };
      const route = this.resolveHostToolRoute(taskId, identity.threadId);
      const effectiveEvent = this.store.actors.recordExecutionEvent(taskId, route, event);
      try { this.watchdog.recordEvent(taskId, effectiveEvent); }
      catch (watchdogError) { this.problem('watchdog:' + taskId, watchdogError); }
      this.execution.publish(taskId, effectiveEvent);
    } catch (recordError) {
      this.problem('host-tool-event:' + taskId, recordError);
    }
  }

  private schedulePostCallWakeups(taskId: string, call: ProjectToolCallInput, result: unknown): void {
    const advanceTargets = new Set<string>();
    const flushTargets = new Set<string>();
    const resultRecord = result && typeof result === 'object' ? (result as Record<string, unknown>) : null;

    switch (call.tool) {
      case 'send_agent_message': {
        advanceTargets.add(call.arguments.taskId);
        break;
      }
      case 'send_group_message': {
        flushTargets.add(taskId);
        break;
      }
      case 'manage_decision': {
        if (call.arguments.action === 'request') {
          flushTargets.add(taskId);
        }
        break;
      }
      case 'manage_worker': {
        if (call.arguments.action === 'dispatch') {
          if (typeof resultRecord?.taskId === 'string') {
            advanceTargets.add(resultRecord.taskId);
          }
          if (typeof resultRecord?.supersededWorkerId === 'string') {
            advanceTargets.add(resultRecord.supersededWorkerId);
          }
        } else if (call.arguments.action === 'update_queued') {
          this.reconciler.onQueuedWorkerUpdated(call.arguments.workerTaskId, {
            ...(call.arguments.hold !== undefined ? { hold: call.arguments.hold } : {}),
          });
        } else if (call.arguments.action === 'finish') {
          advanceTargets.add(call.arguments.workerTaskId);
          if (call.arguments.closeTask) {
            const bt = resultRecord?.businessTask as { workerTaskIds?: unknown } | undefined;
            if (Array.isArray(bt?.workerTaskIds)) {
              for (const workerId of bt.workerTaskIds) {
                if (typeof workerId === 'string') advanceTargets.add(workerId);
              }
            }
            if (Array.isArray(resultRecord?.unblockedTaskIds) && resultRecord.unblockedTaskIds.length > 0) {
              advanceTargets.add(taskId);
            }
          }
        } else if (call.arguments.action === 'reopen') {
          advanceTargets.add(call.arguments.workerTaskId);
        }
        break;
      }
      case 'manage_business_task': {
        if (call.arguments.action === 'close') {
          const bt = resultRecord?.businessTask as { workerTaskIds?: unknown } | undefined;
          if (Array.isArray(bt?.workerTaskIds)) {
            for (const workerId of bt.workerTaskIds) {
              if (typeof workerId === 'string') advanceTargets.add(workerId);
            }
          }
          if (Array.isArray(resultRecord?.unblockedTaskIds) && resultRecord.unblockedTaskIds.length > 0) {
            advanceTargets.add(taskId);
          }
        }
        break;
      }
      default:
        break;
    }

    for (const targetId of advanceTargets) {
      void this.lanes.run(targetId, () => this.reconciler.advance(targetId))
        .catch(error => this.problem(targetId, error));
    }
    for (const targetId of flushTargets) {
      void this.lanes.run(targetId, () => this.outbox.flush(this.store.actors.task(targetId)))
        .catch(error => this.problem(targetId, error));
    }
  }

  async projectCall(
    taskId: string,
    call: ProjectToolCallInput,
    assertActive?: () => void,
    identity?: TurnIdentity,
    callId?: string,
    options?: ProjectCallOptions,
  ): Promise<unknown> {
    if (this.stopping) throw new Error('Runtime is stopping');
    try {
      const result = await this.projects.call(taskId, call, assertActive, identity, options);
      if (identity?.threadId) {
        this.recordHostToolEvent(taskId, identity, call, callId, { ok: true, result });
      }
      this.schedulePostCallWakeups(taskId, call, result);
      return result;
    } catch (error) {
      if (identity?.threadId) {
        this.recordHostToolEvent(taskId, identity, call, callId, { ok: false, error });
      }
      throw error;
    }
  }

  async collect(): Promise<void> {
    await this.githubIngress.collect();
    if (this.running) await this.feishuIngress.backfill();
  }

  async tick(): Promise<void> {
    if (this.stopping) return;
    if (this.running) this.heartbeat('running');
    await this.reconciler.tick();
  }

  async recover(): Promise<void> {
    await this.reconciler.recover();
    await this.feishuIngress.backfill();
  }

  async receive(message: IncomingMessage): Promise<void> {
    await this.feishuIngress.receive(message);
  }

  async approve(action: ApprovalAction): Promise<void> {
    await this.interrupts.approve(action);
  }

  async control(taskId: string, action: ControlAction): Promise<void> {
    await this.reconciler.control(taskId, action);
  }

  async retryAttachment(taskId: string, inputId: string): Promise<void> {
    await this.mailbox.retryAttachment(taskId, inputId, targetId => this.reconciler.advance(targetId));
  }

  async migrateExecution(input: MigrateExecutionInput): Promise<MigrateExecutionReceipt> {
    return this.migrator.migrateExecution(input);
  }

  async refreshPrompts(): Promise<void> {
    await this.prompts.prime();
  }

  async onConfigReload(): Promise<void> {
    await this.refreshPrompts();
    await this.reconciler.onConfigReload();
  }

  start(): Promise<void> {
    if (this.stopping) return Promise.reject(new Error('Agent Loop is closing'));
    this.starting ??= this.startService();
    return this.starting;
  }

  private async startService(): Promise<void> {
    if (this.running) return;
    this.started = true;
    await this.feishuIngress.start();
    if (this.stopping) return;
    await this.projects.ensure();
    await this.prompts.prime();
    await this.recover();
    if (this.stopping) return;
    this.running = true;
    this.heartbeat('running');
    this.timers.push(setInterval(() => { void this.collect().catch(error => this.problem('collection', error)); }, this.config.pollIntervalMs));
    this.timers.push(setInterval(() => { void this.tick().catch(error => this.problem('tick', error)); }, this.config.executionPollMs));
    await this.collect();
    await this.tick();
  }

  close(): Promise<void> {
    this.closing ??= this.closeService();
    return this.closing;
  }

  private async closeService(): Promise<void> {
    this.stopping = true;
    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    await this.starting?.catch(() => undefined);
    await this.ports.feishu.close();
    await this.githubIngress.close();
    await this.reconciler.drainSweeps();
    await this.watchdog.drain();
    await this.lanes.drain();
    await this.projects.close();
    await this.executionRouter.close();
    if (this.started) this.heartbeat('stopped');
    this.store.close();
  }
}
