import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { Config } from '../config.js';
import {
  errorMessage,
  ExecutionBackendMismatchError,
  isBatchDeliveryTaskText,
  isCollaboratorProvenance,
  isContinuationProvenance,
  isRetryableCreationError,
  TurnChangedError,
  type ExecutionSnapshot,
  type InputProvenance,
  type Task,
} from '../domain.js';
import {
  executionProfileRoute,
  executionRouteKey,
  formatWorkerSlotQueuedReason,
  InvalidExecutionProfileError,
  isWorkerSlotQueuedReason,
  type ExecutionRoute,
} from '../execution.js';
import { TaskGroupUnavailable, type FeishuPort, type RunningActivity, type TurnIdentity } from '../ports.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneStore } from '../storage/index.js';
import { assertGroupBinding, type GroupManager } from './group-manager.js';
import type { InterruptManager } from './interrupt-manager.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { MailboxDriver } from './mailbox-driver.js';
import type { OutboxDispatcher } from './outbox-dispatcher.js';
import {
  buildNativeRequestBridgePrompt,
  buildPlannedRestartResumePrompt,
  PlannedRestartStore,
  type PlannedRestartActorEntry,
} from './planned-restart.js';
import type { ProjectCommandService } from './project-commands.js';
import { sha256Hex, type PromptAssembler } from './prompt-assembler.js';
import {
  workerSlotPriorityRank,
  WorkerSlotScheduler,
  type WorkerRouteSlotSnapshot,
  type WorkerSlotCheckContext,
  type WorkerSlotPriority,
} from './worker-slots.js';

const recoveryState = () => ({ attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null });
const quotaFailurePattern = /配额耗尽|quota|rate.?limit/i;

export const DEFAULT_MAX_RECOVERY_RETRY_DELAY_MS = 60_000;

export function recoveryBackoffDelayMs(
  baseDelayMs: number,
  attempts: number,
  maxDelayMs = DEFAULT_MAX_RECOVERY_RETRY_DELAY_MS,
): number {
  const safeBase = Math.max(1, Math.trunc(Number.isFinite(baseDelayMs) ? baseDelayMs : 1));
  const safeMax = Math.max(safeBase, Math.trunc(Number.isFinite(maxDelayMs) ? maxDelayMs : DEFAULT_MAX_RECOVERY_RETRY_DELAY_MS));
  const exponent = Math.max(0, Math.min(30, Math.trunc(Number.isFinite(attempts) ? attempts : 0)));
  return Math.min(safeBase * (2 ** exponent), safeMax);
}

function isOwnerOrControlContinuation(provenance: InputProvenance): boolean {
  return isContinuationProvenance(provenance) && !isCollaboratorProvenance(provenance);
}

export type ControlAction = 'pause' | 'resume' | 'status' | 'release_uncertain';

type ThreadReleaseDecision =
  | { kind: 'keep' }
  | { kind: 'release'; reason: 'worker_completed' | 'business_task_historical'; threadId: string };

export type RestartReconciliationDecision =
  | { kind: 'attach_live' }
  | { kind: 'bridge_native_request'; entry: PlannedRestartActorEntry }
  | { kind: 'resume_planned_restart'; entry: PlannedRestartActorEntry }
  | { kind: 'coerce_interrupted' }
  | { kind: 'normal' };

export interface RestartReconciliationInput {
  status: ExecutionSnapshot['status'] | 'running';
  error: string | null;
  statusSource?: ExecutionSnapshot['statusSource'];
  requestsCount: number;
  wasRunningBeforeObserve: boolean;
  hadPendingRequestsBeforeObserve: boolean;
  reconcile: boolean;
  plannedEntry: PlannedRestartActorEntry | null;
  hasSafetyLock: boolean;
}

export function computeRestartReconciliation(input: RestartReconciliationInput): RestartReconciliationDecision {
  if (input.hasSafetyLock) {
    return { kind: 'normal' };
  }
  if (input.plannedEntry) {
    if (input.status === 'running') {
      return { kind: 'attach_live' };
    }
    if (input.plannedEntry.reason === 'pending_native_request' && input.requestsCount === 0) {
      return { kind: 'bridge_native_request', entry: input.plannedEntry };
    }
    if (input.plannedEntry.reason === 'active_turn') {
      if (input.status === 'failed' && input.error && quotaFailurePattern.test(input.error)) {
        return { kind: 'normal' };
      }
      return { kind: 'resume_planned_restart', entry: input.plannedEntry };
    }
    return { kind: 'normal' };
  }
  if (
    input.reconcile
    && input.wasRunningBeforeObserve
    && !input.hadPendingRequestsBeforeObserve
    && input.status === 'completed'
    && input.statusSource === 'replayed_heuristic'
  ) {
    return { kind: 'coerce_interrupted' };
  }
  return { kind: 'normal' };
}

export class ActorReconciler {
  private readonly sweeps = new Map<string, Promise<void>>();
  private readonly sweepConcurrency = 4;
  private readonly settledCompletedAt = new Map<string, number>();
  private readonly pendingThreadReleases = new Set<string>();
  private readonly pendingArchivedThreadReleases = new Map<string, { actorId: string; route: ExecutionRoute }>();
  private readonly releasingArchivedThreads = new Set<string>();
  private readonly terminatedInterruptTurns = new Map<string, string>();
  private readonly slots: WorkerSlotScheduler;
  private urgentCursor = 0;
  private sweepCursor = 0;

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly feishu: FeishuPort,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: ProjectCommandService,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly outbox: OutboxDispatcher,
    private readonly interrupts: InterruptManager,
    private readonly mailbox: MailboxDriver,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly plannedRestart: PlannedRestartStore = new PlannedRestartStore(
      config.dataDir,
      note => reportProblem('planned-restart', note),
    ),
    private readonly onTickEnd?: () => Promise<void> | void,
  ) {
    this.slots = new WorkerSlotScheduler(config);
  }

  private resolveWorkerRouteFor(
    task: Task,
    memberships?: ReadonlyMap<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }>,
  ): ExecutionRoute | null {
    const role = memberships ? memberships.get(task.id)?.role : this.store.actors.membership(task.id)?.role;
    if (role !== 'worker') return null;
    if (task.threadId && task.threadBackend) {
      return this.prompts.threadRoute(task);
    }
    const profile = task.workerExecution?.profile ?? this.projects.executionProfile(task.id);
    return profile ? executionProfileRoute(profile) : null;
  }

  private resolveWorkerRoute(task: Task): ExecutionRoute | null {
    return this.resolveWorkerRouteFor(task);
  }

  private clearStaleQueuedReason(task: Task): void {
    if (!isWorkerSlotQueuedReason(task.reason)) return;
    task.reason = null;
    this.persist(task);
  }

  private hasPendingUserFollowUp(taskId: string): boolean {
    if (!this.store.mailbox.hasInputs(taskId, { statuses: ['pending'], origin: 'user' })) {
      return false;
    }
    return this.mailbox.pendingInputs(taskId)
      .some(input => input.status === 'pending' && input.origin === 'user');
  }

  private activeDeliveryBatchWorkerIds(): Set<string> {
    const ids = new Set<string>();
    for (const entry of this.store.projects.activeBusinessWorkerSummaries()) {
      if (entry.deliveryState === 'dispatched' || isBatchDeliveryTaskText(entry.title)) {
        ids.add(entry.workerId);
      }
    }
    return ids;
  }

  private isDeliveryBatchWorker(task: Task, activeBatchWorkerIds?: ReadonlySet<string>): boolean {
    if (task.accessMode === 'read-only') return false;
    const dispatchTitle = task.source.kind === 'dispatch' ? task.source.title : undefined;
    if (
      isBatchDeliveryTaskText(dispatchTitle)
      || isBatchDeliveryTaskText(task.source.prompt)
    ) {
      return true;
    }
    if (activeBatchWorkerIds) {
      return activeBatchWorkerIds.has(task.id);
    }
    const projectId = task.source.projectId;
    if (projectId) {
      const biz = this.store.projects.activeBusinessSummaryForWorker(projectId, task.id);
      if (biz && (biz.deliveryState === 'dispatched' || isBatchDeliveryTaskText(biz.title))) {
        return true;
      }
    }
    return false;
  }

  private workerSlotPriority(
    taskId: string,
    preloadedTask?: Task | null,
    activeBatchWorkerIds?: ReadonlySet<string>,
  ): WorkerSlotPriority {
    if (this.hasPendingUserFollowUp(taskId)) {
      return 'user_followup';
    }
    const task = preloadedTask ?? this.store.actors.findTask(taskId);
    if (task && this.isDeliveryBatchWorker(task, activeBatchWorkerIds)) {
      return 'delivery_batch';
    }
    return 'normal';
  }

  private buildSlotContext(targetRouteKey: string): WorkerSlotCheckContext {
    const now = Date.now();
    const tasks = this.store.actors.tasks();
    const memberships = this.store.actors.allMemberships();
    const runningTaskIds = new Set<string>();
    const pendingUserFollowUpTaskIds = new Set<string>();
    const pendingDeliveryBatchTaskIds = new Set<string>();
    let activeBatchWorkerIds: Set<string> | null = null;

    for (const candidate of tasks) {
      const route = this.resolveWorkerRouteFor(candidate, memberships);
      if (!route || executionRouteKey(route.backend, route.node) !== targetRouteKey) continue;

      if (candidate.status === 'running' && candidate.executionStatus === 'running') {
        runningTaskIds.add(candidate.id);
        continue;
      }
      if (candidate.status === 'paused' || candidate.status === 'failed') continue;
      if (candidate.recovery.nextAttemptAt !== null && candidate.recovery.nextAttemptAt > now) continue;

      const hasPendingInput = this.store.mailbox.hasInputs(candidate.id, { statuses: ['pending'] });
      const isQueuedOrPending = this.slots.queuedEntry(candidate.id) !== null
        || isWorkerSlotQueuedReason(candidate.reason)
        || candidate.status === 'pending'
        || hasPendingInput;
      if (!isQueuedOrPending) continue;

      if (this.mailbox.hasUnknownInput(candidate)) continue;
      if (hasPendingInput && this.hasPendingUserFollowUp(candidate.id)) {
        pendingUserFollowUpTaskIds.add(candidate.id);
        continue;
      }
      activeBatchWorkerIds ??= this.activeDeliveryBatchWorkerIds();
      if (this.isDeliveryBatchWorker(candidate, activeBatchWorkerIds)) {
        if (this.store.actors.isCompleted(candidate.id) && !this.hasPostCompletionContinuation(candidate.id, false)) {
          continue;
        }
        pendingDeliveryBatchTaskIds.add(candidate.id);
      }
    }

    return { runningTaskIds, pendingUserFollowUpTaskIds, pendingDeliveryBatchTaskIds, now };
  }

  workerSlotStatus(): WorkerRouteSlotSnapshot[] {
    const tasks = this.store.actors.tasks();
    const memberships = this.store.actors.allMemberships();
    this.slots.pruneMissing(new Set(tasks.map(task => task.id)));
    return this.slots.snapshot(tasks, memberships, task => this.resolveWorkerRouteFor(task, memberships));
  }

  needsSlotReleaseAdvance(taskId: string, route: ExecutionRoute): boolean {
    if (this.store.actors.membership(taskId)?.role !== 'worker') return false;
    const routeKey = executionRouteKey(route.backend, route.node);
    if (this.slots.hasQueuedForRoute(routeKey)) return true;
    return this.slots.limitFor(route) !== null;
  }

  onWorkerSlotReleased(taskId: string): void {
    const task = this.store.actors.findTask(taskId);
    if (!task) return;
    const route = this.resolveWorkerRoute(task);
    if (!route) return;
    this.scheduleQueuedWorkers(executionRouteKey(route.backend, route.node));
  }

  scheduleQueuedWorkers(
    routeKey?: string,
    options?: { excludeTaskId?: string; userFollowUpOnly?: boolean; prioritizedOnly?: boolean },
  ): void {
    if (this.lifecycle.isStopping() || this.lifecycle.isDraining?.() || (this.lifecycle.isStarted() && !this.lifecycle.isRunning())) return;
    const now = Date.now();
    const tasks = this.store.actors.tasks();
    const memberships = this.store.actors.allMemberships();
    this.slots.pruneMissing(new Set(tasks.map(task => task.id)));

    const activeByRoute = new Map<string, Set<string>>();
    const routeObjByKey = new Map<string, ExecutionRoute>();
    const candidatesByRoute = new Map<string, Array<{
      task: Task;
      priority: WorkerSlotPriority;
      sortTime: number;
      order: number;
    }>>();
    let activeBatchWorkerIds: Set<string> | null = null;

    for (let index = 0; index < tasks.length; index++) {
      const task = tasks[index]!;
      const route = this.resolveWorkerRouteFor(task, memberships);
      if (!route) continue;
      const key = executionRouteKey(route.backend, route.node);
      if (routeKey !== undefined && key !== routeKey) continue;
      routeObjByKey.set(key, route);

      if (task.status === 'running' && task.executionStatus === 'running') {
        let active = activeByRoute.get(key);
        if (!active) {
          active = new Set<string>();
          activeByRoute.set(key, active);
        }
        active.add(task.id);
        continue;
      }

      if (task.id === options?.excludeTaskId) continue;
      if (task.status === 'paused' || task.status === 'failed') continue;
      if (task.recovery.nextAttemptAt !== null && task.recovery.nextAttemptAt > now) continue;

      const queuedEntry = this.slots.queuedEntry(task.id);
      const hasRawPendingInput = this.store.mailbox.hasInputs(task.id, { statuses: ['pending'] });
      if (
        queuedEntry === null
        && !isWorkerSlotQueuedReason(task.reason)
        && task.status !== 'pending'
        && !hasRawPendingInput
      ) {
        continue;
      }
      if (this.mailbox.hasUnknownInput(task)) continue;

      const pending = hasRawPendingInput ? this.mailbox.pendingInputs(task.id) : [];
      const hasPendingInput = pending.some(input => input.status === 'pending');
      if (this.store.actors.isCompleted(task.id)) {
        if (!this.hasPostCompletionContinuation(task.id, false)) continue;
      }

      const isQueuedOrPending = queuedEntry !== null
        || isWorkerSlotQueuedReason(task.reason)
        || task.status === 'pending'
        || hasPendingInput;
      if (!isQueuedOrPending) continue;

      const isUserFollowUp = pending.some(input => input.status === 'pending' && input.origin === 'user');
      let priority: WorkerSlotPriority;
      if (isUserFollowUp) {
        priority = 'user_followup';
      } else {
        activeBatchWorkerIds ??= this.activeDeliveryBatchWorkerIds();
        priority = this.isDeliveryBatchWorker(task, activeBatchWorkerIds)
          ? 'delivery_batch'
          : 'normal';
      }
      if (options?.userFollowUpOnly && priority !== 'user_followup') continue;
      if (options?.prioritizedOnly && priority === 'normal') continue;

      const sortTime = queuedEntry && queuedEntry.routeKey === key ? queuedEntry.queuedAt : task.createdAt;
      const list = candidatesByRoute.get(key) ?? [];
      list.push({ task, priority, sortTime, order: index });
      candidatesByRoute.set(key, list);
    }

    for (const [key, candidates] of candidatesByRoute) {
      const route = routeObjByKey.get(key);
      if (!route) continue;
      const limit = this.slots.limitFor(route);
      const active = new Set<string>(activeByRoute.get(key) ?? []);
      for (const id of this.slots.reservedFor(key)) active.add(id);
      let activeCount = active.size;

      candidates.sort((left, right) => {
        const leftRank = workerSlotPriorityRank(left.priority);
        const rightRank = workerSlotPriorityRank(right.priority);
        if (leftRank !== rightRank) return leftRank - rightRank;
        if (left.sortTime !== right.sortTime) return left.sortTime - right.sortTime;
        return left.order - right.order;
      });

      const pendingUserCount = candidates.filter(candidate => candidate.priority === 'user_followup').length;
      const pendingDeliveryBatchCount = candidates.filter(candidate => candidate.priority === 'delivery_batch').length;
      let launchedUsers = 0;
      let launchedDeliveryBatches = 0;

      for (const candidate of candidates) {
        if (this.lanes.has(candidate.task.id)) continue;
        if (limit !== null) {
          if (candidate.priority === 'user_followup') {
            if (activeCount >= limit + 1) continue;
            launchedUsers += 1;
          } else if (candidate.priority === 'delivery_batch') {
            const remainingUsers = Math.max(0, pendingUserCount - launchedUsers);
            if (activeCount + remainingUsers >= limit) continue;
            launchedDeliveryBatches += 1;
          } else {
            const remainingUsers = Math.max(0, pendingUserCount - launchedUsers);
            const remainingDeliveryBatches = Math.max(0, pendingDeliveryBatchCount - launchedDeliveryBatches);
            if (activeCount + remainingUsers + remainingDeliveryBatches >= limit) continue;
          }
        }
        activeCount += 1;
        void this.lanes.run(candidate.task.id, () => this.advance(candidate.task.id))
          .catch(error => this.reportProblem(candidate.task.id, error));
      }
    }
  }

  private hasUncertainDurableOperations(actorId: string): boolean {
    if (!this.store.db.isAvailable()) return false;
    return this.store.db.prepare(
      "SELECT 1 FROM durable_operations WHERE actor_id = ? AND status IN ('attempting', 'uncertain') LIMIT 1",
    ).get(actorId) !== undefined;
  }

  private hasUncertainThreadOperations(actorId: string): boolean {
    if (!this.store.db.isAvailable()) return false;
    return this.store.db.prepare(
      "SELECT 1 FROM durable_operations WHERE actor_id = ? AND status IN ('attempting', 'uncertain') AND (kind = 'thread' OR kind LIKE 'thread:%') LIMIT 1",
    ).get(actorId) !== undefined;
  }

  private hasActorSafetyLock(task: Task): boolean {
    if (this.mailbox.hasUnknownInput(task)) return true;
    if (this.store.outbox.approvals(task.id).some(item => item.status === 'processing' || item.status === 'uncertain')) return true;
    if (this.hasUncertainDurableOperations(task.id)) return true;
    return false;
  }

  private isRetryableRecoveryFailure(task: Task, error: unknown): boolean {
    if (error instanceof InvalidExecutionProfileError) return false;
    if (error instanceof ExecutionBackendMismatchError) return false;
    if (!this.store.actors.membership(task.id) || !this.projects.config(task.id)) return false;
    const message = errorMessage(error);
    if (/Task is not registered in a project|Task does not belong to this project|Formal execution requires|execution project is unavailable|Task has no execution role/i.test(message)) {
      return false;
    }
    if (!task.threadId && (this.hasUncertainThreadOperations(task.id) || /操作结果不确定.*未重复创建/.test(message))) {
      return false;
    }
    if (!task.threadId && !isRetryableCreationError(error)) {
      return false;
    }
    return true;
  }

  hasActiveSweeps(): boolean {
    return this.sweeps.size > 0;
  }

  persist(task: Task): void {
    const latest = this.store.actors.task(task.id);
    task.chatId = latest.chatId;
    if (JSON.stringify({ ...latest, updatedAt: undefined }) === JSON.stringify({ ...task, updatedAt: undefined })) {
      task.updatedAt = latest.updatedAt;
      return;
    }
    task.updatedAt = Date.now();
    this.store.actors.saveTask(task);
  }

  assertActiveTask(taskId: string, identity: TurnIdentity): void {
    const task = this.store.actors.task(taskId);
    this.prompts.requireMember(task);
    if (this.lifecycle.isStopping() || ['paused', 'failed'].includes(task.status) || task.threadId !== identity.threadId
      || !this.executionRouter.isActiveTurn(identity)) {
      throw new Error('Capability requires the original active task turn');
    }
  }

  async inspect(threadId: string): Promise<ExecutionSnapshot> {
    const task = this.store.actors.taskForThread(threadId);
    if (!task) throw new Error('Unbound Thread');
    const instructions = await this.prompts.instructions(task);
    const profile = this.prompts.executionProfile(task);
    this.prompts.assertThreadRouteMatches(task, profile);
    const role = this.store.actors.membership(task.id)?.role;
    const cwd = this.prompts.executionDirectory(task);
    return this.executionRouter.inspect(threadId, instructions, profile.model, profile.reasoningEffort, task.id, role, cwd);
  }

  async observation(task: Task, reconcile = false): Promise<ExecutionSnapshot | RunningActivity> {
    if (!task.threadId) throw new Error('Unbound Thread');
    if (!reconcile && task.executionStatus === 'running' && !this.mailbox.hasUnknownInput(task)
      && !this.store.outbox.approvals(task.id).some(approval => approval.status === 'processing' || approval.status === 'uncertain')) {
      const profile = this.prompts.executionProfile(task);
      this.prompts.assertThreadRouteMatches(task, profile);
      const role = this.store.actors.membership(task.id)?.role;
      const cwd = this.prompts.executionDirectory(task);
      const activity = await this.executionRouter.activity(
        task.threadId,
        await this.prompts.instructions(task),
        profile.model,
        profile.reasoningEffort,
        task.id,
        role,
        cwd,
      );
      if (activity.kind === 'running') return activity;
    }
    return this.inspect(task.threadId);
  }

  fault(task: Task, error: unknown, turnId: string | null = task.turnId): void {
    const message = errorMessage(error);
    task.executionStatus = 'unknown';
    task.reason = message;
    task.recovery.lastError = message;
    task.recovery.interruptedTurnId = turnId;
    if (task.recovery.attempts >= this.config.recovery.maxAttempts || !this.isRetryableRecoveryFailure(task, error)) {
      task.status = 'failed';
      task.recovery.nextAttemptAt = null;
      task.recovery.lastUserInputSeq = this.store.mailbox.inputs(task.id)
        .filter(input => isContinuationProvenance(input.provenance))
        .at(-1)?.seq ?? 0;
      this.outbox.notify(task, `任务恢复已停止，保留现场。\n${message}`, `recovery-exhausted:${sha256Hex(message)}`);
    } else {
      const delayMs = recoveryBackoffDelayMs(
        this.config.recovery.retryDelayMs,
        task.recovery.attempts,
        this.config.recovery.maxRetryDelayMs,
      );
      task.recovery.nextAttemptAt = Date.now() + delayMs;
    }
    this.persist(task);
    this.reportProblem(task.id, error);
  }

  async openGroup(taskId: string): Promise<string> {
    let chatId = '';
    await this.lanes.run(taskId, async () => {
      const previous = this.store.actors.task(taskId);
      let activeTurnId = previous.executionStatus === 'running' ? previous.turnId : null;
      if (!previous.chatId && previous.threadId && activeTurnId) {
        const snapshot = await this.observation(previous);
        this.outbox.publishWorkerSnapshot(previous, snapshot);
        activeTurnId = ('kind' in snapshot ? snapshot.kind : snapshot.status) === 'running' ? snapshot.turnId : null;
      }
      chatId = await this.groups.open(taskId);
      const task = this.store.actors.task(taskId);
      if (task.threadId && activeTurnId && activeTurnId !== task.lastHandledTurnId) {
        const turn = this.outbox.workerChatTurn(task, task.threadId, activeTurnId);
        if (turn) this.store.transaction(() => turn.start());
      }
      await this.outbox.flush(task);
      assertGroupBinding(this.store, taskId, chatId);
    });
    return chatId;
  }

  private hasPostCompletionContinuation(taskId: string, includeHeld: boolean): boolean {
    const watermark = this.store.actors.latestCompletionWatermark(taskId);
    const minSeq = watermark?.inboxSequence ?? 0;
    return this.mailbox.pendingInputs(taskId).some(
      input => input.seq > minSeq
        && (input.status === 'pending' || (includeHeld && input.status === 'held'))
        && isOwnerOrControlContinuation(input.provenance),
    );
  }

  private reopenOnInput(taskId: string): boolean {
    if (!this.store.actors.isCompleted(taskId) || this.store.actors.task(taskId).status === 'paused') return false;
    if (!this.hasPostCompletionContinuation(taskId, true)) return false;
    this.terminatedInterruptTurns.delete(taskId);
    this.store.actors.reopenCompletion(taskId);
    return true;
  }

  private threadReleaseDecision(task: Task): ThreadReleaseDecision {
    if (!task.threadId || this.store.actors.membership(task.id)?.role !== 'worker') {
      return { kind: 'keep' };
    }
    if (task.executionStatus === 'running') return { kind: 'keep' };
    if (this.store.outbox.approvals(task.id).some(approval =>
      approval.status === 'pending' || approval.status === 'processing' || approval.status === 'uncertain')) {
      return { kind: 'keep' };
    }
    if (this.mailbox.hasUnknownInput(task)) return { kind: 'keep' };
    if (this.store.actors.isCompleted(task.id)) {
      if (this.hasPostCompletionContinuation(task.id, task.status !== 'paused')) return { kind: 'keep' };
      return { kind: 'release', reason: 'worker_completed', threadId: task.threadId };
    }
    if (this.store.actors.isBusinessTaskHistorical(task.id)) {
      if (this.store.mailbox.hasInputs(task.id, { statuses: ['pending', 'delivering', 'uncertain'] })) {
        return { kind: 'keep' };
      }
      return { kind: 'release', reason: 'business_task_historical', threadId: task.threadId };
    }
    return { kind: 'keep' };
  }

  private async releaseTerminalThread(task: Task): Promise<boolean> {
    const decision = this.threadReleaseDecision(task);
    if (decision.kind !== 'release') {
      this.pendingThreadReleases.delete(task.id);
      return false;
    }
    const route = this.prompts.threadRoute(task);
    if (!this.executionRouter.hasBackend(route.backend, route.node)) {
      this.pendingThreadReleases.delete(task.id);
      return true;
    }
    try {
      await this.executionRouter.releaseThread(decision.threadId);
      this.pendingThreadReleases.delete(task.id);
      return true;
    } catch (error) {
      this.pendingThreadReleases.add(task.id);
      this.reportProblem(task.id, error);
      return false;
    }
  }

  private async releaseArchivedThread(actorId: string, threadId: string, route: ExecutionRoute): Promise<boolean> {
    if (this.releasingArchivedThreads.has(threadId)) return false;
    if (!this.executionRouter.hasBackend(route.backend, route.node)) {
      this.pendingArchivedThreadReleases.delete(threadId);
      return true;
    }
    this.releasingArchivedThreads.add(threadId);
    try {
      await this.executionRouter.releaseThread(threadId);
      this.pendingArchivedThreadReleases.delete(threadId);
      return true;
    } catch (error) {
      this.pendingArchivedThreadReleases.set(threadId, { actorId, route });
      this.reportProblem(actorId, error);
      return false;
    } finally {
      this.releasingArchivedThreads.delete(threadId);
    }
  }

  needsTurnEndAdvance(taskId: string): boolean {
    if (this.store.actors.membership(taskId)?.role !== 'worker') return false;
    return this.store.actors.isCompleted(taskId) || this.store.actors.isBusinessTaskHistorical(taskId);
  }

  async advance(id: string, reconcile = false): Promise<void> {
    this.reopenOnInput(id);
    let task = this.store.actors.task(id);
    const isWorker = this.store.actors.membership(id)?.role === 'worker';
    const initialRoute = isWorker ? this.resolveWorkerRoute(task) : null;
    const initialRouteKey = initialRoute ? executionRouteKey(initialRoute.backend, initialRoute.node) : null;
    const wasOccupyingSlot = isWorker && task.status === 'running' && task.executionStatus === 'running';
    let reservedRouteKey: string | null = null;

    const acquireWorkerSlotIfNeeded = (currentTask: Task): boolean => {
      if (!isWorker) return true;
      if (reservedRouteKey !== null) return true;
      const route = this.resolveWorkerRoute(currentTask);
      if (!route) return true;
      const routeKey = executionRouteKey(route.backend, route.node);
      const priority = this.workerSlotPriority(currentTask.id, currentTask);
      const decision = this.slots.tryAcquire(currentTask.id, route, priority, this.buildSlotContext(routeKey));
      if (decision.kind === 'acquired') {
        if (decision.reserved) {
          reservedRouteKey = decision.routeKey;
        }
        return true;
      }
      const queuedReason = formatWorkerSlotQueuedReason(
        decision.routeKey,
        decision.activeCount,
        decision.limit,
        decision.priority,
      );
      if (currentTask.reason !== queuedReason) {
        currentTask.reason = queuedReason;
        this.persist(currentTask);
      }
      if (decision.preemptedByUserFollowUp) {
        this.scheduleQueuedWorkers(decision.routeKey, { excludeTaskId: currentTask.id, userFollowUpOnly: true });
      } else if (decision.preemptedByDeliveryBatch) {
        this.scheduleQueuedWorkers(decision.routeKey, { excludeTaskId: currentTask.id, prioritizedOnly: true });
      }
      return false;
    };

    try {
      if (this.threadReleaseDecision(task).kind === 'release') {
        this.slots.clearQueued(id);
        this.clearStaleQueuedReason(task);
        await this.releaseTerminalThread(task);
        await this.outbox.flush(this.store.actors.task(id));
        return;
      }
      this.pendingThreadReleases.delete(id);
      const completed = this.store.actors.isCompleted(id);
      if (completed && task.executionStatus !== 'running') {
        this.slots.clearQueued(id);
        this.clearStaleQueuedReason(task);
        await this.outbox.flush(this.store.actors.task(id));
        return;
      }
      try {
        this.prompts.requireMember(task);
        if (task.status === 'failed' && this.store.mailbox.inputs(task.id, { statuses: ['pending'] }).some(input =>
          isOwnerOrControlContinuation(input.provenance)
          && (task.recovery.lastUserInputSeq === null ? input.message.createdAt > task.updatedAt : input.seq > task.recovery.lastUserInputSeq))) {
          task.status = task.threadId ? 'idle' : 'pending';
          task.reason = null;
          task.recovery = recoveryState();
          this.persist(task);
          for (const input of this.store.mailbox.inputs(task.id)) if (input.status === 'held') this.store.mailbox.markInput(input.id, 'pending');
        }
        if (task.status === 'paused') {
          this.slots.clearQueued(id);
          for (const input of this.store.mailbox.inputs(task.id)) if (input.status === 'pending') this.store.mailbox.markInput(input.id, 'held');
          if (this.threadReleaseDecision(task).kind === 'release') {
            await this.releaseTerminalThread(task);
          }
          await this.outbox.flush(task);
          return;
        }
        if (task.status === 'failed') {
          this.slots.clearQueued(id);
          await this.outbox.flush(task);
          return;
        }
        if (task.recovery.nextAttemptAt !== null && Date.now() < task.recovery.nextAttemptAt) {
          this.slots.clearQueued(id);
          await this.outbox.flush(task);
          return;
        }
        if (reconcile && !this.plannedRestart.isLoaded()) {
          await this.plannedRestart.load();
        }
        const needsSetup = task.status === 'pending'
          || (task.status === 'idle' && !task.threadId && this.mailbox.pendingInputs(task.id).some(input => input.status === 'pending'))
          || (task.status === 'running' && !task.threadId && Boolean(this.plannedRestart.get(task.id)));
        if (needsSetup && !task.threadId) {
          if (!acquireWorkerSlotIfNeeded(task)) {
            await this.outbox.flush(this.store.actors.task(id));
            return;
          }
        }
        if (task.recovery.nextAttemptAt !== null) {
          task.recovery.attempts++;
          task.recovery.nextAttemptAt = null;
          this.persist(task);
          if (task.chatId) {
            try { await this.feishu.verifyGroup(task.chatId); }
            catch (error) {
              if (error instanceof TaskGroupUnavailable) {
                this.groups.retire(task);
                task = this.store.actors.task(id);
              } else {
                throw error;
              }
            }
          }
          if (task.threadId) {
            const route = this.prompts.threadRoute(task);
            await this.executionRouter.recover(route.backend, route.node);
          } else {
            const route = this.prompts.executionRoute(task);
            if (this.executionRouter.hasBackend(route.backend, route.node)) {
              await this.executionRouter.recover(route.backend, route.node);
            }
          }
          reconcile = true;
        }
        if (needsSetup && !await this.mailbox.setup(task, target => this.persist(target))) {
          await this.outbox.flush(this.store.actors.task(id));
          return;
        }
        task = this.store.actors.task(id);
        if (task.threadId) {
          let snapshot = await this.observation(task, reconcile);
          await this.interrupts.processApprovals(task, snapshot);
          let observationResult = await this.observe(task, snapshot, reconcile);
          task = this.store.actors.task(id);
          if (completed && task.threadId && task.executionStatus === 'running') {
            const watermark = this.store.actors.latestCompletionWatermark(id);
            const activeTurnId = ('kind' in snapshot ? snapshot.turnId : snapshot.turnId) ?? task.turnId;
            if (
              watermark?.outcome === 'terminated'
              && activeTurnId
              && !this.hasPostCompletionContinuation(id, task.status !== 'paused')
              && this.terminatedInterruptTurns.get(id) !== activeTurnId
            ) {
              this.terminatedInterruptTurns.set(id, activeTurnId);
              try {
                await this.executionRouter.interrupt({ threadId: task.threadId, turnId: activeTurnId });
              } catch (error) {
                if (!(error instanceof TurnChangedError)) {
                  this.terminatedInterruptTurns.delete(id);
                  this.reportProblem(`terminate-interrupt:${id}`, error);
                }
              }
              snapshot = await this.inspect(task.threadId);
              observationResult = await this.observe(task, snapshot, false);
              task = this.store.actors.task(id);
            }
          } else if (!completed || task.executionStatus !== 'running') {
            this.terminatedInterruptTurns.delete(id);
          }
          if (this.threadReleaseDecision(task).kind === 'release') {
            this.slots.clearQueued(id);
            this.clearStaleQueuedReason(task);
            await this.releaseTerminalThread(task);
            await this.outbox.flush(this.store.actors.task(id));
            return;
          }
          const rotatedThreadId = task.threadId;
          const rotatedRoute = task.threadBackend ? this.prompts.threadRoute(task) : null;
          if (this.projects.rotateIfThresholdReached(task)) {
            if (rotatedThreadId && rotatedRoute) {
              await this.releaseArchivedThread(task.id, rotatedThreadId, rotatedRoute);
            }
            await this.outbox.flush(this.store.actors.task(id));
            return;
          }
          if (
            !completed
            && !this.lifecycle.isDraining?.()
            && (observationResult.decision.kind === 'normal' || observationResult.decision.kind === 'coerce_interrupted')
            && ['interrupted', 'failed'].includes(observationResult.effectiveStatus)
            && task.status === 'running'
            && snapshot.turnId
            && !this.mailbox.hasUnknownInput(task)
            && !this.mailbox.pendingInputs(task.id).some(input => input.status === 'pending' && isContinuationProvenance(input.provenance))
          ) {
            if (task.recovery.interruptedTurnId !== snapshot.turnId) {
              this.fault(task, new Error('已确认原执行中断，等待有限恢复'), snapshot.turnId);
            } else {
              this.store.mailbox.receive(task.id, {
                id: `recovery:${snapshot.turnId}:${task.recovery.attempts}`,
                chatId: task.chatId ?? '',
                senderId: 'runtime:recovery',
                chatType: 'group',
                text: 'The previous execution was confirmed interrupted. Reconcile existing work and effects before continuing the assigned work. Preserve prior decisions and authorization. Do not replay effects whose outcomes are unknown.',
                attachments: [],
                createdAt: Date.now(),
              }, 'resume', { kind: 'recovery', previousTurnId: snapshot.turnId });
            }
          }
        }
        task = this.store.actors.task(id);
        if (!completed && task.recovery.nextAttemptAt === null) {
          const needsStartTurnSlot = isWorker
            && task.executionStatus !== 'running'
            && !this.mailbox.hasUnknownInput(task)
            && this.mailbox.pendingInputs(task.id).some(input => input.status === 'pending');
          if (needsStartTurnSlot && !acquireWorkerSlotIfNeeded(task)) {
            await this.outbox.flush(this.store.actors.task(id));
            return;
          }
          await this.mailbox.drain(task, {
            inspect: threadId => this.inspect(threadId),
            observation: (target, rec) => this.observation(target, rec),
            persist: target => this.persist(target),
          });
          const postDrain = this.store.actors.task(id);
          if (postDrain.executionStatus !== 'running') {
            this.clearStaleQueuedReason(postDrain);
          }
        }
      } catch (error) {
        if (this.lifecycle.isStopping()) return;
        task = this.store.actors.task(id);
        if (task.status !== 'paused') this.fault(task, error);
        else this.reportProblem(id, error);
      }
      await this.outbox.flush(this.store.actors.task(id));
    } finally {
      if (reservedRouteKey !== null) {
        this.slots.releaseReservation(reservedRouteKey, id);
      }
      if (isWorker && !this.lifecycle.isStopping()) {
        const after = this.store.actors.findTask(id);
        const isNowOccupyingSlot = Boolean(after && after.status === 'running' && after.executionStatus === 'running');
        if (isNowOccupyingSlot) {
          this.slots.clearQueued(id);
        }
        const releasedKey = reservedRouteKey ?? (wasOccupyingSlot ? initialRouteKey : null);
        if (releasedKey !== null && !isNowOccupyingSlot) {
          this.scheduleQueuedWorkers(releasedKey);
        }
      }
    }
  }

  private async observe(
    task: Task,
    snapshot: ExecutionSnapshot | RunningActivity,
    reconcile: boolean,
  ): Promise<{ effectiveStatus: ExecutionSnapshot['status']; decision: RestartReconciliationDecision }> {
    const rawStatus = 'kind' in snapshot ? snapshot.kind : snapshot.status;
    const error = 'error' in snapshot ? snapshot.error : null;
    const statusSource = 'statusSource' in snapshot ? snapshot.statusSource : undefined;
    const previousStatus = task.executionStatus;
    const previousTurnId = task.lastHandledTurnId;
    const wasRunningBeforeObserve = task.status === 'running' || task.executionStatus === 'running';
    const waitingForRequest = task.requests.length > 0;
    const oldRequests = new Set(task.requests.map(request => `${request.connectionEpoch}:${request.id}`));
    const planned = this.plannedRestart.get(task.id);
    const hasSafetyLock = this.hasActorSafetyLock(task);
    const decision = computeRestartReconciliation({
      status: rawStatus,
      error,
      statusSource,
      requestsCount: snapshot.requests.length,
      wasRunningBeforeObserve,
      hadPendingRequestsBeforeObserve: waitingForRequest,
      reconcile,
      plannedEntry: planned?.entry ?? null,
      hasSafetyLock,
    });
    const effectiveStatus: ExecutionSnapshot['status'] = decision.kind === 'coerce_interrupted'
      ? 'interrupted'
      : (decision.kind === 'bridge_native_request' || decision.kind === 'resume_planned_restart')
        ? (rawStatus === 'completed' || rawStatus === 'idle' ? 'interrupted' : rawStatus)
        : rawStatus;

    task.turnId = snapshot.turnId;
    task.executionStatus = effectiveStatus;
    task.requests = snapshot.requests;

    if (decision.kind === 'bridge_native_request' || decision.kind === 'resume_planned_restart') {
      if (!('kind' in snapshot) && snapshot.outputs.length > 0) {
        const progressOnly: ExecutionSnapshot = {
          ...snapshot,
          status: 'running',
          outputs: snapshot.outputs.map(output => ({ ...output, phase: 'progress' as const })),
        };
        this.outbox.publishWorkerSnapshot(task, progressOnly);
      }
    } else if (decision.kind === 'coerce_interrupted') {
      this.outbox.publishWorkerSnapshot(
        task,
        'kind' in snapshot ? snapshot : { ...snapshot, status: 'interrupted' },
      );
    } else {
      this.outbox.publishWorkerSnapshot(task, snapshot);
      const processOutputs = !('kind' in snapshot) && (snapshot.turnId !== previousTurnId || previousStatus !== rawStatus);
      for (const output of processOutputs ? snapshot.outputs : []) {
        if (output.threadId !== task.threadId) throw new Error('Agent output thread identity changed');
        if (output.phase !== 'final' || 'kind' in snapshot) continue;
        if (output.text.trim() && this.store.actors.lastFinalSummary(task.id) !== output.text) {
          this.store.actors.setLastFinalSummary(task.id, output.text);
        }
      }
    }

    await this.interrupts.syncRequests(task, snapshot, oldRequests, effectiveStatus, target => this.persist(target));
    if (task.status === 'paused') {
      if (planned) await this.plannedRestart.consume(task.id);
      this.persist(task);
      return { effectiveStatus, decision: { kind: 'normal' } };
    }

    if (decision.kind === 'attach_live') {
      await this.plannedRestart.consume(task.id);
      if (task.status !== 'failed') task.status = 'running';
      task.reason = null;
      task.recovery = recoveryState();
      this.persist(task);
      return { effectiveStatus, decision };
    }

    if (decision.kind === 'bridge_native_request') {
      await this.plannedRestart.consume(task.id);
      if (task.status !== 'failed') task.status = 'running';
      task.reason = null;
      task.recovery = recoveryState();
      this.persist(task);
      const previousRefTurnId = decision.entry.turnId ?? task.turnId ?? task.lastHandledTurnId ?? 'unbound';
      this.store.mailbox.receive(
        task.id,
        {
          id: `planned-restart-approval:${planned!.restartId}:${task.id}`,
          chatId: task.chatId ?? '',
          senderId: 'runtime:planned-restart',
          chatType: 'group',
          text: buildNativeRequestBridgePrompt(decision.entry),
          attachments: [],
          createdAt: Date.now(),
        },
        'resume',
        { kind: 'recovery', previousTurnId: previousRefTurnId },
      );
      return { effectiveStatus, decision };
    }

    if (decision.kind === 'resume_planned_restart') {
      await this.plannedRestart.consume(task.id);
      if (task.status !== 'failed') task.status = 'running';
      task.reason = null;
      task.recovery = recoveryState();
      this.persist(task);
      const hasPendingContinuation = this.mailbox.pendingInputs(task.id)
        .some(input => input.status === 'pending' && isContinuationProvenance(input.provenance));
      if (!hasPendingContinuation) {
        const previousRefTurnId = decision.entry.turnId ?? task.turnId ?? task.lastHandledTurnId ?? 'unbound';
        this.store.mailbox.receive(
          task.id,
          {
            id: `planned-restart:${planned!.restartId}:${task.id}`,
            chatId: task.chatId ?? '',
            senderId: 'runtime:planned-restart',
            chatType: 'group',
            text: buildPlannedRestartResumePrompt(decision.entry),
            attachments: [],
            createdAt: Date.now(),
          },
          'resume',
          { kind: 'recovery', previousTurnId: previousRefTurnId },
        );
      }
      return { effectiveStatus, decision };
    }

    if (decision.kind === 'coerce_interrupted') {
      if (task.status !== 'failed') task.status = 'running';
      this.persist(task);
      this.projects.observe(task, `execution:${snapshot.turnId}:interrupted`, 'interrupted', 'execution_status');
      return { effectiveStatus, decision };
    }

    if (planned) await this.plannedRestart.consume(task.id);
    if (rawStatus === 'running') {
      if (task.status !== 'failed') task.status = 'running';
      if (!hasSafetyLock) {
        task.reason = null;
        task.recovery = recoveryState();
      }
    } else if (rawStatus === 'completed' || rawStatus === 'idle') {
      if (task.status !== 'failed') task.status = 'idle';
      if (snapshot.turnId && snapshot.turnId !== previousTurnId) this.projects.recordCompletedTurn(task.id, snapshot.turnId);
      task.lastHandledTurnId = snapshot.turnId;
      task.reason = null;
      task.recovery = recoveryState();
    } else if (rawStatus === 'interrupted' && waitingForRequest) {
      task.status = 'idle';
      task.lastHandledTurnId = snapshot.turnId;
      task.recovery = recoveryState();
    } else if (rawStatus === 'failed') {
      task.status = 'running';
      task.reason = error ?? 'Agent execution failed';
    }
    this.persist(task);
    if (rawStatus === 'failed' || rawStatus === 'interrupted') {
      this.projects.observe(task, `execution:${snapshot.turnId}:${rawStatus}`, error ?? rawStatus, 'execution_status');
    }
    return { effectiveStatus, decision };
  }

  private sweep(taskId: string): Promise<void> {
    const existing = this.sweeps.get(taskId);
    if (existing) return existing;
    const work = Promise.resolve().then(async () => {
      const retryRelease = this.pendingThreadReleases.has(taskId);
      if (!retryRelease && this.store.actors.isCompleted(taskId) && this.store.actors.task(taskId).executionStatus !== 'running') {
        const now = Date.now();
        const hasInput = this.store.mailbox.hasInputs(taskId, { statuses: ['pending', 'delivering', 'uncertain', 'failed', 'held'] });
        const hasOutput = this.store.outbox.hasActionableOutputs(taskId, now);
        if (!hasInput && !hasOutput && now - (this.settledCompletedAt.get(taskId) ?? 0) < 10_000) return;
        if (!hasInput && !hasOutput) {
          this.settledCompletedAt.set(taskId, now);
          return;
        }
        this.settledCompletedAt.delete(taskId);
      }
      if (this.lifecycle.isStopping() || this.lanes.has(taskId)) return;
      const task = this.store.actors.task(taskId);
      const now = Date.now();
      if (!retryRelease && task.status === 'failed'
        && !this.store.mailbox.inputs(taskId, { statuses: ['pending'] }).some(input => isOwnerOrControlContinuation(input.provenance)
          && (task.recovery.lastUserInputSeq === null ? input.message.createdAt > task.updatedAt : input.seq > task.recovery.lastUserInputSeq))
        && !this.store.outbox.hasActionableOutputs(taskId, now)) return;
      if (!retryRelease && task.status === 'idle' && task.executionStatus === 'completed'
        && !this.store.mailbox.hasInputs(taskId, { statuses: ['pending', 'delivering', 'uncertain', 'held'] })
        && !this.store.outbox.hasActionableOutputs(taskId, now)
        && !this.store.outbox.approvals(taskId).some(item => ['processing', 'uncertain', 'pending'].includes(item.status))) return;
      await this.lanes.run(taskId, () => this.advance(taskId));
    });
    this.sweeps.set(taskId, work);
    const release = () => { if (this.sweeps.get(taskId) === work) this.sweeps.delete(taskId); };
    void work.then(release, release);
    return work;
  }

  private sweepBatch(
    tasks: Task[],
    memberships?: ReadonlyMap<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }>,
  ): Task[] {
    const running = tasks.filter(task => task.status === 'running' && task.threadId);
    if (running.length <= this.sweepConcurrency) return tasks;
    const urgent = running.filter(task => {
      const member = memberships ? memberships.get(task.id) : this.store.actors.membership(task.id);
      return member?.role === 'coordinator' || this.store.mailbox.hasInputs(task.id, { statuses: ['pending', 'delivering', 'uncertain'] });
    });
    const workers = running.filter(task => !urgent.includes(task));
    const maxUrgentSlots = workers.length > 0 && urgent.length >= this.sweepConcurrency
      ? Math.max(1, this.sweepConcurrency - 1)
      : this.sweepConcurrency;
    const urgentCount = Math.min(maxUrgentSlots, urgent.length);
    const selectedUrgent = Array.from(
      { length: urgentCount },
      (_, offset) => urgent[(this.urgentCursor + offset) % urgent.length]!,
    );
    this.urgentCursor = urgent.length ? (this.urgentCursor + Math.max(1, urgentCount)) % urgent.length : 0;
    const workerSlots = Math.max(0, this.sweepConcurrency - selectedUrgent.length);
    const selectedWorkers = Array.from(
      { length: Math.min(workerSlots, workers.length) },
      (_, offset) => workers[(this.sweepCursor + offset) % workers.length]!,
    );
    this.sweepCursor = workers.length ? (this.sweepCursor + Math.max(1, selectedWorkers.length)) % workers.length : 0;
    const selectedIds = new Set([...selectedUrgent, ...selectedWorkers].map(task => task.id));
    return tasks.filter(task => task.status !== 'running' || !task.threadId || selectedIds.has(task.id));
  }

  private prioritizeTickTasks(
    tasks: Task[],
    memberships: ReadonlyMap<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }> = this.store.actors.allMemberships(),
  ): Task[] {
    const decorated = tasks.map((task, order) => {
      const role = memberships.get(task.id)?.role;
      let tier = 4;
      let sortTime = task.createdAt;
      if (role === 'coordinator') {
        tier = 0;
      } else if (task.status === 'running' && task.executionStatus === 'running') {
        tier = 1;
      } else if (task.status !== 'paused' && task.status !== 'failed') {
        const queued = this.slots.queuedEntry(task.id);
        if (this.hasPendingUserFollowUp(task.id)) {
          tier = 2;
          sortTime = queued?.queuedAt ?? task.createdAt;
        } else if (queued !== null || task.status === 'pending' || this.store.mailbox.hasInputs(task.id, { statuses: ['pending'] })) {
          tier = 3;
          sortTime = queued?.queuedAt ?? task.createdAt;
        }
      }
      return { task, tier, sortTime, order };
    });
    decorated.sort((left, right) => {
      if (left.tier !== right.tier) return left.tier - right.tier;
      if (left.sortTime !== right.sortTime) return left.sortTime - right.sortTime;
      return left.order - right.order;
    });
    return decorated.map(entry => entry.task);
  }

  async tick(): Promise<void> {
    if (this.lifecycle.isStopping() || this.lifecycle.isDraining?.()) return;
    this.store.mailbox.fireDueReminders(Date.now());
    for (const [threadId, pending] of [...this.pendingArchivedThreadReleases.entries()]) {
      if (this.lifecycle.isStopping()) break;
      await this.releaseArchivedThread(pending.actorId, threadId, pending.route);
    }
    const allTasks = this.store.actors.tasks();
    const memberships = this.store.actors.allMemberships();
    this.slots.pruneMissing(new Set(allTasks.map(task => task.id)));
    const tasks = this.prioritizeTickTasks(this.sweepBatch(allTasks, memberships), memberships);
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const task = tasks[next++];
        if (task) await this.sweep(task.id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.sweepConcurrency, tasks.length) }, () => worker()));
    if (!this.lifecycle.isStopping() && !this.lifecycle.isDraining?.() && this.onTickEnd) {
      try {
        await this.onTickEnd();
      } catch (error) {
        this.reportProblem('watchdog', error);
      }
    }
  }

  async recover(): Promise<void> {
    await this.plannedRestart.load();
    await this.projects.ensure();
    this.store.mailbox.fireDueReminders(Date.now());
    const priority = (task: Task) => {
      if (task.status === 'paused' || task.status === 'failed') return 3;
      if (this.store.mailbox.inputs(task.id).some(input => input.origin === 'user' && ['pending', 'delivering', 'uncertain'].includes(input.status))) return 0;
      return task.executionStatus === 'running' ? 1 : 2;
    };
    const tasks = this.store.actors.tasks().sort((a, b) => priority(a) - priority(b));
    await Promise.all(tasks.map(task => this.lanes.run(task.id, async () => {
      try {
        this.reopenOnInput(task.id);
        const current = this.store.actors.task(task.id);
        if ((this.store.actors.isCompleted(task.id) && current.executionStatus !== 'running')
          || this.threadReleaseDecision(current).kind === 'release') {
          await this.outbox.flush(current);
          return;
        }
        this.prompts.requireMember(current);
        await mkdir(current.contextDirectory, { recursive: true, mode: 0o700 });
        if (current.chatId) {
          try { await this.feishu.verifyGroup(current.chatId); }
          catch (error) {
            if (error instanceof TaskGroupUnavailable) this.groups.retire(current);
            else throw error;
          }
        }
        await this.advance(task.id, true);
      } catch (error) {
        if (this.lifecycle.isStopping()) return;
        const failed = this.store.actors.task(task.id);
        if (failed.status === 'paused' && failed.reason === 'Operator paused') {
          failed.recovery.nextAttemptAt = null;
          failed.recovery.lastError = errorMessage(error);
          this.persist(failed);
          this.reportProblem(task.id, error);
          await this.outbox.flush(failed);
          return;
        }
        if (this.isRetryableRecoveryFailure(failed, error) && failed.recovery.attempts < this.config.recovery.maxAttempts) {
          this.fault(failed, error);
          await this.outbox.flush(this.store.actors.task(task.id));
          return;
        }
        failed.status = 'failed';
        failed.reason = errorMessage(error);
        failed.recovery.nextAttemptAt = null;
        failed.recovery.lastError = errorMessage(error);
        failed.recovery.lastUserInputSeq = this.store.mailbox.inputs(task.id)
          .filter(input => isContinuationProvenance(input.provenance))
          .at(-1)?.seq ?? 0;
        this.persist(failed);
        this.reportProblem(task.id, error);
        this.outbox.notify(failed, `任务关联核对失败，保留现场。\n${errorMessage(error)}`, `association:${sha256Hex(errorMessage(error))}`);
        await this.outbox.flush(failed);
      }
    })));
  }

  private async pause(task: Task, reason: string): Promise<void> {
    task.status = 'paused';
    task.reason = reason;
    task.recovery.nextAttemptAt = null;
    this.persist(task);
    if (task.threadId) {
      const snapshot = await this.inspect(task.threadId);
      if (snapshot.status === 'running' && snapshot.turnId) {
        await this.executionRouter.interrupt({ threadId: task.threadId, turnId: snapshot.turnId });
        if (this.outbox.workerChatTurn(task, task.threadId, snapshot.turnId)) {
          this.outbox.publishWorkerSnapshot(task, await this.inspect(task.threadId));
        }
      } else {
        this.outbox.publishWorkerSnapshot(task, snapshot);
      }
    }
  }

  async control(taskId: string, action: ControlAction, options?: { reason?: string }): Promise<void> {
    let pausedRouteKey: string | null = null;
    try {
      await this.lanes.run(taskId, async () => {
        const task = this.store.actors.task(taskId);
        const wasRunningWorker = this.store.actors.membership(taskId)?.role === 'worker'
          && task.status === 'running'
          && task.executionStatus === 'running';
        const route = wasRunningWorker ? this.resolveWorkerRoute(task) : null;
        if (action === 'pause') {
          this.slots.clearQueued(taskId);
          if (route) pausedRouteKey = executionRouteKey(route.backend, route.node);
          await this.pause(task, options?.reason?.trim() || 'Operator paused');
        } else if (action === 'status') {
          this.outbox.notify(task, `Task ${task.id}\n${task.status}\n${task.reason ?? ''}`, `status:${randomUUID()}`);
          await this.outbox.flush(task);
          return;
        } else if (action === 'release_uncertain') {
          const released = this.store.mailbox.releaseUncertainBarrier(task.id, options?.reason?.trim());
          if (released.releasedCount === 0) return;
        } else if (['paused', 'failed'].includes(task.status)) {
          task.status = task.threadId ? 'idle' : 'pending';
          task.reason = null;
          task.recovery = recoveryState();
          this.persist(task);
          let resumedHeldContinuation = false;
          for (const input of this.store.mailbox.inputs(task.id)) {
            if (input.status === 'held') {
              this.store.mailbox.markInput(input.id, 'pending');
              if (isOwnerOrControlContinuation(input.provenance)) {
                resumedHeldContinuation = true;
              }
            }
          }
          if (resumedHeldContinuation && this.store.actors.isCompleted(task.id)) {
            this.terminatedInterruptTurns.delete(task.id);
            this.store.actors.reopenCompletion(task.id);
          }
        }
        await this.advance(taskId);
      });
    } finally {
      if (pausedRouteKey !== null) {
        const after = this.store.actors.findTask(taskId);
        if (!after || after.status !== 'running' || after.executionStatus !== 'running') {
          this.scheduleQueuedWorkers(pausedRouteKey);
        }
      }
    }
  }

  async interruptActiveTurn(taskId: string, options?: { reason?: string }): Promise<boolean> {
    if (this.lifecycle.isStopping()) return false;
    return this.lanes.run(taskId, async () => {
      const task = this.store.actors.findTask(taskId);
      if (
        !task
        || !task.threadId
        || task.status === 'paused'
        || (task.executionStatus !== 'running' && task.status !== 'running')
      ) {
        return false;
      }
      try {
        const snapshot = await this.observation(task);
        const obsStatus = 'kind' in snapshot ? snapshot.kind : snapshot.status;
        if (obsStatus !== 'running' || !snapshot.turnId) {
          return false;
        }
        try {
          await this.executionRouter.interrupt({ threadId: task.threadId, turnId: snapshot.turnId });
          if (options?.reason) {
            this.outbox.publishWorkerSnapshot(task, await this.inspect(task.threadId).catch(() => snapshot));
          }
          return true;
        } catch (error) {
          if (error instanceof TurnChangedError) return false;
          const after = await this.inspect(task.threadId).catch(() => null);
          if (after && after.status !== 'running') return false;
          this.reportProblem(`interrupt:${taskId}`, error);
          return false;
        }
      } catch (error) {
        this.reportProblem(`interrupt:${taskId}`, error);
        return false;
      }
    });
  }

  async drainSweeps(): Promise<void> {
    await Promise.allSettled([...this.sweeps.values()]);
  }
}
