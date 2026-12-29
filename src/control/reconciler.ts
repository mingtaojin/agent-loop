import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import type { Config } from '../config.js';
import { CURRENT_TOOL_CONTRACT_VERSION, errorMessage, isContinuationProvenance, isRetryableCreationError, TurnChangedError, type ExecutionSnapshot, type Task } from '../domain.js';
import {
  boundWorkerProfile,
  executionProfileRoute,
  executionRouteKey,
  formatWorkerSlotQueuedReason,
  InvalidExecutionProfileError,
  isWorkerSlotQueuedReason,
  type ExecutionRoute,
} from '../execution.js';
import { TaskGroupUnavailable, type FeishuPort, type RunningActivity, type TurnIdentity } from '../ports.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneStore, UncertainBarrierReleaseResult } from '../storage/index.js';
import type { GroupManager } from './group-manager.js';
import type { InterruptManager } from './interrupt-manager.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { MailboxDriver } from './mailbox-driver.js';
import type { OutboxDispatcher } from './outbox-dispatcher.js';
import type { ProjectCommandService } from './project-commands.js';
import { sha256Hex, type PromptAssembler } from './prompt-assembler.js';
import {
  WorkerSlotScheduler,
  type WorkerRouteSlotSnapshot,
  type WorkerSlotCheckContext,
  type WorkerSlotPriority,
} from './worker-slots.js';

const recoveryState = () => ({ attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null });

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

export type ControlAction = 'pause' | 'resume' | 'status' | 'release_uncertain' | 'interrupt';

type ThreadReleaseDecision =
  | { kind: 'keep' }
  | { kind: 'release'; reason: 'worker_completed' | 'business_task_closed'; threadId: string };

export class ActorReconciler {
  private readonly sweeps = new Map<string, Promise<void>>();
  private readonly sweepConcurrency = 4;
  private readonly settledCompletedAt = new Map<string, number>();
  private readonly pendingThreadReleases = new Set<string>();
  private readonly pendingArchivedThreadReleases = new Map<string, { actorId: string; route: ExecutionRoute }>();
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
    private readonly onTickEnd?: () => Promise<void> | void,
    private readonly onActorControlReset?: (taskId: string) => void,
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
    const profile = (task.workerExecution ? boundWorkerProfile(task.workerExecution) : null)
      ?? this.projects.executionProfile(task.id);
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

  private workerSlotPriority(taskId: string): WorkerSlotPriority {
    const hasPendingUserInput = this.mailbox.pendingInputs(taskId)
      .some(input => input.status === 'pending' && input.origin === 'user');
    return hasPendingUserInput ? 'user_followup' : 'normal';
  }

  private pruneMissingQueuedSlots(): void {
    if (!this.slots.hasAnyQueued()) return;
    this.slots.pruneMissing(this.store.actors.existingActorIds(this.slots.queuedTaskIds()));
  }

  private loadCandidateTasks(now: number, includePendingReleases = false): Task[] {
    const candidateIds = new Set<string>(this.store.actors.tickCandidateActorIds(now));
    if (includePendingReleases) {
      for (const taskId of this.pendingThreadReleases) candidateIds.add(taskId);
    }
    for (const taskId of this.slots.queuedTaskIds()) candidateIds.add(taskId);
    return candidateIds.size > 0 ? this.store.actors.tasksByIdsOrdered([...candidateIds]) : [];
  }

  private buildSlotContext(targetRouteKey: string): WorkerSlotCheckContext {
    const now = Date.now();
    const tasks = this.loadCandidateTasks(now);
    const memberships = this.store.actors.membershipsByIds(tasks.map(task => task.id));
    const runningTaskIds = new Set<string>();
    const pendingUserFollowUpTaskIds = new Set<string>();

    for (const candidate of tasks) {
      const route = this.resolveWorkerRouteFor(candidate, memberships);
      if (!route || executionRouteKey(route.backend, route.node) !== targetRouteKey) continue;

      if (candidate.status === 'running' && candidate.executionStatus === 'running') {
        runningTaskIds.add(candidate.id);
        continue;
      }
      if (candidate.status === 'paused' || candidate.status === 'failed') continue;
      if (candidate.recovery.nextAttemptAt !== null && candidate.recovery.nextAttemptAt > now) continue;
      if (this.mailbox.hasUnknownInput(candidate)) continue;
      if (this.workerSlotPriority(candidate.id) === 'user_followup') {
        pendingUserFollowUpTaskIds.add(candidate.id);
      }
    }

    return { runningTaskIds, pendingUserFollowUpTaskIds, now };
  }

  workerSlotRevision(): number {
    return this.slots.revision();
  }

  workerSlotQueuedFor(taskId: string) {
    return this.slots.queuedEntry(taskId);
  }

  workerSlotStatus(): WorkerRouteSlotSnapshot[] {
    if (!this.store.isAvailable()) return [];
    this.pruneMissingQueuedSlots();
    const { routes, runningWorkers } = this.store.actors.workerSlotRoutesAndRunning();
    return this.slots.snapshotFromSummary(routes, runningWorkers);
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
    options?: { excludeTaskId?: string; userFollowUpOnly?: boolean },
  ): void {
    if (this.lifecycle.isStopping() || (this.lifecycle.isStarted() && !this.lifecycle.isRunning())) return;
    const now = Date.now();
    this.pruneMissingQueuedSlots();
    const tasks = this.loadCandidateTasks(now);
    const memberships = this.store.actors.membershipsByIds(tasks.map(task => task.id));

    const activeByRoute = new Map<string, Set<string>>();
    const routeObjByKey = new Map<string, ExecutionRoute>();
    const candidatesByRoute = new Map<string, Array<{
      task: Task;
      priority: WorkerSlotPriority;
      sortTime: number;
      order: number;
    }>>();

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
      if (this.mailbox.hasUnknownInput(task)) continue;

      const pending = this.mailbox.pendingInputs(task.id);
      const hasPendingInput = pending.some(input => input.status === 'pending');
      if (this.store.actors.isCompleted(task.id)) {
        const hasContinuation = pending.some(input => input.status === 'pending' && isContinuationProvenance(input.provenance));
        if (!hasContinuation) continue;
      }

      const queuedEntry = this.slots.queuedEntry(task.id);
      const isQueuedOrPending = queuedEntry !== null
        || isWorkerSlotQueuedReason(task.reason)
        || task.status === 'pending'
        || hasPendingInput;
      if (!isQueuedOrPending) continue;

      const priority: WorkerSlotPriority = pending.some(input => input.status === 'pending' && input.origin === 'user')
        ? 'user_followup'
        : 'normal';
      if (options?.userFollowUpOnly && priority !== 'user_followup') continue;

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
        const leftRank = left.priority === 'user_followup' ? 0 : 1;
        const rightRank = right.priority === 'user_followup' ? 0 : 1;
        if (leftRank !== rightRank) return leftRank - rightRank;
        if (left.sortTime !== right.sortTime) return left.sortTime - right.sortTime;
        return left.order - right.order;
      });

      const pendingUserCount = candidates.filter(candidate => candidate.priority === 'user_followup').length;
      let launchedUsers = 0;

      for (const candidate of candidates) {
        if (this.lanes.has(candidate.task.id)) continue;
        if (limit !== null) {
          if (candidate.priority === 'user_followup') {
            if (activeCount >= limit + 1) continue;
            launchedUsers += 1;
          } else {
            const remainingUsers = Math.max(0, pendingUserCount - launchedUsers);
            if (activeCount + remainingUsers >= limit) continue;
          }
        }
        activeCount += 1;
        void this.lanes.run(candidate.task.id, () => this.advance(candidate.task.id))
          .catch(error => this.reportProblem(candidate.task.id, error));
      }
    }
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
    const nonRetryable = error instanceof InvalidExecutionProfileError
      || (!task.threadId && !isRetryableCreationError(error));
    if (task.recovery.attempts >= this.config.recovery.maxAttempts || nonRetryable) {
      task.status = 'failed';
      task.recovery.nextAttemptAt = null;
      task.recovery.lastUserInputSeq = this.store.mailbox.inputs(task.id)
        .filter(input => isContinuationProvenance(input.provenance))
        .at(-1)?.seq ?? 0;
      this.outbox.notify(task, `任务恢复已停止，保留现场。\n${message}`, `recovery-exhausted:${sha256Hex(message)}`);
    } else {
      task.recovery.nextAttemptAt = Date.now() + recoveryBackoffDelayMs(
        this.config.recovery.retryDelayMs,
        task.recovery.attempts,
        this.config.recovery.maxRetryDelayMs,
      );
    }
    this.persist(task);
    this.reportProblem(task.id, error);
  }

  private hasContinuationInputs(task: Task): boolean {
    return this.mailbox.pendingInputs(task.id).some(
      input => (input.status === 'pending' || (task.status !== 'paused' && input.status === 'held'))
        && isContinuationProvenance(input.provenance),
    );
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
      if (this.hasContinuationInputs(task)) return { kind: 'keep' };
      return { kind: 'release', reason: 'worker_completed', threadId: task.threadId };
    }
    if (this.store.actors.isBusinessTaskClosed(task.id)) {
      if (this.store.mailbox.hasInputs(task.id, { statuses: ['pending', 'delivering', 'uncertain'] })) {
        return { kind: 'keep' };
      }
      return { kind: 'release', reason: 'business_task_closed', threadId: task.threadId };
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
    if (!this.executionRouter.hasBackend(route.backend, route.node)) {
      this.pendingArchivedThreadReleases.delete(threadId);
      return true;
    }
    this.executionRouter.registerThreadBackend(threadId, route.backend, route.node);
    try {
      await this.executionRouter.releaseThread(threadId);
      this.pendingArchivedThreadReleases.delete(threadId);
      return true;
    } catch (error) {
      this.pendingArchivedThreadReleases.set(threadId, { actorId, route });
      this.reportProblem(actorId, error);
      return false;
    }
  }

  needsTurnEndAdvance(taskId: string): boolean {
    const role = this.store.actors.membership(taskId)?.role;
    if (role === 'coordinator') {
      return this.store.actors.toolContractVersion(taskId) < CURRENT_TOOL_CONTRACT_VERSION;
    }
    if (role !== 'worker') return false;
    return this.store.actors.isCompleted(taskId) || this.store.actors.isBusinessTaskClosed(taskId);
  }

  async advance(id: string, reconcile = false): Promise<void> {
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
      const priority = this.workerSlotPriority(currentTask.id);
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
      const hasContinuation = completed && this.hasContinuationInputs(task);
      if (completed && !hasContinuation && task.executionStatus !== 'running') {
        this.slots.clearQueued(id);
        this.clearStaleQueuedReason(task);
        await this.outbox.flush(this.store.actors.task(id));
        return;
      }
      try {
        this.prompts.requireMember(task);
        if (task.status === 'failed' && this.store.mailbox.inputs(task.id, { statuses: ['pending'] }).some(input =>
          isContinuationProvenance(input.provenance)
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
        const needsSetup = task.status === 'pending'
          || (task.status === 'idle' && !task.threadId && this.mailbox.pendingInputs(task.id).some(input => input.status === 'pending' || input.status === 'held'));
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
          const snapshot = await this.observation(task, reconcile);
          const status = 'kind' in snapshot ? snapshot.kind : snapshot.status;
          await this.interrupts.processApprovals(task, snapshot);
          await this.observe(task, snapshot);
          task = this.store.actors.task(id);
          if (this.threadReleaseDecision(task).kind === 'release') {
            this.slots.clearQueued(id);
            this.clearStaleQueuedReason(task);
            await this.releaseTerminalThread(task);
            await this.outbox.flush(this.store.actors.task(id));
            return;
          }
          const rotated = this.projects.rotateIfThresholdReached(task);
          if (rotated) {
            await this.releaseArchivedThread(task.id, rotated.threadId, rotated.route);
            await this.outbox.flush(this.store.actors.task(id));
            return;
          }
          if (!completed && ['interrupted', 'failed'].includes(status) && task.status === 'running' && snapshot.turnId && !this.mailbox.hasUnknownInput(task)
            && !this.mailbox.pendingInputs(task.id).some(input => input.status === 'pending' && isContinuationProvenance(input.provenance))) {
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
        const allowDrain = !completed || this.hasContinuationInputs(task) || this.mailbox.hasUnknownInput(task);
        if (allowDrain && task.recovery.nextAttemptAt === null) {
          const needsStartTurnSlot = isWorker
            && task.executionStatus !== 'running'
            && !this.mailbox.hasUnknownInput(task)
            && this.mailbox.pendingInputs(task.id).some(input => input.status === 'pending' || (task.status !== 'paused' && input.status === 'held'));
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

  private async observe(task: Task, snapshot: ExecutionSnapshot | RunningActivity): Promise<void> {
    const status = 'kind' in snapshot ? snapshot.kind : snapshot.status;
    const error = 'error' in snapshot ? snapshot.error : null;
    const previousStatus = task.executionStatus;
    const previousTurnId = task.lastHandledTurnId;
    task.turnId = snapshot.turnId;
    task.executionStatus = status;
    const waitingForRequest = task.requests.length > 0;
    const oldRequests = new Set(task.requests.map(request => `${request.connectionEpoch}:${request.id}`));
    task.requests = snapshot.requests;
    const processOutputs = !('kind' in snapshot) && (snapshot.turnId !== previousTurnId || previousStatus !== status);
    for (const output of processOutputs ? snapshot.outputs : []) {
      if (output.threadId !== task.threadId) throw new Error('Agent output thread identity changed');
      if (output.phase !== 'final' || 'kind' in snapshot) continue;
      if (output.text.trim() && this.store.actors.lastFinalSummary(task.id) !== output.text) {
        this.store.actors.setLastFinalSummary(task.id, output.text);
      }
    }
    await this.interrupts.syncRequests(task, snapshot, oldRequests, status, target => this.persist(target));
    if (task.status === 'paused') {
      this.persist(task);
      return;
    }
    if (status === 'running') {
      if (task.status !== 'failed') task.status = 'running';
    } else if (status === 'completed' || status === 'idle') {
      if (task.status !== 'failed') task.status = 'idle';
      if (snapshot.turnId && snapshot.turnId !== previousTurnId) this.projects.recordCompletedTurn(task.id, snapshot.turnId);
      task.lastHandledTurnId = snapshot.turnId;
      task.reason = null;
      task.recovery = recoveryState();
    } else if (status === 'interrupted' && waitingForRequest) {
      task.status = 'idle';
      task.lastHandledTurnId = snapshot.turnId;
      task.recovery = recoveryState();
    } else if (status === 'failed') {
      task.status = 'running';
      task.reason = error ?? 'Agent execution failed';
    }
    this.persist(task);
    if (status === 'failed' || status === 'interrupted') {
      this.projects.observe(task, `execution:${snapshot.turnId}:${status}`, error ?? status, 'execution_status');
    }
  }

  private sweep(taskId: string, prefetchedTask?: Task): Promise<void> {
    const existing = this.sweeps.get(taskId);
    if (existing) return existing;
    const work = Promise.resolve().then(async () => {
      const retryRelease = this.pendingThreadReleases.has(taskId);
      const task = prefetchedTask ?? this.store.actors.task(taskId);
      const now = Date.now();
      if (!retryRelease && this.store.actors.isCompleted(taskId) && task.executionStatus !== 'running') {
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
      if (!retryRelease && task.status === 'failed'
        && !this.store.mailbox.inputs(taskId, { statuses: ['pending'] }).some(input => isContinuationProvenance(input.provenance)
          && (task.recovery.lastUserInputSeq === null ? input.message.createdAt > task.updatedAt : input.seq > task.recovery.lastUserInputSeq))
        && !this.store.outbox.hasActionableOutputs(taskId, now)) return;
      if (!retryRelease && task.status === 'idle' && task.executionStatus === 'completed'
        && task.recovery.nextAttemptAt === null) {
        const needsContractRotation = this.store.actors.membership(taskId)?.role === 'coordinator'
          && task.threadId !== null
          && this.store.actors.toolContractVersion(taskId) < CURRENT_TOOL_CONTRACT_VERSION;
        if (!needsContractRotation
          && !this.store.mailbox.hasInputs(taskId, { statuses: ['pending', 'delivering', 'uncertain', 'held'] })
          && !this.store.outbox.hasActionableOutputs(taskId, now)
          && !this.store.outbox.approvals(taskId).some(item => ['processing', 'uncertain', 'pending'].includes(item.status))) return;
      }
      await this.lanes.run(taskId, () => this.advance(taskId));
    });
    this.sweeps.set(taskId, work);
    const release = () => { if (this.sweeps.get(taskId) === work) this.sweeps.delete(taskId); };
    void work.then(release, release);
    return work;
  }

  private sweepBatch(tasks: Task[]): Task[] {
    const running = tasks.filter(task => task.status === 'running' && task.threadId);
    if (running.length <= this.sweepConcurrency) return tasks;
    const urgent = running.filter(task => {
      const member = this.store.actors.membership(task.id);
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

  private prioritizeTickTasks(tasks: Task[]): Task[] {
    if (tasks.length <= 1) return tasks;
    const memberships = this.store.actors.membershipsByIds(tasks.map(task => task.id));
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
        if (this.workerSlotPriority(task.id) === 'user_followup') {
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
    if (this.lifecycle.isStopping()) return;
    const now = Date.now();
    this.store.mailbox.fireDueReminders(now);
    this.pruneMissingQueuedSlots();
    const candidateTasks = this.loadCandidateTasks(now, true);
    const tasks = this.prioritizeTickTasks(this.sweepBatch(candidateTasks));
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const task = tasks[next++];
        if (task) await this.sweep(task.id, task);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.sweepConcurrency, tasks.length) }, () => worker()));
    if (!this.lifecycle.isStopping() && this.pendingArchivedThreadReleases.size > 0) {
      for (const [threadId, pending] of [...this.pendingArchivedThreadReleases.entries()]) {
        if (this.lifecycle.isStopping()) break;
        await this.releaseArchivedThread(pending.actorId, threadId, pending.route);
      }
    }
    if (!this.lifecycle.isStopping() && this.onTickEnd) {
      try {
        await this.onTickEnd();
      } catch (error) {
        this.reportProblem('watchdog', error);
      }
    }
  }

  async recover(): Promise<void> {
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
        const current = this.store.actors.task(task.id);
        const completed = this.store.actors.isCompleted(task.id);
        const hasContinuation = completed && this.hasContinuationInputs(current);
        if ((completed && !hasContinuation && current.executionStatus !== 'running')
          || this.threadReleaseDecision(current).kind === 'release') {
          await this.outbox.flush(current);
          return;
        }
        this.prompts.requireMember(current);
        await mkdir(current.contextDirectory, { recursive: true, mode: 0o700 });
        if (current.chatId && this.store.actors.membership(task.id)?.role === 'coordinator') {
          try { await this.feishu.verifyGroup(current.chatId); }
          catch (error) {
            if (error instanceof TaskGroupUnavailable) this.groups.retire(current);
            else throw error;
          }
        }
        await this.advance(task.id, true);
      } catch (error) {
        const failed = this.store.actors.task(task.id);
        if (failed.status !== 'paused' || failed.reason !== 'Operator paused') {
          failed.status = 'failed';
          failed.reason = errorMessage(error);
        }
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
      }
    }
  }

  private async interruptTurn(task: Task, reason: string): Promise<void> {
    let interruptedTurnId = task.turnId;
    if (task.threadId) {
      const snapshot = await this.inspect(task.threadId);
      if (snapshot.status === 'running' && snapshot.turnId) {
        interruptedTurnId = snapshot.turnId;
        try {
          await this.executionRouter.interrupt({ threadId: task.threadId, turnId: snapshot.turnId });
        } catch (error) {
          if (!(error instanceof TurnChangedError)) throw error;
        }
      }
    }
    task.status = task.threadId ? 'idle' : 'pending';
    task.executionStatus = 'interrupted';
    if (interruptedTurnId) {
      task.lastHandledTurnId = interruptedTurnId;
    }
    task.reason = reason;
    task.recovery.nextAttemptAt = null;
    this.persist(task);
    this.onActorControlReset?.(task.id);
    if (this.store.actors.membership(task.id)?.role === 'worker') {
      this.projects.observe(
        task,
        `operator:interrupt:${interruptedTurnId ?? Date.now()}`,
        reason,
        'execution_status',
      );
    }
  }

  async control(
    taskId: string,
    action: ControlAction,
    options?: { reason?: string },
  ): Promise<UncertainBarrierReleaseResult | undefined> {
    let releaseResult: UncertainBarrierReleaseResult | undefined;
    let releasedRouteKey: string | null = null;
    try {
      await this.lanes.run(taskId, async () => {
        const task = this.store.actors.task(taskId);
        const wasRunningWorker = this.store.actors.membership(taskId)?.role === 'worker'
          && task.status === 'running'
          && task.executionStatus === 'running';
        const route = wasRunningWorker ? this.resolveWorkerRoute(task) : null;
        if (action === 'pause') {
          this.slots.clearQueued(taskId);
          if (route) releasedRouteKey = executionRouteKey(route.backend, route.node);
          await this.pause(task, options?.reason?.trim() || 'Operator paused');
          this.onActorControlReset?.(taskId);
        } else if (action === 'interrupt') {
          this.slots.clearQueued(taskId);
          if (route) releasedRouteKey = executionRouteKey(route.backend, route.node);
          await this.interruptTurn(task, options?.reason?.trim() || 'Operator interrupted active turn');
          return;
        } else if (action === 'status') {
          this.outbox.notify(task, `Task ${task.id}\n${task.status}\n${task.reason ?? ''}`, `status:${randomUUID()}`);
          await this.outbox.flush(task);
          return;
        } else if (action === 'release_uncertain') {
          const reason = options?.reason?.trim() || 'Operator released uncertain delivery barrier';
          releaseResult = this.store.mailbox.releaseUncertainBarrier(task.id, reason);
          if (releaseResult.releasedCount === 0) return;
        } else if (['paused', 'failed'].includes(task.status)) {
          task.status = task.threadId ? 'idle' : 'pending';
          task.reason = null;
          task.recovery = recoveryState();
          this.persist(task);
          this.onActorControlReset?.(taskId);
          for (const input of this.store.mailbox.inputs(task.id)) if (input.status === 'held') this.store.mailbox.markInput(input.id, 'pending');
        }
        await this.advance(taskId);
      });
    } finally {
      if (releasedRouteKey !== null) {
        const after = this.store.actors.findTask(taskId);
        if (!after || after.status !== 'running' || after.executionStatus !== 'running') {
          this.scheduleQueuedWorkers(releasedRouteKey);
        }
      }
    }
    return releaseResult;
  }

  async drainSweeps(): Promise<void> {
    await Promise.allSettled([...this.sweeps.values()]);
  }
}
