import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config } from '../config.js';
import { errorMessage, type ExecutionSnapshot, type Task, type TaskSource } from '../domain.js';
import { TaskGroupUnavailable, type FeishuPort, type RunningActivity, type TurnIdentity } from '../ports.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { Store } from '../store.js';
import { isContinuationInput, type TaskCompletion } from '../task-completion.js';
import { assertGroupBinding, type GroupManager } from './group-manager.js';
import type { InterruptManager } from './interrupt-manager.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { MailboxDriver } from './mailbox-driver.js';
import type { OutboxDispatcher } from './outbox-dispatcher.js';
import type { ProjectCommandService } from './project-commands.js';
import { sha256Hex, type PromptAssembler } from './prompt-assembler.js';

const recoveryState = () => ({ attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null });

export class ActorReconciler {
  private readonly sweeps = new Map<string, Promise<void>>();
  private readonly sweepConcurrency = 4;
  private readonly settledCompletedAt = new Map<string, number>();
  private sweepCursor = 0;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly feishu: FeishuPort,
    private readonly executionRouter: ExecutionRouter,
    private readonly completion: TaskCompletion,
    private readonly projects: ProjectCommandService,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly outbox: OutboxDispatcher,
    private readonly interrupts: InterruptManager,
    private readonly mailbox: MailboxDriver,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  allocateTask(sourceId: string, source: TaskSource, allocationId?: string): Task {
    const id = allocationId ?? randomUUID();
    return {
      id,
      sourceId,
      source,
      contextDirectory: join(this.config.dataDir, 'tasks', id),
      status: 'pending',
      reason: null,
      skillPath: this.config.engineering?.skillPath ?? null,
      chatId: null,
      threadId: null,
      threadBackend: null,
      turnId: null,
      executionStatus: 'unbound',
      lastHandledTurnId: null,
      requests: [],
      recovery: recoveryState(),
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  persist(task: Task): void {
    const latest = this.store.task(task.id);
    task.chatId = latest.chatId;
    if (JSON.stringify({ ...latest, updatedAt: undefined }) === JSON.stringify({ ...task, updatedAt: undefined })) {
      task.updatedAt = latest.updatedAt;
      return;
    }
    task.updatedAt = Date.now();
    this.store.saveTask(task);
  }

  assertActiveTask(taskId: string, identity: TurnIdentity): void {
    const task = this.store.task(taskId);
    this.prompts.requireMember(task);
    if (this.lifecycle.isStopping() || ['paused', 'failed'].includes(task.status) || task.threadId !== identity.threadId
      || !this.executionRouter.isActiveTurn(identity)) {
      throw new Error('Capability requires the original active task turn');
    }
  }

  async inspect(threadId: string): Promise<ExecutionSnapshot> {
    const task = this.store.taskForThread(threadId);
    if (!task) throw new Error('Unbound Thread');
    const instructions = await this.prompts.instructions(task);
    const profile = this.prompts.executionProfile(task);
    this.prompts.assertThreadBackendMatches(task, profile);
    const role = this.projects.ledger.membership(task.id)?.role;
    return this.executionRouter.inspect(threadId, instructions, profile.model, profile.reasoningEffort, task.id, role);
  }

  async observation(task: Task, reconcile = false): Promise<ExecutionSnapshot | RunningActivity> {
    if (!task.threadId) throw new Error('Unbound Thread');
    if (!reconcile && task.executionStatus === 'running' && !this.mailbox.hasUnknownInput(task)
      && !this.store.approvals(task.id).some(approval => approval.status === 'processing' || approval.status === 'uncertain')) {
      const profile = this.prompts.executionProfile(task);
      this.prompts.assertThreadBackendMatches(task, profile);
      const role = this.projects.ledger.membership(task.id)?.role;
      const activity = await this.executionRouter.activity(
        task.threadId,
        await this.prompts.instructions(task),
        profile.model,
        profile.reasoningEffort,
        task.id,
        role,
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
    if (task.recovery.attempts >= this.config.recovery.maxAttempts || !task.threadId) {
      task.status = 'failed';
      task.recovery.nextAttemptAt = null;
      task.recovery.lastUserInputSeq = this.store.inputs(task.id).filter(isContinuationInput).at(-1)?.seq ?? 0;
      this.outbox.notify(task, `任务恢复已停止，保留现场。\n${message}`, `recovery-exhausted:${sha256Hex(message)}`);
    } else {
      task.recovery.nextAttemptAt = Date.now() + this.config.recovery.retryDelayMs;
    }
    this.persist(task);
    this.reportProblem(task.id, error);
  }

  async openGroup(taskId: string): Promise<string> {
    let chatId = '';
    await this.lanes.run(taskId, async () => {
      const previous = this.store.task(taskId);
      let activeTurnId = previous.executionStatus === 'running' ? previous.turnId : null;
      if (!previous.chatId && previous.threadId && activeTurnId) {
        const snapshot = await this.observation(previous);
        this.outbox.publishWorkerSnapshot(previous, snapshot);
        activeTurnId = ('kind' in snapshot ? snapshot.kind : snapshot.status) === 'running' ? snapshot.turnId : null;
      }
      chatId = await this.groups.open(taskId);
      const task = this.store.task(taskId);
      if (task.threadId && activeTurnId && activeTurnId !== task.lastHandledTurnId) {
        const turn = this.outbox.workerChatTurn(task, task.threadId, activeTurnId);
        if (turn) this.store.transaction(() => turn.start());
      }
      await this.outbox.flush(task);
      assertGroupBinding(this.store, taskId, chatId);
    });
    return chatId;
  }

  async advance(id: string, reconcile = false): Promise<void> {
    this.completion.reopenOnInput(id);
    const completed = this.completion.completed(id);
    if (completed && this.store.task(id).executionStatus !== 'running') {
      await this.outbox.flush(this.store.task(id));
      return;
    }
    let task = this.store.task(id);
    try {
      this.prompts.requireMember(task);
      if (task.status === 'failed' && this.store.inputs(task.id, { statuses: ['pending'] }).some(input => isContinuationInput(input)
        && (task.recovery.lastUserInputSeq === null ? input.message.createdAt > task.updatedAt : input.seq > task.recovery.lastUserInputSeq))) {
        task.status = task.threadId ? 'idle' : 'pending';
        task.reason = null;
        task.recovery = recoveryState();
        this.persist(task);
        for (const input of this.store.inputs(task.id)) if (input.status === 'held') this.store.markInput(input.id, 'pending');
      }
      if (task.status === 'paused') {
        for (const input of this.store.inputs(task.id)) if (input.status === 'pending') this.store.markInput(input.id, 'held');
        await this.outbox.flush(task);
        return;
      }
      if (task.status === 'failed') {
        await this.outbox.flush(task);
        return;
      }
      if (task.recovery.nextAttemptAt !== null) {
        if (Date.now() < task.recovery.nextAttemptAt) {
          await this.outbox.flush(task);
          return;
        }
        task.recovery.attempts++;
        task.recovery.nextAttemptAt = null;
        this.persist(task);
        if (task.threadId) await this.executionRouter.recover(this.prompts.threadBackend(task));
        reconcile = true;
      }
      const needsSetup = task.status === 'pending'
        || (task.status === 'idle' && !task.threadId && this.completion.pendingInputs(task.id).some(input => input.status === 'pending'));
      if (needsSetup && !await this.mailbox.setup(task, target => this.persist(target))) {
        await this.outbox.flush(this.store.task(id));
        return;
      }
      task = this.store.task(id);
      if (task.threadId) {
        const snapshot = await this.observation(task, reconcile);
        const status = 'kind' in snapshot ? snapshot.kind : snapshot.status;
        await this.interrupts.processApprovals(task, snapshot);
        await this.observe(task, snapshot);
        task = this.store.task(id);
        if (this.projects.rotateIfThresholdReached(task)) {
          await this.outbox.flush(this.store.task(id));
          return;
        }
        if (!completed && ['interrupted', 'failed'].includes(status) && task.status === 'running' && snapshot.turnId && !this.mailbox.hasUnknownInput(task)
          && !this.completion.pendingInputs(task.id).some(input => input.status === 'pending' && isContinuationInput(input))) {
          if (task.recovery.interruptedTurnId !== snapshot.turnId) {
            this.fault(task, new Error('已确认原执行中断，等待有限恢复'), snapshot.turnId);
          } else {
            this.store.receive(task.id, {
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
      task = this.store.task(id);
      if (!completed && task.recovery.nextAttemptAt === null) {
        await this.mailbox.drain(task, {
          inspect: threadId => this.inspect(threadId),
          observation: (target, rec) => this.observation(target, rec),
          persist: target => this.persist(target),
        });
      }
    } catch (error) {
      if (this.lifecycle.isStopping()) return;
      task = this.store.task(id);
      if (task.status !== 'paused') this.fault(task, error);
      else this.reportProblem(id, error);
    }
    await this.outbox.flush(this.store.task(id));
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
    this.outbox.publishWorkerSnapshot(task, snapshot);
    const processOutputs = !('kind' in snapshot) && (snapshot.turnId !== previousTurnId || previousStatus !== status);
    for (const output of processOutputs ? snapshot.outputs : []) {
      if (output.threadId !== task.threadId) throw new Error('Agent output thread identity changed');
      if (output.phase !== 'final' || 'kind' in snapshot) continue;
      if (output.text.trim() && this.store.meta(`task-summary:${task.id}`) !== output.text) {
        this.store.setMeta(`task-summary:${task.id}`, output.text);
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

  private sweep(taskId: string): Promise<void> {
    const existing = this.sweeps.get(taskId);
    if (existing) return existing;
    const work = Promise.resolve().then(async () => {
      if (this.completion.completed(taskId) && this.store.task(taskId).executionStatus !== 'running') {
        const now = Date.now();
        const hasInput = this.store.hasInputs(taskId, { statuses: ['pending', 'delivering', 'uncertain', 'failed', 'held'] });
        const hasOutput = this.store.hasOutputs(taskId, ['pending', 'sending', 'uncertain']);
        if (!hasInput && !hasOutput && now - (this.settledCompletedAt.get(taskId) ?? 0) < 10_000) return;
        if (!hasInput && !hasOutput) {
          this.settledCompletedAt.set(taskId, now);
          return;
        }
        this.settledCompletedAt.delete(taskId);
      }
      if (this.lifecycle.isStopping() || this.lanes.has(taskId)) return;
      const task = this.store.task(taskId);
      if (task.status === 'failed'
        && !this.store.inputs(taskId, { statuses: ['pending'] }).some(input => isContinuationInput(input)
          && (task.recovery.lastUserInputSeq === null ? input.message.createdAt > task.updatedAt : input.seq > task.recovery.lastUserInputSeq))
        && !this.store.hasOutputs(taskId, ['pending', 'sending', 'uncertain'])) return;
      if (task.status === 'idle' && task.executionStatus === 'completed'
        && !this.store.hasInputs(taskId, { statuses: ['pending', 'delivering', 'uncertain', 'held'] })
        && !this.store.hasOutputs(taskId, ['pending', 'sending', 'uncertain'])
        && !this.store.approvals(taskId).some(item => ['processing', 'uncertain', 'pending'].includes(item.status))) return;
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
      const member = this.projects.ledger.membership(task.id);
      return member?.role === 'coordinator' || this.store.hasInputs(task.id, { statuses: ['pending', 'delivering', 'uncertain'] });
    });
    const workers = running.filter(task => !urgent.includes(task));
    const selectedUrgent = urgent.slice(0, this.sweepConcurrency);
    const slots = Math.max(0, this.sweepConcurrency - selectedUrgent.length);
    const selected = [
      ...selectedUrgent,
      ...Array.from({ length: Math.min(slots, workers.length) }, (_, offset) => workers[(this.sweepCursor + offset) % workers.length]!),
    ];
    this.sweepCursor = workers.length ? (this.sweepCursor + Math.max(1, slots)) % workers.length : 0;
    const selectedIds = new Set(selected.map(task => task.id));
    return tasks.filter(task => task.status !== 'running' || !task.threadId || selectedIds.has(task.id));
  }

  async tick(): Promise<void> {
    if (this.lifecycle.isStopping()) return;
    this.store.fireDueReminders(Date.now());
    const tasks = this.sweepBatch(this.store.tasks());
    let next = 0;
    const worker = async () => {
      while (next < tasks.length) {
        const task = tasks[next++];
        if (task) await this.sweep(task.id);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.sweepConcurrency, tasks.length) }, () => worker()));
  }

  async recover(): Promise<void> {
    await this.projects.ensure();
    this.store.fireDueReminders(Date.now());
    const priority = (task: Task) => {
      if (task.status === 'paused' || task.status === 'failed') return 3;
      if (this.store.inputs(task.id).some(input => input.origin === 'user' && ['pending', 'delivering', 'uncertain'].includes(input.status))) return 0;
      return task.executionStatus === 'running' ? 1 : 2;
    };
    const tasks = this.store.tasks().sort((a, b) => priority(a) - priority(b));
    await Promise.all(tasks.map(task => this.lanes.run(task.id, async () => {
      try {
        this.completion.reopenOnInput(task.id);
        if (this.completion.completed(task.id) && task.executionStatus !== 'running') {
          await this.outbox.flush(task);
          return;
        }
        this.prompts.requireMember(task);
        await mkdir(task.contextDirectory, { recursive: true, mode: 0o700 });
        if (task.chatId) {
          try { await this.feishu.verifyGroup(task.chatId); }
          catch (error) {
            if (error instanceof TaskGroupUnavailable) this.groups.retire(task);
            else throw error;
          }
        }
        await this.advance(task.id, true);
      } catch (error) {
        const failed = this.store.task(task.id);
        if (failed.status !== 'paused' || failed.reason !== 'Operator paused') {
          failed.status = 'failed';
          failed.reason = errorMessage(error);
        }
        failed.recovery.nextAttemptAt = null;
        failed.recovery.lastError = errorMessage(error);
        failed.recovery.lastUserInputSeq = this.store.inputs(task.id).filter(isContinuationInput).at(-1)?.seq ?? 0;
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

  async control(taskId: string, action: 'pause' | 'resume' | 'status'): Promise<void> {
    await this.lanes.run(taskId, async () => {
      const task = this.store.task(taskId);
      if (action === 'pause') {
        await this.pause(task, 'Operator paused');
      } else if (action === 'status') {
        this.outbox.notify(task, `Task ${task.id}\n${task.status}\n${task.reason ?? ''}`, `status:${randomUUID()}`);
        await this.outbox.flush(task);
        return;
      } else if (['paused', 'failed'].includes(task.status)) {
        task.status = task.threadId ? 'idle' : 'pending';
        task.reason = null;
        task.recovery = recoveryState();
        this.persist(task);
        for (const input of this.store.inputs(task.id)) if (input.status === 'held') this.store.markInput(input.id, 'pending');
      }
      await this.advance(taskId);
    });
  }

  async drainSweeps(): Promise<void> {
    await Promise.allSettled([...this.sweeps.values()]);
  }
}
