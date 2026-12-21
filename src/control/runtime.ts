import type { Config } from '../config.js';
import { errorMessage, type ApprovalAction, type IncomingMessage, type Task, type WorkerSlotStatusSource } from '../domain.js';
import type { ExecutionBackend } from '../execution.js';
import type { ExecutionPort, FeishuPort, GitHubPort, RemoteFilesPort, TurnIdentity } from '../ports.js';
import { ExecutionRouter } from '../adapters/execution-router.js';
import { ControlPlaneStore } from '../storage/index.js';
import type { ProjectAction, ProjectToolCall } from '../tools.js';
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
import { ProjectCommandService } from './project-commands.js';
import { PromptAssembler } from './prompt-assembler.js';
import { ActorReconciler, type ControlAction } from './reconciler.js';
import { ControlPlaneWatchdog } from './watchdog.js';
import type { WorkerRouteSlotSnapshot } from './worker-slots.js';
import { WorkbenchCommandService } from './workbench-commands.js';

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
  onFilteredGitHubComment?: (entry: GitHubFilteredCommentAuditEntry) => void;
}

export class ControlPlaneRuntime {
  readonly store: ControlPlaneStore;
  readonly executionRouter: ExecutionRouter;
  readonly execution: LiveExecution;
  readonly projects: ProjectCommandService;
  readonly watchdog: ControlPlaneWatchdog;
  readonly workerSlots: WorkerSlotStatusSource;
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
    this.workbench = new WorkbenchCommandService(
      config,
      this.store,
      this.executionRouter,
      this.interrupts,
      this.reconciler,
      this.lanes,
      lifecycle,
      wakeup,
      (taskId, call) => this.projectCall(taskId, call),
      reportProblem,
    );
    this.githubIngress = new GitHubIngress(
      config,
      this.store,
      ports.github,
      this.projects,
      reportProblem,
      options?.onFilteredGitHubComment ? { onFilteredComment: options.onFilteredGitHubComment } : undefined,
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
            || this.reconciler.needsSlotReleaseAdvance(taskId, route))) {
          void this.lanes.run(taskId, () => this.reconciler.advance(taskId)).catch(error => this.problem(taskId, error));
        }
      } catch (error) { this.problem('debug:' + event.threadId, error); }
    });
    this.executionRouter.setProjectHandler(async request => {
      const task = this.store.actors.taskForThread(request.threadId);
      if (!task) throw new Error('Project action requires an active task');
      return this.projectCall(task.id, request.call, () => this.reconciler.assertActiveTask(task.id, request), request);
    });
  }

  private problem(scope: string, error: unknown): void {
    this.store.diagnostic(scope, errorMessage(error));
  }

  private heartbeat(status: 'running' | 'stopped'): void {
    this.store.saveHeartbeat(status, this.config.executionPollMs);
  }

  tasks(): Task[] {
    return this.store.actors.tasks();
  }

  githubNoiseFilterStats(): GitHubNoiseFilterStats {
    return this.githubIngress.noiseFilterStats();
  }

  workerSlotStatus(): WorkerRouteSlotSnapshot[] {
    return this.reconciler.workerSlotStatus();
  }

  async projectAction(taskId: string, action: ProjectAction, assertActive?: () => void, identity?: TurnIdentity): Promise<unknown> {
    return this.projectCall(taskId, { tool: 'project_action', arguments: action }, assertActive, identity);
  }

  async projectCall(taskId: string, call: ProjectToolCall, assertActive?: () => void, identity?: TurnIdentity): Promise<unknown> {
    if (this.stopping) throw new Error('Runtime is stopping');
    const result = await this.projects.call(taskId, call, assertActive, identity);
    if (call.tool === 'send_agent_message') {
      void this.lanes.run(call.arguments.taskId, () => this.reconciler.advance(call.arguments.taskId))
        .catch(error => this.problem(call.arguments.taskId, error));
    } else if (call.tool === 'send_group_message') {
      void this.lanes.run(taskId, () => this.outbox.flush(this.store.actors.task(taskId)))
        .catch(error => this.problem(taskId, error));
    } else if (call.tool === 'project_action' && call.arguments.action === 'request_decision') {
      void this.lanes.run(taskId, () => this.outbox.flush(this.store.actors.task(taskId)))
        .catch(error => this.problem(taskId, error));
    } else if (call.tool === 'project_action' && call.arguments.action === 'complete_task') {
      const targetId = call.arguments.taskId;
      void this.lanes.run(targetId, () => this.reconciler.advance(targetId))
        .catch(error => this.problem(targetId, error));
    } else if (call.tool === 'project_action'
      && call.arguments.action === 'set_business_task_lifecycle'
      && call.arguments.lifecycle.kind === 'historical') {
      const member = this.store.actors.membership(taskId);
      if (member) {
        const businessTask = this.store.projects.getBusinessTask(member.projectId, call.arguments.businessTaskId);
        for (const workerId of businessTask.workerTaskIds) {
          void this.lanes.run(workerId, () => this.reconciler.advance(workerId))
            .catch(error => this.problem(workerId, error));
        }
      }
    }
    return result;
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
    this.reconciler.scheduleQueuedWorkers();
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
