import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isQuietStatusChat, type Config } from '../config.js';
import {
  businessTaskIdSchema,
  currentCycleWorkerIds,
  DEFAULT_DELIVERY_POLICY,
  DeliveryActionConflictError,
  errorMessage,
  evaluateBusinessDeliveryEligibility,
  formatDeliveryPolicyGuidance,
  resolveBusinessTargetRepositories,
  resolveRepoPrQuotaRule,
  SteerDeferredError,
  TurnChangedError,
  type ApprovalAction,
  type BusinessTask,
  type DeliveryEligibilityWorkerInput,
  type DeliveryPolicy,
  type GracefulShutdownOptions,
  type GracefulShutdownReceipt,
  type IncomingMessage,
  type RuntimeLifecyclePhase,
  type RuntimeLifecycleSnapshot,
  type ShutdownIntent,
  type ShutdownMode,
  type Task,
} from '../domain.js';
import {
  allowedReasoningEfforts,
  InvalidExecutionProfileError,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  validateExecutionProfileForBackend,
  type ExecutionBackend,
} from '../execution.js';
import {
  ActorCommandError,
  type CommandPort,
  type DecisionChannelAdapter,
  type ExecutionPort,
  type FeishuDecisionCallbackAction,
  type FeishuDecisionCallbackResponse,
  type FeishuPort,
  type GitHubAssignee,
  type GitHubPort,
  type RemoteFilesPort,
  type TurnIdentity,
} from '../ports.js';
import { ExecutionRouter } from '../adapters/execution-router.js';
import { ControlPlaneStore } from '../storage/index.js';
import { sanitizeSecretText } from '../security.js';
import type { ProjectAction, ProjectToolCall } from '../tools.js';
import type { ExecutionEvent } from '../execution-events.js';
import { LiveExecution } from '../dashboard/live-execution.js';
import { ProjectDashboardReader } from '../dashboard/reader.js';
import { FeishuIngress } from '../ingress/feishu-ingress.js';
import { GitHubIngress, type GitHubFilteredCommentAuditEntry, type GitHubNoiseFilterStats } from '../ingress/github-ingress.js';
import { ControlPlaneWatchdog } from './watchdog.js';
import type { WorkerRouteSlotSnapshot } from './worker-slots.js';
import { DecisionManager } from './decision-manager.js';
import { ExecutionMigrator, type MigrateExecutionInput, type MigrateExecutionReceipt } from './execution-migrator.js';
import { FeishuDecisionChannel } from './feishu-decision-channel.js';
import { GroupManager, groupGeneration } from './group-manager.js';
import { InterruptManager } from './interrupt-manager.js';
import { KeyedLaneQueue, type ActorWakeup, type RuntimeLifecycle } from './lanes.js';
import { MailboxDriver } from './mailbox-driver.js';
import { OutboxDispatcher } from './outbox-dispatcher.js';
import {
  PLANNED_RESTART_TTL_MS,
  PlannedRestartStore,
  type PlannedRestartActorEntry,
} from './planned-restart.js';
import { ProjectCommandService } from './project-commands.js';
import { PromptAssembler } from './prompt-assembler.js';
import { ActorReconciler, type ControlAction } from './reconciler.js';
import { ProjectStatusSurfaceReconciler } from './status-surface-reconciler.js';
import { SideThreadManager } from './side-thread-manager.js';
import { ConsecutiveToolFailureGuard } from './tool-failure-guard.js';

export interface ControlPlanePorts {
  github: GitHubPort;
  feishu: FeishuPort;
  codex?: ExecutionPort;
  agy?: ExecutionPort;
  execution?: ExecutionRouter;
  backends?: Partial<Record<ExecutionBackend, ExecutionPort>>;
  routes?: Readonly<Record<string, ExecutionPort>>;
  remoteFiles?: RemoteFilesPort;
  onFilteredGitHubComment?: (entry: GitHubFilteredCommentAuditEntry) => void;
}

function shouldMirrorChannelToFeishu(channel: string): boolean {
  return channel !== 'feishu' && channel !== 'feishu_card' && channel !== 'system' && channel !== 'policy_reload';
}

function formatUserMirrorText(channel: string, text: string): string {
  const label = channel === 'local_web'
    ? '本机看板'
    : channel === 'mobile_app'
      ? '手机端'
      : (sanitizeSecretText(channel.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()) || '控制面');
  const safeText = sanitizeSecretText(text);
  return /[\r\n]/.test(safeText) ? `【来自${label}】\n${safeText}` : `【来自${label}】${safeText}`;
}

export class ControlPlaneRuntime {
  readonly store: ControlPlaneStore;
  readonly executionRouter: ExecutionRouter;
  readonly execution: LiveExecution;
  readonly projects: ProjectCommandService;
  readonly decisions: DecisionManager;
  readonly watchdog: ControlPlaneWatchdog;
  readonly toolFailureGuard = new ConsecutiveToolFailureGuard();
  readonly lanes = new KeyedLaneQueue();
  readonly statusSurface: ProjectStatusSurfaceReconciler;
  readonly plannedRestart: PlannedRestartStore;
  private readonly groups: GroupManager;
  private readonly prompts: PromptAssembler;
  private readonly outbox: OutboxDispatcher;
  private readonly interrupts: InterruptManager;
  private readonly mailbox: MailboxDriver;
  private readonly migrator: ExecutionMigrator;
  private readonly reconciler: ActorReconciler;
  private readonly githubAssigneeCache = new Map<string, { at: number; assignees: GitHubAssignee[] }>();
  private readonly githubIngress: GitHubIngress;
  private readonly feishuIngress: FeishuIngress;
  private readonly sideThreads: SideThreadManager;
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private readonly titleAbort = new AbortController();
  private readonly turnSettledListeners = new Set<(taskId: string) => void>();
  private phase: RuntimeLifecyclePhase = 'starting';
  private running = false;
  private started = false;
  private stopping = false;
  private starting: Promise<void> | null = null;
  private closing: Promise<void> | null = null;
  private shutdownRequest: {
    intent: ShutdownIntent;
    mode: ShutdownMode;
    requestedAt: number;
    restartId: string | null;
    reason: string | null;
  } | null = null;
  private shutdownPromise: Promise<GracefulShutdownReceipt> | null = null;
  private shutdownReceipt: GracefulShutdownReceipt | null = null;

  constructor(
    readonly config: Config,
    readonly ports: ControlPlanePorts,
    store?: ControlPlaneStore,
    options?: {
      now?: () => number;
      onFilteredGitHubComment?: (entry: GitHubFilteredCommentAuditEntry) => void;
    },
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
    this.plannedRestart = new PlannedRestartStore(config.dataDir, note => this.problem('planned-restart', note));
    const lifecycle: RuntimeLifecycle = {
      isRunning: () => this.running,
      isStarted: () => this.started,
      isStopping: () => this.stopping,
      isDraining: () => this.isDraining(),
    };
    const wakeup: ActorWakeup = {
      advance: actorId => this.lanes.run(actorId, () => this.reconciler.advance(actorId)),
      flush: actorId => this.lanes.run(actorId, () => this.outbox.flush(this.store.actors.task(actorId))),
      retireGroup: (actorId, chatId) => this.lanes.run(actorId, async () => {
        const current = this.store.actors.task(actorId);
        if (current.chatId === chatId) this.groups.retire(current);
      }),
    };

    this.execution = new LiveExecution(this.executionRouter, 4096, this.store);
    this.store.onActorMessage(taskId => {
      if (this.stopping) return;
      const member = this.store.actors.membership(taskId);
      this.execution.publishControlEvent({
        kind: 'message_queued',
        projectId: member?.projectId ?? '',
        taskId,
      });
    });
    this.groups = new GroupManager(
      this.store,
      ports.feishu,
      task => this.prompts.groupTitle(task, () => this.stopping, this.titleAbort.signal),
    );
    this.projects = new ProjectCommandService(config, this.store, {
      openGroup: taskId => this.reconciler.openGroup(taskId),
      verifyGroup: taskId => this.groups.verify(taskId),
      requestDecision: input => this.decisions.requestDecision(input),
      cancelDecision: input => this.decisions.cancelDecision(input),
      supportsMidTurnSteer: taskId => {
        const target = this.store.actors.findTask(taskId);
        if (target?.threadId) return this.executionRouter.capabilitiesForThread(target.threadId).supportsMidTurnSteer;
        const profile = this.projects.executionProfile(taskId);
        if (profile && isSupportedExecutionBackend(profile.backend) && this.executionRouter.hasBackend(profile.backend, profile.node)) {
          return this.executionRouter.capabilitiesFor(profile.backend, profile.node).supportsMidTurnSteer;
        }
        return false;
      },
      defersSteerDuringNativeRequest: taskId => {
        const target = this.store.actors.findTask(taskId);
        if (target?.threadId) return Boolean(this.executionRouter.capabilitiesForThread(target.threadId).defersSteerDuringNativeRequest);
        const profile = this.projects.executionProfile(taskId);
        if (profile && isSupportedExecutionBackend(profile.backend) && this.executionRouter.hasBackend(profile.backend, profile.node)) {
          return Boolean(this.executionRouter.capabilitiesFor(profile.backend, profile.node).defersSteerDuringNativeRequest);
        }
        return false;
      },
      interruptActiveTurn: (taskId, options) => this.reconciler.interruptActiveTurn(taskId, options),
    });
    this.decisions = new DecisionManager({
      store: this.store,
      wakeup,
      lifecycle,
      trustPolicy: projectId => this.projects.projectConfig(projectId)?.trust,
      statusSurface: {
        schedule: (projectId, options) => this.statusSurface.schedule(projectId, options),
      },
      publishControlEvent: event => this.execution.publishControlEvent(event),
      reportProblem,
    });
    this.decisions.registerChannel(new FeishuDecisionChannel(config, this.store, ports.feishu));
    this.prompts = new PromptAssembler(config, this.store, this.executionRouter, this.projects, reportProblem);
    this.outbox = new OutboxDispatcher(
      this.store, ports.feishu, this.groups, this.prompts, this.lanes, lifecycle, reportProblem,
      chatId => isQuietStatusChat(config.feishu, chatId),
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
      config,
      this.store,
      this.executionRouter,
      this.projects,
      this.outbox,
      this.lanes,
      lifecycle,
      reportProblem,
      {
        ...(options?.now ? { now: options.now } : {}),
        onWorkerInterrupted: taskId => this.reconciler.onWorkerSlotReleased(taskId),
      },
    );
    this.reconciler = new ActorReconciler(
      config, this.store, ports.feishu, this.executionRouter, this.projects,
      this.groups, this.prompts, this.outbox, this.interrupts, this.mailbox, this.lanes, lifecycle, reportProblem,
      this.plannedRestart,
      () => this.watchdog.check(),
    );
    const onFilteredComment = options?.onFilteredGitHubComment ?? ports.onFilteredGitHubComment;
    this.githubIngress = new GitHubIngress(
      config,
      this.store,
      ports.github,
      this.projects,
      reportProblem,
      options?.now,
      onFilteredComment ? { onFilteredComment } : undefined,
    );
    this.feishuIngress = new FeishuIngress(
      config,
      this.store,
      ports.feishu,
      this.groups,
      this.outbox,
      this.interrupts,
      lifecycle,
      wakeup,
      reportProblem,
      action => this.handleFeishuDecisionAction(action),
    );
    const dashboardReader = new ProjectDashboardReader(
      this.store,
      this.execution,
      this.config.dataDir,
      this.watchdog,
      () => this.config.execution.coordinator,
    );
    this.statusSurface = new ProjectStatusSurfaceReconciler({
      config: this.config,
      store: this.store,
      feishu: ports.feishu,
      reader: dashboardReader,
      retireGroup: (actorId, chatId) => wakeup.retireGroup(actorId, chatId),
      isStopping: () => this.stopping,
      reportProblem,
    });
    this.sideThreads = new SideThreadManager({
      config: this.config,
      store: this.store,
      projects: this.projects,
      executionRouter: this.executionRouter,
      publishControlEvent: event => this.execution.publishControlEvent(event),
      isStopping: () => this.stopping,
    });

    this.executionRouter.setObservationResetHandler(() => this.execution.reset());
    this.executionRouter.setEventHandler(event => {
      try {
        const taskId = this.store.actors.taskIdForThread(event.threadId);
        if (!taskId) {
          this.sideThreads.onExecutionEvent(event);
          return;
        }
        const task = this.store.actors.task(taskId);
        const route = task.threadBackend ? this.prompts.threadRoute(task) : this.prompts.resolveThreadRoute(event.threadId);
        let effectiveEvent = event;
        try { effectiveEvent = this.store.actors.recordExecutionEvent(taskId, route, event); }
        catch (error) { this.problem('execution-event:' + taskId, error); }
        this.execution.publish(taskId, effectiveEvent);
        this.watchdog.recordEvent(taskId, effectiveEvent);
        this.handleToolFailureGuard(task, effectiveEvent);
        this.outbox.onWorkerEvent(taskId, event, threadId => this.reconciler.inspect(threadId));
        if (event.kind === 'turn_start' || event.kind === 'turn_end' || event.kind === 'tool_start' || event.kind === 'agent_message' || event.kind === 'error') {
          const member = this.store.actors.membership(taskId);
          if (member) this.statusSurface.schedule(member.projectId, { urgent: event.kind === 'error' });
        }
        if (event.kind === 'turn_end' || event.kind === 'error') {
          for (const listener of this.turnSettledListeners) listener(taskId);
        }
        if (event.kind === 'turn_end' && !this.stopping && (this.running || !this.started || this.isDraining())
          && (this.store.mailbox.hasInputs(taskId, { statuses: ['pending'] })
            || this.reconciler.needsTurnEndAdvance(taskId)
            || this.reconciler.needsSlotReleaseAdvance(taskId, route)
            || this.isDraining())) {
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

  private handleToolFailureGuard(task: Task, event: ExecutionEvent): void {
    const member = this.store.actors.membership(task.id);
    if (!member || member.role !== 'worker') return;
    const alert = this.toolFailureGuard.recordEvent(task.id, event);
    if (!alert) return;

    const snippetPart = alert.lastSnippet ? `（最近调用：${alert.lastSnippet}）` : '';
    const statusText = alert.level === 'hard'
      ? `工具「${alert.bucket}」本轮已连续失败 ${alert.consecutiveFailures} 次（硬止损阈值 ${alert.threshold}）${snippetPart}，已自动通知协调者介入评估。`
      : `工具「${alert.bucket}」本轮已连续失败 ${alert.consecutiveFailures} 次（软提醒阈值 ${alert.threshold}）${snippetPart}，建议暂停原地试错并结合日志与源码做一次根因复盘。`;

    this.store.diagnostic(`tool-failure-guard:${task.id}`, statusText);
    this.execution.publish(task.id, {
      threadId: event.threadId,
      turnId: event.turnId,
      itemId: `tool-failure-guard:${alert.bucket}:${alert.level}`,
      kind: 'turn_status',
      label: alert.level === 'hard' ? '连续工具失败硬止损告警' : '连续工具失败复盘提醒',
      text: statusText,
      createdAt: Date.now(),
    });

    if (alert.level === 'hard') {
      const eventKey = `tool-failure-guard:${task.id}:${alert.turnId}:${alert.bucket}:hard`;
      const coordinatorNotice = [
        `[控制平面自动止损告警] Worker ${task.id} 的工具「${alert.bucket}」在本轮已连续失败 ${alert.consecutiveFailures} 次（硬阈值 ${alert.threshold}）。`,
        alert.lastSnippet ? `最近一次失败调用：${alert.lastSnippet}` : '',
        '建议：先检查该 Worker 实时轨迹与日志，必要时通过轮中热插话纠偏、排查环境/前置阻塞，或终止原地空转并发起人工决策。',
      ].filter(Boolean).join('\n');
      this.projects.event(member.projectId, eventKey, coordinatorNotice, task.id, 'tool_failure_guard');
      return;
    }

    if (this.stopping || this.isDraining()) return;
    const threadId = task.threadId;
    if (!threadId) return;
    const capabilities = this.executionRouter.capabilitiesForThread(threadId);
    if (!capabilities.supportsMidTurnSteer) return;
    if (capabilities.defersSteerDuringNativeRequest && task.requests.some(request => request.isBlocking)) return;

    const steerText = [
      `[控制平面自动复盘提醒] 监测到你的「${alert.bucket}」工具在本轮已连续失败 ${alert.consecutiveFailures} 次${snippetPart}。`,
      '请先暂停重复微调盲跑，结合完整日志、报错与源码定位真实根因（区分产品缺陷、环境状态与脚本假设），确认方案后再执行下一次验证；若确系外部阻塞无法自行突破，请整理证据写入产物并向协调者汇报。',
    ].join('\n');
    const deliveryId = `tool-failure-guard:${task.id}:${alert.turnId}:${alert.bucket}:soft`;
    void this.lanes.run(task.id, async () => {
      if (this.stopping || this.isDraining()) return;
      const latest = this.store.actors.findTask(task.id);
      if (!latest || latest.status !== 'running' || !latest.threadId || !latest.turnId) return;
      if (latest.turnId !== alert.turnId) return;
      const latestCaps = this.executionRouter.capabilitiesForThread(latest.threadId);
      if (!latestCaps.supportsMidTurnSteer) return;
      if (latestCaps.defersSteerDuringNativeRequest && latest.requests.some(request => request.isBlocking)) return;
      try {
        await this.executionRouter.steer({
          threadId: latest.threadId,
          turnId: latest.turnId,
          input: [{ kind: 'text', text: steerText }],
          deliveryId,
        });
      } catch (error) {
        if (error instanceof SteerDeferredError || error instanceof TurnChangedError) return;
        this.problem(`tool-failure-guard-steer:${task.id}`, error);
      }
    }).catch(error => this.problem(`tool-failure-guard-lane:${task.id}`, error));
  }

  private scheduleStatusSurfaceForTask(taskId: string, urgent = false): void {
    const member = this.store.actors.membership(taskId);
    if (member) this.statusSurface.schedule(member.projectId, { urgent });
  }

  private heartbeat(status: 'running' | 'stopped'): void {
    this.store.saveHeartbeat(status, this.config.executionPollMs);
  }

  tasks(): Task[] {
    return this.store.actors.tasks();
  }

  registerDecisionChannel(adapter: DecisionChannelAdapter): void {
    this.decisions.registerChannel(adapter);
  }

  private async handleFeishuDecisionAction(action: FeishuDecisionCallbackAction): Promise<FeishuDecisionCallbackResponse> {
    const channelRef = action.messageId ?? action.cardId;
    const result = await this.decisions.resolveDecision({
      decisionId: action.decisionId,
      expectedVersion: action.expectedVersion,
      action: action.action,
      ...(action.optionId !== undefined ? { optionId: action.optionId } : {}),
      ...(action.note !== undefined ? { note: action.note } : {}),
      channel: 'feishu_card',
      actorIdentity: `feishu:${action.senderId}`,
      ...(channelRef ? { channelRef } : {}),
      idempotencyKey: `feishu:${action.decisionId}:v${action.expectedVersion}:${action.action}:${action.messageId ?? ''}`,
    });
    switch (result.outcome) {
      case 'resolved':
        return { toastType: 'success', toastContent: '决定已接收，正在唤醒协调者继续推进' };
      case 'already_resolved':
        return { toastType: 'info', toastContent: '该待办已在其他端处理完毕' };
      case 'stale_version':
        return { toastType: 'warning', toastContent: '该待办已更新至新版，当前卡片已过期' };
      case 'not_found':
        return { toastType: 'error', toastContent: '待办不存在' };
    }
  }

  private isDraining(): boolean {
    return this.phase === 'draining_turns'
      || this.phase === 'draining_critical'
      || this.phase === 'snapshotting'
      || this.phase === 'closing'
      || this.phase === 'stopped';
  }

  private hasUncertainDurableOperations(actorId: string): boolean {
    if (!this.store.isAvailable()) return false;
    return this.store.db.prepare(
      "SELECT 1 FROM durable_operations WHERE actor_id = ? AND status IN ('attempting', 'uncertain') LIMIT 1",
    ).get(actorId) !== undefined;
  }

  private classifyActorsForDrain(): { activeRunningIds: string[]; waitingNativeRequestCount: number } {
    if (this.phase === 'stopped' || !this.store.isAvailable()) {
      return { activeRunningIds: [], waitingNativeRequestCount: 0 };
    }
    const activeRunningIds: string[] = [];
    let waitingNativeRequestCount = 0;
    for (const task of this.store.actors.tasks()) {
      if (this.store.actors.isCompleted(task.id)) continue;
      if (task.status === 'paused' || task.status === 'failed') continue;
      if (task.requests.length > 0) {
        waitingNativeRequestCount++;
        continue;
      }
      if (task.status === 'running' || task.executionStatus === 'running') {
        activeRunningIds.push(task.id);
      }
    }
    return { activeRunningIds, waitingNativeRequestCount };
  }

  lifecycleSnapshot(): RuntimeLifecycleSnapshot {
    const { activeRunningIds, waitingNativeRequestCount } = this.classifyActorsForDrain();
    return {
      pid: process.pid,
      phase: this.phase,
      activeRunningCount: activeRunningIds.length,
      waitingNativeRequestCount,
      shutdown: this.shutdownRequest ? { ...this.shutdownRequest } : null,
    };
  }

  reserveShutdown(options: GracefulShutdownOptions = {}): GracefulShutdownReceipt {
    const { activeRunningIds, waitingNativeRequestCount } = this.classifyActorsForDrain();
    if (this.shutdownReceipt) {
      return { ...this.shutdownReceipt, alreadyStopping: true };
    }
    if (this.shutdownRequest) {
      return {
        accepted: true,
        alreadyStopping: true,
        pid: process.pid,
        intent: this.shutdownRequest.intent,
        mode: this.shutdownRequest.mode,
        phase: this.phase,
        activeRunningCount: activeRunningIds.length,
        waitingNativeRequestCount,
        restartId: this.shutdownRequest.restartId,
      };
    }
    if (this.stopping || this.isDraining()) {
      return {
        accepted: true,
        alreadyStopping: true,
        pid: process.pid,
        intent: options.intent ?? 'stop',
        mode: options.mode ?? 'immediate',
        phase: this.phase,
        activeRunningCount: activeRunningIds.length,
        waitingNativeRequestCount,
        restartId: null,
      };
    }
    const intent = options.intent ?? 'stop';
    const mode = options.mode ?? 'immediate';
    const restartId = intent === 'restart' ? randomUUID() : null;
    this.shutdownRequest = {
      intent,
      mode,
      requestedAt: Date.now(),
      restartId,
      reason: options.reason ?? null,
    };
    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    this.phase = mode === 'drain_turns' ? 'draining_turns' : 'draining_critical';
    return {
      accepted: true,
      alreadyStopping: false,
      pid: process.pid,
      intent,
      mode,
      phase: this.phase,
      activeRunningCount: activeRunningIds.length,
      waitingNativeRequestCount,
      restartId,
    };
  }

  async notifyDeliveryPolicyUpdated(projectId: string, policy: DeliveryPolicy): Promise<boolean> {
    if (this.stopping || this.isDraining()) return false;
    const routing = this.store.projects.routing(projectId);
    if (!routing) {
      this.execution.publishControlEvent({ kind: 'policy_updated', projectId });
      return false;
    }
    const coordinator = this.store.actors.findTask(routing.coordinatorTaskId);
    if (!coordinator) {
      this.execution.publishControlEvent({ kind: 'policy_updated', projectId });
      return false;
    }
    const now = Date.now();
    const mailboxId = `policy-reload:${projectId}:${now}:${randomUUID().slice(0, 8)}`;
    const text = [
      '【项目交付与验证策略热更新】',
      `projectId: ${projectId}`,
      '最新策略已生效，请立即按以下规则调度后续真机验证与 PR 合入（系统指令将自动同步刷新）：',
      formatDeliveryPolicyGuidance(policy),
      `策略配置数据：${JSON.stringify(policy)}`,
    ].join('\n');
    const accepted = this.store.mailbox.receive(
      coordinator.id,
      {
        id: mailboxId,
        chatId: coordinator.chatId ?? '',
        senderId: 'runtime:policy_reload',
        chatType: 'group',
        text,
        attachments: [],
        createdAt: now,
      },
      'source',
      {
        kind: 'agent',
        projectId,
        taskId: coordinator.id,
        eventId: mailboxId,
        category: 'policy_updated',
      },
    );
    this.execution.publishControlEvent({
      kind: 'policy_updated',
      projectId,
      taskId: coordinator.id,
    });
    if (accepted && (this.running || !this.started)) {
      void this.lanes.run(coordinator.id, async () => {
        if (this.stopping) return;
        await this.reconciler.advance(coordinator.id);
      }).catch(error => this.problem(coordinator.id, error));
    }
    this.scheduleStatusSurfaceForTask(coordinator.id);
    return accepted;
  }

  commandPort(): CommandPort {
    return {
      resolveDecision: input => this.decisions.resolveDecision(input),
      resolveNativeApproval: async input => {
        await this.interrupts.approveFromCommand(input);
        this.scheduleStatusSurfaceForTask(input.taskId, true);
      },
      updateBusinessTaskTrust: input => this.decisions.updateBusinessTaskTrust(input),
      sendActorMessage: async input => {
        if (this.stopping || this.isDraining()) throw new Error('Agent Loop is closing');
        const queuedAt = Date.now();
        const messageId = input.idempotencyKey ? `web:${input.idempotencyKey}` : `web:${randomUUID()}`;
        const result = this.store.transaction(() => {
          const task = this.store.actors.findTask(input.taskId);
          if (!task) throw new Error(`Unknown task: ${input.taskId}`);
          const text = input.text.trim();
          if (!text) throw new Error('消息内容不能为空');
          const accepted = this.store.mailbox.receive(task.id, {
            id: messageId,
            chatId: task.chatId ?? '',
            senderId: input.actorIdentity,
            chatType: 'group',
            text,
            attachments: [],
            createdAt: queuedAt,
          }, 'user');
          const mirrored = Boolean(accepted && task.chatId && shouldMirrorChannelToFeishu(input.channel));
          if (mirrored && task.chatId) {
            this.store.outbox.enqueueUserMirror(
              task.id,
              formatUserMirrorText(input.channel, text),
              messageId,
              { chat_id: task.chatId, generation: groupGeneration(this.store, task.id) },
            );
          }
          return { taskId: task.id, accepted, mirrored };
        });
        const targetBeforeInterrupt = this.store.actors.findTask(result.taskId);
        let interrupted: boolean | undefined;
        if (result.accepted && input.interruptCurrentTurn) {
          interrupted = await this.reconciler.interruptActiveTurn(result.taskId, {
            reason: `Operator message interrupt (${input.actorIdentity})`,
          });
        }
        const pendingQueueCount = this.store.mailbox.pendingForActor(result.taskId)
          .filter(item => item.status === 'pending')
          .length;
        const targetCapabilities = targetBeforeInterrupt?.threadId
          ? this.executionRouter.capabilitiesForThread(targetBeforeInterrupt.threadId)
          : null;
        const supportsSteer = targetCapabilities?.supportsMidTurnSteer ?? false;
        const hasBlockingNativeRequest = Boolean(
          targetCapabilities?.defersSteerDuringNativeRequest
          && targetBeforeInterrupt?.requests.some(request => request.isBlocking),
        );
        const queuedBehindRunningTurn = Boolean(
          result.accepted
          && targetBeforeInterrupt?.executionStatus === 'running'
          && (!supportsSteer || hasBlockingNativeRequest)
          && !interrupted,
        );
        if (result.accepted) {
          if (this.running || !this.started) {
            void this.lanes.run(result.taskId, async () => {
              if (this.stopping) return;
              if (result.mirrored) {
                const current = this.store.actors.task(result.taskId);
                if (current.chatId) await this.outbox.flush(current);
              }
              if (this.stopping) return;
              await this.reconciler.advance(result.taskId);
            }).catch(error => this.problem(result.taskId, error));
          }
          this.scheduleStatusSurfaceForTask(result.taskId, true);
        }
        return {
          inputId: messageId,
          taskId: result.taskId,
          accepted: result.accepted,
          queuedAt,
          ...(interrupted !== undefined ? { interrupted } : {}),
          ...(queuedBehindRunningTurn ? { queuedBehindRunningTurn: true } : {}),
          ...(queuedBehindRunningTurn && hasBlockingNativeRequest ? { deferredByNativeRequest: true } : {}),
          ...(pendingQueueCount > 0 ? { pendingQueueCount } : {}),
        };
      },
      controlActor: async input => {
        if (this.stopping || this.isDraining()) {
          throw new ActorCommandError(503, '控制平面正在停止');
        }
        const existing = this.store.actors.findTask(input.taskId);
        if (!existing) {
          throw new ActorCommandError(404, `Unknown task: ${input.taskId}`);
        }
        await this.reconciler.control(input.taskId, input.action, {
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        });
        if (input.action === 'pause') {
          this.watchdog.clearActor(input.taskId);
        }
        const updated = this.store.actors.task(input.taskId);
        const member = this.store.actors.membership(input.taskId);
        this.execution.publishControlEvent({
          kind: 'message_queued',
          projectId: member?.projectId ?? '',
          taskId: input.taskId,
        });
        this.scheduleStatusSurfaceForTask(input.taskId, true);
        return {
          ok: true as const,
          taskId: updated.id,
          action: input.action,
          status: updated.status,
          executionStatus: updated.executionStatus,
        };
      },
      updateActorReasoningEffort: async input => {
        if (this.stopping || this.isDraining()) {
          throw new ActorCommandError(503, '控制平面正在停止');
        }
        return this.lanes.run(input.taskId, async () => {
          if (this.stopping || this.isDraining()) {
            throw new ActorCommandError(503, '控制平面正在停止');
          }
          const task = this.store.actors.findTask(input.taskId);
          const membership = task ? this.store.actors.membership(input.taskId) : null;
          if (!task || !membership) {
            throw new ActorCommandError(404, '任务不存在或未关联到任何项目');
          }
          const baseProfile = membership.role === 'worker'
            ? task.workerExecution?.profile ?? null
            : this.config.execution.coordinator;
          if (!baseProfile) {
            throw new ActorCommandError(404, '任务缺少有效的执行配置');
          }
          if (!isSupportedExecutionBackend(baseProfile.backend)) {
            throw new ActorCommandError(400, `不支持的执行后端：${baseProfile.backend}`);
          }
          const backend = baseProfile.backend;
          const allowed = allowedReasoningEfforts(backend, baseProfile.model);
          if (!allowed.includes(input.reasoningEffort)) {
            const supported = allowed.length > 0 ? allowed.join(', ') : '无可用选项';
            throw new ActorCommandError(
              400,
              `模型 ${baseProfile.model}（${backend}）不支持思考强度「${input.reasoningEffort}」，可选值：${supported}`,
            );
          }
          const nextProfile = { ...baseProfile, backend, reasoningEffort: input.reasoningEffort };
          try {
            validateExecutionProfileForBackend(membership.role, nextProfile);
          } catch (error) {
            if (error instanceof InvalidExecutionProfileError) {
              throw new ActorCommandError(
                400,
                `模型 ${baseProfile.model}（${backend}）不支持思考强度「${input.reasoningEffort}」：${error.message}`,
              );
            }
            throw new ActorCommandError(400, errorMessage(error));
          }
          this.store.actors.updateReasoningEffort(task.id, input.reasoningEffort, Date.now());
          this.execution.publishControlEvent({
            kind: 'effort_updated',
            projectId: membership.projectId,
            taskId: task.id,
          });
          this.scheduleStatusSurfaceForTask(task.id, true);
          return {
            ok: true as const,
            taskId: task.id,
            role: membership.role,
            execution: {
              backend,
              node: normalizeExecutionNode(baseProfile.node),
              model: baseProfile.model,
              reasoningEffort: input.reasoningEffort,
              allowedEfforts: [...allowed],
            },
            appliesOn: task.executionStatus === 'running' ? 'next_turn' as const : 'next_interaction' as const,
          };
        });
      },
      recoverActor: async input => {
        if (this.stopping || this.isDraining()) throw new Error('Agent Loop is closing');
        const task = this.store.actors.findTask(input.taskId);
        if (!task) throw new Error(`Unknown task: ${input.taskId}`);
        let clearedOperations = 0;
        if (input.clearUncertainThread && !task.threadId) {
          clearedOperations = this.store.actors.clearUncertainEmptyThreadOperations(task.id);
        }
        await this.reconciler.control(task.id, 'resume');
        const member = this.store.actors.membership(task.id);
        this.execution.publishControlEvent({
          kind: 'message_queued',
          projectId: member?.projectId ?? '',
          taskId: task.id,
        });
        this.scheduleStatusSurfaceForTask(task.id, true);
        return { taskId: task.id, clearedOperations };
      },
      triggerDeliveryAction: async input => {
        if (this.stopping || this.isDraining()) throw new Error('Agent Loop is closing');
        const routing = this.store.projects.routing(input.projectId);
        if (!routing) throw new Error(`Unknown project: ${input.projectId}`);
        const coordinator = this.store.actors.findTask(routing.coordinatorTaskId);
        if (!coordinator) throw new Error(`Coordinator unavailable for project: ${input.projectId}`);
        const policy = this.projects.projectConfig(input.projectId)?.delivery ?? DEFAULT_DELIVERY_POLICY;
        const allTasks = this.store.projects.listBusinessTasks(input.projectId);
        const describeBusiness = (task: BusinessTask): string => {
          if (task.source.kind === 'issue') {
            return `${task.source.repository}#${task.source.number}（${task.source.title}，businessTaskId=${task.id}，trust=${task.trustLevel}）`;
          }
          return `${task.title}（businessTaskId=${task.id}，trust=${task.trustLevel}）`;
        };
        const shortLabel = (task: BusinessTask): string => (
          task.source.kind === 'issue'
            ? `${task.source.repository}#${task.source.number}`
            : task.title
        );
        const evaluateTask = (task: BusinessTask, options?: { allowDispatched?: boolean }) => {
          const cycleIds = currentCycleWorkerIds(task);
          const workers: DeliveryEligibilityWorkerInput[] = [];
          for (const workerId of task.workerTaskIds) {
            const worker = this.store.actors.findTask(workerId);
            if (!worker) continue;
            const completion = this.store.actors.readCompletion(worker.id);
            workers.push({
              id: worker.id,
              status: worker.status,
              executionStatus: worker.executionStatus,
              formalCompletion: completion.lifecycle.kind === 'completed' ? completion.lifecycle.outcome : 'open',
              deliveryReady: completion.lifecycle.kind === 'completed' ? completion.lifecycle.deliveryReady : false,
              createdAt: worker.createdAt,
              completedAt: completion.lifecycle.kind === 'completed' ? completion.lifecycle.at : null,
              updatedAt: worker.updatedAt,
              assignedInCurrentCycle: cycleIds.has(worker.id),
            });
          }
          return evaluateBusinessDeliveryEligibility(
            {
              lifecycle: task.lifecycle,
              deliveryState: task.deliveryState,
              deliveryStateAt: task.deliveryStateAt,
              hasOpenDecision: this.store.decisions.hasOpenDecision(task.id),
              workers,
            },
            options,
          );
        };

        const queuedAt = Date.now();
        const messageId = input.idempotencyKey
          ? `delivery-action:${input.projectId}:${input.idempotencyKey}`
          : `delivery-action:${input.projectId}:${randomUUID()}`;
        if (input.idempotencyKey) {
          const existingInput = this.store.mailbox.input(coordinator.id, messageId);
          if (existingInput) {
            return {
              ok: true as const,
              inputId: messageId,
              coordinatorTaskId: coordinator.id,
              accepted: false,
              queuedAt: existingInput.message.createdAt,
              summary: '该调度指令已受理（幂等重放）',
            };
          }
        }

        let directiveText: string;
        let summary: string;
        let dispatchedTaskIds: BusinessTask['id'][] = [];
        if (input.kind === 'split_single') {
          const businessTaskId = businessTaskIdSchema.parse(input.businessTaskId);
          const target = allTasks.find(item => item.id === businessTaskId);
          if (!target) throw new Error(`Unknown business task: ${input.businessTaskId}`);
          if (target.lifecycle.kind !== 'active') {
            throw new DeliveryActionConflictError(`业务任务 ${shortLabel(target)} 已归档或终止，不可触发单条拆分`);
          }
          const check = evaluateTask(target, { allowDispatched: true });
          if (!check.eligible) {
            throw new DeliveryActionConflictError(`${shortLabel(target)}：${check.reason}`);
          }
          const issueLabel = shortLabel(target);
          dispatchedTaskIds = [target.id];
          directiveText = [
            '【人工调度指令：单条拆分独立验证与交付】',
            `projectId: ${input.projectId}`,
            `target: ${describeBusiness(target)}`,
            `channel: ${input.channel} | actor: ${input.actorIdentity}`,
            '请立即将该项从当前批量等待队列中拆分出来，按其 trustLevel 与项目交付策略独立推进：',
            `1. 真机验证节点偏好：${policy.verification.targetPreference}；`,
            '2. 完成单条定向真机实测后直接创建/推送独立 PR（严格使用 Refs #N 关联单号，禁止自动关单关键词）；',
            '3. 推送/PR 完成后按单号发布脱敏实机回执评论与标签流转，并将该业务任务归档收口（切勿误带入批内其他待攒项）。',
            `策略配置数据：${JSON.stringify(policy)}`,
          ].join('\n');
          summary = `已向协调者发送单条拆分指令：${issueLabel}`;
        } else {
          const repoFilter = input.repository?.trim();
          const targetReposForTask = (task: BusinessTask): string[] => {
            const cycleIds = currentCycleWorkerIds(task);
            const refs: string[] = [];
            for (const workerId of task.workerTaskIds) {
              const worker = this.store.actors.findTask(workerId);
              if (!worker) continue;
              const completion = this.store.actors.readCompletion(worker.id);
              if (
                completion.lifecycle.kind !== 'completed'
                || completion.lifecycle.outcome !== 'delivered'
                || !completion.lifecycle.deliveryReady
              ) {
                continue;
              }
              if (!cycleIds.has(worker.id) && completion.lifecycle.at < task.lifecycle.at) continue;
              refs.push(...completion.lifecycle.deliveryReferences);
            }
            return resolveBusinessTargetRepositories({
              deliveryReferences: refs,
              issueRepository: task.source.kind === 'issue' ? task.source.repository : null,
              fallbackRepository: '未归属仓库',
              splitCrossRepoIssues: policy.pr.splitCrossRepoIssues,
            });
          };
          const matchesRepo = (task: BusinessTask): boolean => {
            if (!repoFilter) return true;
            const targets = targetReposForTask(task);
            if (targets.some(repo => repo.toLowerCase() === repoFilter.toLowerCase())) return true;
            if (repoFilter === '未归属仓库') return task.source.kind !== 'issue' && targets.length === 0;
            return task.source.kind === 'issue' && task.source.repository.toLowerCase() === repoFilter.toLowerCase();
          };
          let selectedTasks: BusinessTask[];
          if (input.businessTaskIds !== undefined) {
            if (input.businessTaskIds.length === 0) {
              throw new Error('businessTaskIds 不能为空');
            }
            const byId = new Map<string, BusinessTask>(allTasks.map(item => [item.id, item]));
            const uniqueIds = [...new Set(input.businessTaskIds.map(id => businessTaskIdSchema.parse(id)))];
            selectedTasks = uniqueIds.map(id => {
              const found = byId.get(id);
              if (!found) throw new Error(`Unknown business task: ${id}`);
              if (found.lifecycle.kind !== 'active') {
                throw new DeliveryActionConflictError(`业务任务 ${shortLabel(found)} 已归档或终止，不可触发合批发车`);
              }
              if (repoFilter && !matchesRepo(found)) {
                throw new Error(`Business task ${id} does not belong to repository ${repoFilter}`);
              }
              const check = evaluateTask(found, { allowDispatched: false });
              if (!check.eligible) {
                throw new DeliveryActionConflictError(`${shortLabel(found)}：${check.reason}`);
              }
              return found;
            });
          } else {
            const activeMatching = allTasks.filter(task => task.lifecycle.kind === 'active' && matchesRepo(task));
            selectedTasks = activeMatching.filter(task => evaluateTask(task, { allowDispatched: false }).eligible);
            if (selectedTasks.length === 0) {
              throw new DeliveryActionConflictError('当前没有已完成修复并待合批交付的业务任务');
            }
          }
          dispatchedTaskIds = selectedTasks.map(task => task.id);
          const repoLabel = repoFilter
            ?? (selectedTasks[0] ? (targetReposForTask(selectedTasks[0])[0] ?? (selectedTasks[0].source.kind === 'issue' ? selectedTasks[0].source.repository : '当前项目')) : '当前项目');
          const quotaRule = resolveRepoPrQuotaRule(policy, repoLabel);
          const quotaDirective = quotaRule
            ? `- PR 配额口径（${quotaRule.repository} ≤ ${quotaRule.maxOpenPrs}）：${quotaRule.scope === 'authors' ? `仅统计作者 ${quotaRule.authors.join(', ')}` : '统计全仓作者'}，${quotaRule.excludeDraftPrs ? '排除草稿 PR（严禁计入他人 PR 或 Draft PR）' : '包含草稿 PR'}；`
            : '- 该目标代码仓未设置开放 PR 配额上限（不受其他仓库 PR 配额影响）；';
          directiveText = [
            '【人工调度指令：立即触发批量真机验证与批量 PR 合入】',
            `projectId: ${input.projectId}`,
            `repository: ${repoLabel}`,
            `channel: ${input.channel} | actor: ${input.actorIdentity}`,
            `目标任务（共 ${selectedTasks.length} 项）：`,
            ...selectedTasks.map((task, idx) => `${idx + 1}. ${describeBusiness(task)}`),
            '请立即按项目交付策略合并验证并推进 PR 收口：',
            `- 真机验证节点偏好：${policy.verification.targetPreference}；`,
            `- PR 合入模式：${policy.pr.mode}，单 PR 上限 maxIssuesPerPr=${policy.pr.maxIssuesPerPr}、maxFilesPerPr=${policy.pr.maxFilesPerPr}、maxLinesPerPr=${policy.pr.maxLinesPerPr}、splitCrossRepoIssues=${policy.pr.splitCrossRepoIssues}；`,
            quotaDirective,
            '- 若个别项 cherry-pick/rebase/实测冲突或失败，仅踢出该异常项单独处理，不得阻塞其余健康项合入；',
            '- 所有 commit/PR 描述严格使用 Refs #N（禁止 Fixes/Closes），并在推送/合并后按 Issue 逐条发布脱敏回执、流转标签及归档业务任务。',
            `策略配置数据：${JSON.stringify(policy)}`,
          ].join('\n');
          summary = `已向协调者发送批量验证与合入指令（${repoLabel} · ${selectedTasks.length} 项）`;
        }

        const message: IncomingMessage = {
          id: messageId,
          chatId: coordinator.chatId ?? '',
          senderId: input.actorIdentity,
          chatType: 'group',
          text: directiveText,
          attachments: [],
          createdAt: queuedAt,
        };
        const accepted = this.store.transaction(() => {
          const received = this.store.mailbox.receive(
            coordinator.id,
            message,
            'user',
            { kind: 'user', message },
          );
          if (received && dispatchedTaskIds.length > 0) {
            this.store.projects.markBusinessTasksDeliveryDispatched(input.projectId, dispatchedTaskIds, queuedAt);
          }
          return received;
        });
        if (accepted && (this.running || !this.started)) {
          void this.lanes.run(coordinator.id, async () => {
            if (this.stopping) return;
            await this.reconciler.advance(coordinator.id);
          }).catch(error => this.problem(coordinator.id, error));
        }
        this.scheduleStatusSurfaceForTask(coordinator.id, true);
        return {
          ok: true as const,
          inputId: messageId,
          coordinatorTaskId: coordinator.id,
          accepted,
          queuedAt,
          summary,
        };
      },
      triggerBugToAutotest: async input => {
        if (this.stopping || this.isDraining()) throw new Error('Agent Loop is closing');
        const routing = this.store.projects.routing(input.projectId);
        if (!routing) throw new Error(`Unknown project: ${input.projectId}`);
        const coordinator = this.store.actors.findTask(routing.coordinatorTaskId);
        if (!coordinator) throw new Error(`Coordinator unavailable for project: ${input.projectId}`);

        const uniqueIssues = [...new Set(
          input.issueNumbers
            .map(n => Math.trunc(Number(n)))
            .filter(n => Number.isFinite(n) && n > 0),
        )];
        const syncStaleLedger = Boolean(input.syncStaleLedger);
        if (uniqueIssues.length === 0 && !syncStaleLedger) {
          throw new Error('请至少选择 1 条已关闭缺陷，或勾选同步旧台账已实现状态');
        }
        const waveSize = Math.max(3, Math.min(30, Math.trunc(Number(input.waveSize ?? 8)) || 8));
        const maxParallelWaves = Math.max(1, Math.min(8, Math.trunc(Number(input.maxParallelWaves ?? 3)) || 3));

        const queuedAt = Date.now();
        const messageId = input.idempotencyKey
          ? `bug-to-autotest:${input.projectId}:${input.idempotencyKey}`
          : `bug-to-autotest:${input.projectId}:${randomUUID()}`;
        if (input.idempotencyKey) {
          const existingInput = this.store.mailbox.input(coordinator.id, messageId);
          if (existingInput) {
            return {
              ok: true as const,
              inputId: messageId,
              coordinatorTaskId: coordinator.id,
              accepted: false,
              queuedAt: existingInput.message.createdAt,
              summary: '该缺陷转自动化用例指令已受理（幂等重放）',
            };
          }
        }

        const summaryMap = new Map(
          (input.issueSummaries ?? []).map(item => [item.issueNumber, item]),
        );

        // Cluster issues into waves: wakeups first, then grouped by business module to avoid cross-wave ID collisions.
        interface PlannedWave {
          waveIndex: number;
          label: string;
          module: string;
          issueNumbers: number[];
        }
        const waves: PlannedWave[] = [];
        if (uniqueIssues.length > 0) {
          const wakeupNums: number[] = [];
          const byModule = new Map<string, number[]>();
          for (const num of uniqueIssues) {
            const info = summaryMap.get(num);
            if (info?.action === 'REAUDIT_VDEV_RESOLVED') {
              wakeupNums.push(num);
            } else {
              const mod = info?.module?.trim() || '常规模块';
              const list = byModule.get(mod) ?? [];
              list.push(num);
              byModule.set(mod, list);
            }
          }
          const pushChunks = (labelPrefix: string, modName: string, nums: number[]) => {
            const sorted = [...nums].sort((a, b) => b - a);
            const totalParts = Math.ceil(sorted.length / waveSize);
            for (let i = 0; i < sorted.length; i += waveSize) {
              const slice = sorted.slice(i, i + waveSize);
              const part = totalParts > 1 ? ` (第${Math.floor(i / waveSize) + 1}/${totalParts}批)` : '';
              waves.push({
                waveIndex: waves.length + 1,
                label: `${labelPrefix}${part}`,
                module: modName,
                issueNumbers: slice,
              });
            }
          };
          if (wakeupNums.length > 0) pushChunks('唤醒回流波', '虚拟设备唤醒', wakeupNums);
          const sortedModules = [...byModule.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0], 'zh-CN'));
          for (const [mod, nums] of sortedModules) {
            pushChunks(mod, mod, nums);
          }
        }

        // Persist full wave plan as a managed coordinator artifact whenever multiple waves or >12 issues are selected.
        let planArtifactPath: string | null = null;
        if (waves.length > 1 || uniqueIssues.length > 12) {
          const artifactDir = join(this.config.dataDir, 'tasks', coordinator.id, 'artifacts');
          await mkdir(artifactDir, { recursive: true });
          planArtifactPath = join(artifactDir, `bta-wave-plan-${queuedAt}.json`);
          await writeFile(
            planArtifactPath,
            JSON.stringify({
              createdAt: new Date(queuedAt).toISOString(),
              projectId: input.projectId,
              totalIssues: uniqueIssues.length,
              waveSize,
              maxParallelWaves,
              stageGoal: input.stageGoal,
              syncStaleLedger,
              staleCaseIds: input.staleCaseIds ?? [],
              syncLabels: input.syncLabels !== false,
              preferredNode: input.preferredNode ?? 'auto',
              note: input.note?.trim() || null,
              waves: waves.map(w => ({
                ...w,
                items: w.issueNumbers.map(num => ({
                  issueNumber: num,
                  title: summaryMap.get(num)?.title ?? null,
                  lane: summaryMap.get(num)?.lane ?? null,
                  action: summaryMap.get(num)?.action ?? null,
                  vdevGapIssue: summaryMap.get(num)?.vdevGapIssue ?? null,
                })),
              })),
            }, null, 2) + '\n',
            'utf8',
          );
        }

        const stageGoalLabel = input.stageGoal === 'spec_and_implement'
          ? '阶段 1 预览确认落盘并提 PR 后，自动交接轨道 B（autotest-ydk）继续脚本固化、双平台真机验收与飞书同步'
          : input.stageGoal === 'local_branch'
            ? '阶段 1 预览确认后仅落盘至 OpenTest-AutoTest 本地特性分支供检视（暂不推 PR）'
            : '阶段 1 预览确认后落盘 input.md 原文、同步索引与台账并提交 OpenTest-AutoTest PR（阶段 1 收口）';
        const nodePref = input.preferredNode && input.preferredNode !== 'auto'
          ? `优先调度至节点 ${input.preferredNode}`
          : '按项目节点甜点区双机均衡并行（优先 mac-ydk 与本机空闲槽位）';

        const staleList = (input.staleCaseIds ?? []).filter(Boolean);
        const bodyDetailLines: string[] = [];
        if (waves.length <= 1 && uniqueIssues.length > 0) {
          bodyDetailLines.push(`本波目标缺陷（共 ${uniqueIssues.length} 条）：`);
          uniqueIssues.forEach((num, idx) => {
            const info = summaryMap.get(num);
            const tags: string[] = [];
            if (info?.action === 'REAUDIT_VDEV_RESOLVED') {
              tags.push(info.vdevGapIssue ? `虚拟设备缺口 #${info.vdevGapIssue} 已闭环唤醒` : '虚拟设备唤醒回流');
            } else if (info?.lane === 'LIGHT_CHECK') {
              tags.push('轻量核对');
            } else if (info?.lane === 'DEEP_AUDIT') {
              tags.push('深度审计');
            }
            const tagSuffix = tags.length > 0 ? ` [${tags.join(' / ')}]` : '';
            bodyDetailLines.push(`${idx + 1}. #${num}${info?.title ? ` ${info.title}` : ''}${tagSuffix}`);
          });
        } else if (waves.length > 1) {
          bodyDetailLines.push(`全量多波次并行计划（共 ${uniqueIssues.length} 条缺陷，按模块自动拆分为 ${waves.length} 波，每波最多 ${waveSize} 条，最大并行波数 ${maxParallelWaves}）：`);
          if (planArtifactPath) {
            bodyDetailLines.push(`完整托管分波清单文件：${planArtifactPath}`);
          }
          for (const w of waves.slice(0, 12)) {
            bodyDetailLines.push(`- 第 ${w.waveIndex} 波 [${w.label}]（${w.issueNumbers.length} 条）：${w.issueNumbers.map(n => `#${n}`).join(' ')}`);
          }
          if (waves.length > 12) {
            bodyDetailLines.push(`- … 其余 ${waves.length - 12} 波见托管清单文件`);
          }
        } else {
          bodyDetailLines.push('本波仅执行旧台账已实现状态刷新（无新增审计缺陷）。');
        }

        const directiveLines = [
          '【人工调度指令：轨道 D · 已修复缺陷转自动化用例（bug-to-autotest）】',
          `projectId: ${input.projectId}`,
          `channel: ${input.channel} | actor: ${input.actorIdentity}`,
          `目标终点：${stageGoalLabel}`,
          `并行策略：最大并行波数=${maxParallelWaves}，单波粒度=${waveSize} 条`,
          `同步旧台账已实现状态：${syncStaleLedger ? `是${staleList.length > 0 ? `（待刷新 ${staleList.length} 项：${staleList.slice(0, 16).join(', ')}${staleList.length > 16 ? '…' : ''}）` : ''}` : '否'}`,
          `定案后投影互斥 autotest:* 标签：${input.syncLabels !== false ? '是（确认落盘/合入后执行 sync-labels）' : '否'}`,
          `节点偏好：${nodePref}`,
          ...bodyDetailLines,
          ...(input.note?.trim() ? [`操作员补充说明：${input.note.trim()}`] : []),
          '',
          '请按项目「轨道 D（缺陷转自动化用例 / bug-to-autotest）」规约执行多波并行调度（每波 1 个独立 Worker，首行标注「【缺陷转自动化用例 / bug-to-autotest】」，trustLevel 固定 supervised，严格测修解耦不改产品代码）：',
          `1. 多波并行发车：按托管分波清单优先同时并发派出最多 ${maxParallelWaves} 个【不同业务模块】的波次（阶段 1 三层只读审计与预览编排全程可并行，优先填满 mac-ydk 与本机甜点区槽位）；每完成并收口 1 波即自动补派下一波直至全量清零；`,
          '2. 阶段 1 预览门禁：每波 Worker 基于远端最新 origin/main（使用 --ledger-ref origin/main）与在途 PR 完成三层只读取证审计、同批合并、无冲突预起号与缺口归并，将完整「阶段 1 预览交付包」写入托管产物并通过 project_action(request_decision) 发起双端确认待办；未经用户确认严禁落盘、改台账、改标签或提虚拟设备缺口单；',
          '3. 防撞号与并发合入保护：同模块内若有多个波次，后一波等前一波 PR 合入 origin/main 后再进入落盘；不同模块波次获批后各自基于最新 origin/main 建独立工作树落盘（严禁改既有 input.md），必跑 lint-inputs --require-ready 零 Error → sync-index → commit-ledger → npm run check:guardrails & npm run case:validate，按 pr-merge-to-main 依次合并主干并在合并冲突时自动基于最新 origin/main 重跑 allocate-ids / sync-index / commit-ledger 防撞号；本轨结项固定传 deliveryReady: false（若获批阶段 2 则导出 export-handoff 后按轨道 B 另派干净 autotest-ydk Worker 接棒）。',
        ];

        const message: IncomingMessage = {
          id: messageId,
          chatId: coordinator.chatId ?? '',
          senderId: input.actorIdentity,
          chatType: 'group',
          text: directiveLines.join('\n'),
          attachments: [],
          createdAt: queuedAt,
        };
        const accepted = this.store.transaction(() =>
          this.store.mailbox.receive(
            coordinator.id,
            message,
            'user',
            { kind: 'user', message },
          ),
        );
        if (accepted && (this.running || !this.started)) {
          void this.lanes.run(coordinator.id, async () => {
            if (this.stopping) return;
            await this.reconciler.advance(coordinator.id);
          }).catch(error => this.problem(coordinator.id, error));
        }
        this.scheduleStatusSurfaceForTask(coordinator.id, true);
        const summary = uniqueIssues.length === 0
          ? '已向协调者发起轨道 D 旧台账状态同步指令'
          : waves.length > 1
            ? `已向协调者发起全量并行转用例计划（共 ${uniqueIssues.length} 条 → ${waves.length} 波 · 最大 ${maxParallelWaves} 路并行）`
            : `已向协调者发起轨道 D 转用例批次（${uniqueIssues.length} 条缺陷：${uniqueIssues.slice(0, 5).map(n => `#${n}`).join(' ')}${uniqueIssues.length > 5 ? '…' : ''}）`;
        return {
          ok: true as const,
          inputId: messageId,
          coordinatorTaskId: coordinator.id,
          accepted,
          queuedAt,
          summary,
        };
      },
      reassignWorker: async input => {
        if (this.stopping || this.isDraining()) {
          throw new ActorCommandError(503, '控制平面正在停止');
        }
        const orig = this.store.actors.findTask(input.taskId);
        const member = orig ? this.store.actors.membership(input.taskId) : null;
        if (!orig || !member || member.role !== 'worker') {
          throw new ActorCommandError(404, '仅支持对项目内 Worker 执行切换节点改派');
        }
        const projectState = this.store.projects.project(member.projectId);
        if (!projectState) {
          throw new ActorCommandError(404, `项目不存在：${member.projectId}`);
        }
        const biz = this.store.projects.listBusinessTasks(member.projectId)
          .find(item => item.workerTaskIds.includes(orig.id)) ?? null;
        if (!biz || biz.lifecycle.kind !== 'active') {
          throw new ActorCommandError(409, '原 Worker 未关联活跃业务任务，无法自动改派');
        }
        const targetNode = normalizeExecutionNode(input.targetNode);
        const allowedProfiles = this.config.execution.worker;
        const origProfile = orig.workerExecution?.profile ?? allowedProfiles[0];
        if (!origProfile) {
          throw new ActorCommandError(400, '当前项目未配置可用的 Worker 执行档位');
        }
        const matchedProfile = allowedProfiles.find(p =>
          normalizeExecutionNode(p.node) === targetNode
          && (!input.targetBackend || p.backend === input.targetBackend)
          && (!input.targetModel || p.model === input.targetModel),
        ) ?? allowedProfiles.find(p => normalizeExecutionNode(p.node) === targetNode)
          ?? (targetNode === 'local' ? allowedProfiles[0] : null);
        if (!matchedProfile || !isSupportedExecutionBackend(matchedProfile.backend)) {
          throw new ActorCommandError(400, `目标节点「${targetNode}」未在允许的 Worker 执行配置中`);
        }
        const targetBackend: ExecutionBackend = matchedProfile.backend;
        const chosenEffort = input.targetReasoningEffort
          ?? (allowedReasoningEfforts(targetBackend, matchedProfile.model).includes(origProfile.reasoningEffort)
            ? origProfile.reasoningEffort
            : matchedProfile.reasoningEffort);

        const reason = input.reason?.trim() || `人工就地改派至节点 ${targetNode}（操作人：${input.actorIdentity}）`;
        await this.reconciler.control(orig.id, 'pause', { reason });
        this.watchdog.clearActor(orig.id);

        const carryBundle = input.carryHandoffBundle !== false;
        const origComp = this.store.actors.readCompletion(orig.id);
        if (origComp.lifecycle.kind === 'open') {
          await this.projects.call(projectState.coordinatorTaskId, {
            tool: 'project_action',
            arguments: {
              action: 'complete_task',
              requestId: `reassign-close:${orig.id}:${randomUUID().slice(0, 8)}`,
              taskId: orig.id,
              outcome: 'terminated',
              summary: reason,
            },
          });
        }

        const brief = orig.dispatchContext?.brief ?? undefined;
        const displayTitle = orig.source.kind === 'dispatch' ? orig.source.title : undefined;
        const dispatchPrompt = orig.source.prompt.trim() || `承接 ${orig.id} 剩余执行目标并在节点 ${targetNode} 完成交付`;
        const dispatched = await this.projects.call(projectState.coordinatorTaskId, {
          tool: 'project_action',
          arguments: {
            action: 'dispatch',
            requestId: `reassign:${orig.id}:${randomUUID().slice(0, 8)}`,
            businessTaskId: biz.id,
            ...(displayTitle ? { title: displayTitle } : {}),
            ...(brief ? { brief } : {}),
            accessMode: orig.accessMode ?? 'read-write',
            prompt: dispatchPrompt,
            ...(carryBundle ? { predecessorTaskId: orig.id } : {}),
            execution: {
              backend: targetBackend,
              node: normalizeExecutionNode(matchedProfile.node),
              model: matchedProfile.model,
              reasoningEffort: chosenEffort,
            },
          },
        }) as { taskId?: string };

        const newTaskId = typeof dispatched?.taskId === 'string' ? dispatched.taskId : '';
        if (!newTaskId) {
          throw new ActorCommandError(503, '改派新 Worker 失败：未返回新任务标识');
        }
        if (this.running || !this.started) {
          void this.lanes.run(newTaskId, () => this.reconciler.advance(newTaskId))
            .catch(error => this.problem(newTaskId, error));
        }
        this.execution.publishControlEvent({
          kind: 'message_queued',
          projectId: member.projectId,
          businessTaskId: biz.id,
          taskId: newTaskId,
        });
        this.scheduleStatusSurfaceForTask(newTaskId, true);
        return {
          ok: true as const,
          previousTaskId: orig.id,
          newTaskId,
          targetNode: normalizeExecutionNode(matchedProfile.node),
          targetBackend,
          targetModel: matchedProfile.model,
          targetReasoningEffort: chosenEffort,
          carriedHandoffBundle: carryBundle,
        };
      },
      listGitHubAssignees: async input => {
        const now = Date.now();
        let repository = input.repository?.trim() || null;
        if (!repository && input.projectId) {
          const pCfg = this.projects.projectConfig(input.projectId);
          repository = pCfg?.repositories[0]?.name ?? null;
        }
        if (!repository) {
          repository = this.config.projects[0]?.repositories[0]?.name ?? null;
        }

        const collectLocalAssignees = (): GitHubAssignee[] => {
          const seen = new Set<string>();
          const list: GitHubAssignee[] = [];
          const projectIds = input.projectId ? [input.projectId] : this.store.projects.projectIds();
          for (const pid of projectIds) {
            const pState = this.store.projects.project(pid);
            if (!pState) continue;
            for (const iss of pState.issues) {
              if (repository && iss.repository.toLowerCase() !== repository.toLowerCase()) continue;
              for (const login of iss.assignees) {
                const k = login.toLowerCase();
                if (seen.has(k)) continue;
                seen.add(k);
                list.push({ login, name: null, avatarUrl: null });
              }
            }
          }
          return list;
        };

        if (!repository) {
          return { repository: null, assignees: collectLocalAssignees(), syncedAt: now, source: 'local_fallback' };
        }
        const cacheKey = repository.toLowerCase();
        const cached = this.githubAssigneeCache.get(cacheKey);
        if (!input.refresh && cached && now - cached.at < 60_000) {
          return { repository, assignees: cached.assignees, syncedAt: cached.at, source: 'cache' };
        }
        if (this.ports.github.listAssignees) {
          try {
            const assignees = await this.ports.github.listAssignees(repository);
            this.githubAssigneeCache.set(cacheKey, { at: now, assignees });
            return { repository, assignees, syncedAt: now, source: 'github' };
          } catch {
            if (cached) return { repository, assignees: cached.assignees, syncedAt: cached.at, source: 'cache' };
          }
        }
        return { repository, assignees: collectLocalAssignees(), syncedAt: now, source: 'local_fallback' };
      },
      reassignDecisionIssue: async input => {
        if (this.stopping || this.isDraining()) {
          throw new ActorCommandError(503, '控制平面正在停止');
        }
        const cleanAssignee = input.assignee.trim().replace(/^@+/, '');
        if (!cleanAssignee || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(cleanAssignee)) {
          throw new ActorCommandError(400, '请输入合法的 GitHub 账号（仅限字母、数字与连字符）');
        }
        const decision = this.store.decisions.getById(input.decisionId);
        if (!decision) {
          throw new ActorCommandError(404, '决策待办不存在');
        }
        const biz = this.store.projects.findBusinessTask(decision.businessTaskId);
        const repository = biz?.source.kind === 'issue' ? biz.source.repository : null;
        const issueNumber = biz?.source.kind === 'issue' ? biz.source.number : null;
        let syncedToGitHub = false;

        if (repository && issueNumber !== null && this.ports.github.reassignIssue) {
          try {
            const updatedSource = await this.ports.github.reassignIssue(repository, issueNumber, { assignees: [cleanAssignee] });
            this.store.projects.issue(decision.projectId, updatedSource);
            syncedToGitHub = true;
          } catch (error) {
            throw new ActorCommandError(503, `GitHub 转派失败：${errorMessage(error)}`);
          }
        }

        let resolved = false;
        if (input.resolveDecision !== false && decision.status === 'open') {
          const noteParts = [
            input.customPlan?.trim() ? `自定义方案：${input.customPlan.trim()}` : '',
            input.note?.trim() ? input.note.trim() : '',
            `已人工确认转派给 GitHub 人员 @${cleanAssignee}${syncedToGitHub ? '（已同步更新 GitHub 指派人并移除原指派人）' : '（已通知协调者同步处理）'}`,
          ].filter(Boolean);
          const res = await this.decisions.resolveDecision({
            decisionId: decision.id,
            expectedVersion: input.expectedVersion,
            action: input.customPlan?.trim() ? 'approve_with_edits' : 'reject',
            note: noteParts.join('；'),
            channel: input.channel,
            actorIdentity: input.actorIdentity,
            idempotencyKey: input.idempotencyKey ?? `reassign:${decision.id}:${Date.now()}`,
          });
          if (res.outcome === 'stale_version' || res.outcome === 'already_resolved') {
            throw new ActorCommandError(409, '该决策待办已被处理或版本已变更');
          }
          resolved = res.outcome === 'resolved';
        }
        return {
          ok: true as const,
          decisionId: decision.id,
          assignee: cleanAssignee,
          repository,
          issueNumber,
          syncedToGitHub,
          resolved,
        };
      },
      listSideThreads: scopeKey => this.sideThreads.list(scopeKey),
      createSideThread: input => this.sideThreads.create(input),
      sendSideThreadMessage: input => this.sideThreads.sendMessage(input),
      deleteSideThread: sideThreadId => this.sideThreads.remove(sideThreadId),
    };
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
    } else if (call.tool === 'project_action' && call.arguments.action === 'complete_task') {
      const targetId = call.arguments.taskId;
      this.watchdog.clearActor(targetId);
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
    this.scheduleStatusSurfaceForTask(taskId);
    return result;
  }

  async collect(): Promise<void> {
    if (this.stopping || this.isDraining()) return;
    await this.githubIngress.collect();
    if (this.running && !this.isDraining()) await this.feishuIngress.backfill();
  }

  async tick(): Promise<void> {
    if (this.stopping || this.isDraining()) return;
    if (this.running) this.heartbeat('running');
    await this.reconciler.tick();
    await this.decisions.reconcileDeliveries().catch(error => this.problem('decision-deliveries', error));
    await this.statusSurface.reconcileAll({ respectPendingDebounce: true }).catch(error => this.problem('status-surface', error));
  }

  async recover(): Promise<void> {
    await this.reconciler.recover();
    await this.feishuIngress.backfill();
    await this.decisions.reconcileDeliveries().catch(error => this.problem('decision-deliveries', error));
    await this.statusSurface.reconcileAll().catch(error => this.problem('status-surface', error));
  }

  async receive(message: IncomingMessage): Promise<void> {
    await this.feishuIngress.receive(message);
    const target = this.store.actors.tasks().find(task => task.chatId === message.chatId);
    if (target) this.scheduleStatusSurfaceForTask(target.id, true);
    else this.statusSurface.schedule(undefined, { urgent: true });
  }

  async approve(action: ApprovalAction): Promise<void> {
    await this.interrupts.approve(action);
    this.scheduleStatusSurfaceForTask(action.taskId, true);
  }

  async control(taskId: string, action: ControlAction): Promise<void> {
    await this.reconciler.control(taskId, action);
    this.scheduleStatusSurfaceForTask(taskId, true);
  }

  async retryAttachment(taskId: string, inputId: string): Promise<void> {
    await this.mailbox.retryAttachment(taskId, inputId, targetId => this.reconciler.advance(targetId));
  }

  async migrateExecution(input: MigrateExecutionInput): Promise<MigrateExecutionReceipt> {
    if (this.stopping || this.isDraining()) throw new Error('Runtime is stopping');
    return this.migrator.migrateExecution(input);
  }

  githubNoiseFilterStats(): GitHubNoiseFilterStats {
    return this.githubIngress.noiseFilterStats();
  }

  workerSlotStatus(): WorkerRouteSlotSnapshot[] {
    return this.reconciler.workerSlotStatus();
  }

  async onConfigReload(): Promise<void> {
    await this.refreshPrompts();
    this.reconciler.scheduleQueuedWorkers();
  }

  async refreshPrompts(): Promise<void> {
    await this.prompts.prime();
  }

  start(): Promise<void> {
    if (this.stopping || this.isDraining()) return Promise.reject(new Error('Agent Loop is closing'));
    this.starting ??= this.startService();
    return this.starting;
  }

  private async startService(): Promise<void> {
    if (this.running) return;
    this.started = true;
    this.phase = 'starting';
    await this.prompts.prime();
    await this.feishuIngress.start();
    if (this.stopping || this.isDraining()) return;
    await this.projects.ensure();
    await this.recover();
    if (this.stopping || this.isDraining()) return;
    this.running = true;
    this.phase = 'running';
    this.heartbeat('running');
    this.timers.push(setInterval(() => { void this.collect().catch(error => this.problem('collection', error)); }, this.config.pollIntervalMs));
    this.timers.push(setInterval(() => { void this.tick().catch(error => this.problem('tick', error)); }, this.config.executionPollMs));
    await this.collect();
    await this.tick();
  }

  gracefulShutdown(options: GracefulShutdownOptions = {}): Promise<GracefulShutdownReceipt> {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.closing) {
      const { activeRunningIds, waitingNativeRequestCount } = this.classifyActorsForDrain();
      return this.closing.then(() => ({
        accepted: true,
        alreadyStopping: true,
        pid: process.pid,
        intent: options.intent ?? 'stop',
        mode: options.mode ?? 'immediate',
        phase: this.phase,
        activeRunningCount: activeRunningIds.length,
        waitingNativeRequestCount,
        restartId: null,
      }));
    }
    if (!this.shutdownRequest) {
      this.reserveShutdown(options);
    }
    this.shutdownPromise = this.performGracefulShutdown(options);
    return this.shutdownPromise;
  }

  private waitForTurnSettledOrDelay(ms: number): Promise<void> {
    if (ms <= 0) return Promise.resolve();
    return new Promise<void>(resolve => {
      let settled = false;
      const onSettled = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.turnSettledListeners.delete(onSettled);
        resolve();
      };
      const timer = setTimeout(onSettled, ms);
      this.turnSettledListeners.add(onSettled);
    });
  }

  private async performGracefulShutdown(options: GracefulShutdownOptions): Promise<GracefulShutdownReceipt> {
    const req = this.shutdownRequest ?? {
      intent: options.intent ?? 'stop',
      mode: options.mode ?? 'immediate',
      requestedAt: Date.now(),
      restartId: (options.intent ?? 'stop') === 'restart' ? randomUUID() : null,
      reason: options.reason ?? null,
    };
    this.shutdownRequest = req;
    const waitTurnTimeoutMs = options.waitTurnTimeoutMs ?? 60_000;
    const criticalDrainTimeoutMs = options.criticalDrainTimeoutMs ?? 5_000;

    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;

    this.phase = req.mode === 'drain_turns' ? 'draining_turns' : 'draining_critical';

    if (req.mode === 'drain_turns' && waitTurnTimeoutMs > 0) {
      const deadline = Date.now() + waitTurnTimeoutMs;
      while (Date.now() < deadline) {
        const { activeRunningIds } = this.classifyActorsForDrain();
        if (activeRunningIds.length === 0) break;
        await Promise.allSettled(
          activeRunningIds.map(actorId => this.lanes.run(actorId, () => this.reconciler.advance(actorId))),
        );
        if (this.classifyActorsForDrain().activeRunningIds.length === 0) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await this.waitForTurnSettledOrDelay(Math.min(250, remaining));
      }
      const remainingActive = this.classifyActorsForDrain().activeRunningIds;
      if (remainingActive.length > 0) {
        await Promise.allSettled(
          remainingActive.map(actorId => this.lanes.run(actorId, () => this.reconciler.advance(actorId))),
        );
      }
    }

    this.phase = 'draining_critical';
    const criticalDeadline = Date.now() + criticalDrainTimeoutMs;
    while (this.lanes.size > 0 || this.reconciler.hasActiveSweeps()) {
      const remaining = criticalDeadline - Date.now();
      if (remaining <= 0) break;
      const timerAbort = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled([this.reconciler.drainSweeps(), this.lanes.drain()]),
          delay(remaining, undefined, { signal: timerAbort.signal }).catch(() => undefined),
        ]);
      } finally {
        timerAbort.abort();
      }
    }

    let capturedActors: string[] | undefined;
    if (req.intent === 'restart') {
      this.phase = 'snapshotting';
      const capturedAt = Date.now();
      const actors: Record<string, PlannedRestartActorEntry> = {};
      if (this.store.isAvailable()) {
        for (const task of this.store.actors.tasks()) {
          if (this.store.actors.isCompleted(task.id)) continue;
          if (task.status === 'paused' || task.status === 'failed') continue;
          if (this.mailbox.hasUnknownInput(task)) continue;
          if (this.store.outbox.approvals(task.id).some(a => a.status === 'processing' || a.status === 'uncertain')) continue;
          if (this.hasUncertainDurableOperations(task.id)) continue;

          const threadBackend = isSupportedExecutionBackend(task.threadBackend) ? task.threadBackend : null;
          if (task.requests.length > 0) {
            actors[task.id] = {
              actorId: task.id,
              threadId: task.threadId,
              threadBackend,
              turnId: task.turnId,
              reason: 'pending_native_request',
              pendingRequests: task.requests.map(request => ({
                id: request.id,
                kind: request.kind,
                prompt: request.prompt,
                method: request.method,
                turnId: request.turnId,
              })),
              capturedAt,
            };
          } else if (task.status === 'running' || task.executionStatus === 'running') {
            actors[task.id] = {
              actorId: task.id,
              threadId: task.threadId,
              threadBackend,
              turnId: task.turnId,
              reason: 'active_turn',
              pendingRequests: [],
              capturedAt,
            };
          }
        }
      }
      capturedActors = Object.keys(actors);
      if (capturedActors.length > 0) {
        const restartId = req.restartId ?? randomUUID();
        req.restartId = restartId;
        await this.plannedRestart.saveSnapshot({
          version: 1,
          restartId,
          mode: req.mode,
          requestedAt: req.requestedAt,
          capturedAt,
          expiresAt: capturedAt + PLANNED_RESTART_TTL_MS,
          pid: process.pid,
          actors,
        });
      } else {
        await this.plannedRestart.clear();
      }
    }

    const postSnapshotCounts = this.classifyActorsForDrain();
    this.phase = 'closing';
    await this.close();
    this.phase = 'stopped';

    const receipt: GracefulShutdownReceipt = {
      accepted: true,
      alreadyStopping: false,
      pid: process.pid,
      intent: req.intent,
      mode: req.mode,
      phase: this.phase,
      activeRunningCount: postSnapshotCounts.activeRunningIds.length,
      waitingNativeRequestCount: postSnapshotCounts.waitingNativeRequestCount,
      restartId: req.restartId,
      ...(capturedActors !== undefined ? { capturedActors } : {}),
    };
    this.shutdownReceipt = receipt;
    return receipt;
  }

  close(): Promise<void> {
    this.closing ??= this.closeService();
    return this.closing;
  }

  private async closeService(): Promise<void> {
    if (this.phase !== 'stopped') this.phase = 'closing';
    this.stopping = true;
    this.titleAbort.abort(new Error('Agent Loop is closing'));
    this.running = false;
    for (const timer of this.timers) clearInterval(timer);
    this.timers.length = 0;
    await this.starting?.catch(() => undefined);
    await this.statusSurface.close();
    await this.decisions.close();
    await this.ports.feishu.close();
    await this.githubIngress.close();
    await this.reconciler.drainSweeps();
    await this.watchdog.drain();
    await this.lanes.drain();
    await this.projects.close();
    await this.sideThreads.close();
    await this.executionRouter.close();
    if (this.started) this.heartbeat('stopped');
    this.store.close();
    this.phase = 'stopped';
  }
}
