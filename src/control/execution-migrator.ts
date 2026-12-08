import { z } from 'zod';
import type { Config } from '../config.js';
import { executionProfileSchema, sameExecutionProfile, validateExecutionProfileForBackend, type ExecutionBackend, type ExecutionProfile, type WorkerExecutionMigration } from '../execution.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { Store } from '../store.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { ProjectCommandService } from './project-commands.js';
import { sha256Hex } from './prompt-assembler.js';

const executionMigrationReceiptSchema = z.strictObject({
  fingerprint: z.string().min(1),
  receipt: z.strictObject({
    taskId: z.string(),
    previousThreadId: z.string().nullable(),
    previousThreadBackend: z.string().nullable(),
    fromProfile: executionProfileSchema.nullable(),
    toProfile: executionProfileSchema,
    generation: z.number().int().positive(),
  }),
});

export interface MigrateExecutionInput {
  taskId: string;
  targetProfile: ExecutionProfile;
  requestId: string;
  actor: string;
  reason?: string;
  forceOfflineAbandon?: boolean;
}

export interface MigrateExecutionReceipt {
  taskId: string;
  previousThreadId: string | null;
  previousThreadBackend: string | null;
  fromProfile: ExecutionProfile | null;
  toProfile: ExecutionProfile;
  generation: number;
}

const recoveryState = () => ({ attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null });

export class ExecutionMigrator {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: ProjectCommandService,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
  ) {}

  private hasUnknownInput(taskId: string): boolean {
    return this.store.hasInputs(taskId, { statuses: ['delivering', 'uncertain'] });
  }

  async migrateExecution(input: MigrateExecutionInput): Promise<MigrateExecutionReceipt> {
    if (this.lifecycle.isStopping()) throw new Error('Runtime is stopping');
    const targetProfile = executionProfileSchema.parse(input.targetProfile);
    const requestId = input.requestId.trim();
    if (!requestId) throw new Error('Migration requestId must not be blank');
    const receiptKey = `execution-migration:${input.taskId}:${requestId}`;
    const fingerprint = sha256Hex(JSON.stringify({
      taskId: input.taskId,
      targetProfile,
      forceOfflineAbandon: Boolean(input.forceOfflineAbandon),
    }));

    let migrationResult!: MigrateExecutionReceipt;
    await this.lanes.run(input.taskId, async () => {
      const savedRaw = this.store.meta(receiptKey);
      if (savedRaw !== null) {
        const saved = executionMigrationReceiptSchema.parse(JSON.parse(savedRaw));
        if (saved.fingerprint !== fingerprint) throw new Error('Migration request ID already used with different parameters');
        migrationResult = saved.receipt;
        return;
      }

      const task = this.store.task(input.taskId);
      const member = this.projects.ledger.membership(task.id);
      if (!member || (member.role !== 'coordinator' && member.role !== 'worker')) {
        throw new Error('Execution migration requires a project coordinator or worker task');
      }
      if (!this.projects.config(task.id)) throw new Error('The execution project is unavailable');

      validateExecutionProfileForBackend(member.role, targetProfile);
      if (member.role === 'worker') {
        if (!this.config.execution.worker.some(candidate => sameExecutionProfile(candidate, targetProfile))) {
          throw new Error('Target execution profile is outside the configured worker allowlist');
        }
      } else if (!sameExecutionProfile(this.config.execution.coordinator, targetProfile)) {
        throw new Error('Target execution profile must match the configured coordinator profile');
      }

      const targetBackend = targetProfile.backend as ExecutionBackend;
      if (!this.executionRouter.hasBackend(targetBackend)) {
        throw new Error(`Execution backend "${targetBackend}" is not registered`);
      }

      const allowedStatus = task.status === 'paused' || (input.forceOfflineAbandon === true && task.status === 'failed');
      if (!allowedStatus) {
        throw new Error(`Execution migration requires a paused task (or failed task with forceOfflineAbandon); current status is ${task.status}`);
      }
      if (task.requests.length > 0) throw new Error('Execution migration blocked: task has unresolved native requests');
      if (this.store.approvals(task.id).some(approval => ['pending', 'processing', 'uncertain'].includes(approval.status))) {
        throw new Error('Execution migration blocked: task has unresolved approvals');
      }
      if (this.hasUnknownInput(task.id)) throw new Error('Execution migration blocked: task has unresolved in-flight inputs');

      if (task.threadId !== null) {
        const oldBackend = (task.threadBackend ?? 'codex') as ExecutionBackend;
        if (this.executionRouter.hasBackend(oldBackend)) {
          try {
            const use = await this.executionRouter.executionUse(task.threadId);
            if (use === 'busy') throw new Error('Execution migration blocked: existing execution thread is still busy');
          } catch (error) {
            if (!input.forceOfflineAbandon || (error instanceof Error && error.message.includes('still busy'))) throw error;
          }
        }
      }

      const now = Date.now();
      migrationResult = this.store.transaction(() => {
        const existingReceipt = this.store.meta(receiptKey);
        if (existingReceipt !== null) {
          const parsed = executionMigrationReceiptSchema.parse(JSON.parse(existingReceipt));
          if (parsed.fingerprint !== fingerprint) throw new Error('Migration request ID already used with different parameters');
          return parsed.receipt;
        }
        const latest = this.store.task(input.taskId);
        const latestAllowed = latest.status === 'paused' || (input.forceOfflineAbandon === true && latest.status === 'failed');
        if (!latestAllowed) {
          throw new Error(`Execution migration requires a paused task (or failed task with forceOfflineAbandon); current status is ${latest.status}`);
        }
        if (latest.requests.length > 0
          || this.store.approvals(latest.id).some(approval => ['pending', 'processing', 'uncertain'].includes(approval.status))
          || this.hasUnknownInput(latest.id)) {
          throw new Error('Execution migration blocked: unresolved task boundary state');
        }

        const oldThreadId = latest.threadId;
        const oldThreadBackend = oldThreadId ? (latest.threadBackend ?? 'codex') : null;
        if (oldThreadId) {
          this.store.setMeta(`project-archived-thread:${oldThreadId}`, latest.id);
          this.store.setMeta(`project-archived-thread-backend:${oldThreadId}`, oldThreadBackend!);
        }
        const generation = Number(this.store.meta(`project-generation:${latest.id}`) ?? 0) + 1;
        this.store.setMeta(`project-generation:${latest.id}`, String(generation));

        const fromProfile = member.role === 'worker' ? (latest.workerExecution?.profile ?? null) : null;
        const migrationText = [
          `Execution backend migrated by ${input.actor}.`,
          `Previous thread: ${oldThreadId ?? 'none'} (${oldThreadBackend ?? 'unbound'}).`,
          `Target profile: ${targetProfile.backend}/${targetProfile.model} (${targetProfile.reasoningEffort}).`,
          ...(input.reason ? [`Reason: ${input.reason}`] : []),
          ...(input.forceOfflineAbandon ? ['Mode: forceOfflineAbandon'] : []),
        ].join('\n');

        this.store.recordExecutionEvent(latest.id, targetProfile.backend, {
          threadId: oldThreadId ?? `migration:${generation}`,
          turnId: `migration:${generation}`,
          itemId: requestId,
          kind: 'turn_status',
          label: '执行底座迁移',
          text: migrationText,
          createdAt: now,
        });

        const originalWorkerExecution = latest.workerExecution ? structuredClone(latest.workerExecution) : undefined;
        latest.threadId = null;
        latest.threadBackend = null;
        latest.turnId = null;
        latest.lastHandledTurnId = null;
        latest.executionStatus = 'unbound';
        latest.status = 'paused';
        latest.reason = input.reason ?? 'Execution backend migrated; awaiting explicit resume';
        latest.recovery = recoveryState();
        latest.updatedAt = now;

        if (member.role === 'worker') {
          if (originalWorkerExecution) {
            const migrationRecord: WorkerExecutionMigration = {
              from: originalWorkerExecution.profile,
              to: targetProfile,
              previousThreadId: oldThreadId,
              previousThreadBackend: oldThreadBackend,
              requestId,
              actor: input.actor,
              migratedAt: now,
            };
            latest.workerExecution = {
              ...originalWorkerExecution,
              profile: targetProfile,
              migrations: [...(originalWorkerExecution.migrations ?? []), migrationRecord],
            };
            this.store.migrateTaskExecution(latest, originalWorkerExecution);
          } else {
            latest.workerExecution = {
              profile: targetProfile,
              source: { kind: 'dispatch', coordinatorTaskId: input.actor, requestId },
            };
            this.store.migrateTaskExecution(latest, undefined);
          }
        } else {
          this.store.saveTask(latest);
        }

        const inputId = `execution-migration:${latest.id}:${requestId}`;
        const contextText = [
          'Execution backend migration context.',
          `The task execution backend was explicitly migrated by ${input.actor} from ${fromProfile ? JSON.stringify(fromProfile) : (oldThreadBackend ?? 'unbound')} (thread ${oldThreadId ?? 'none'}) to ${JSON.stringify(targetProfile)}.`,
          ...(input.reason ? [`Migration reason: ${input.reason}`] : []),
          'Start from durable project, business task, and workspace state; inspect it before acting. Preserve prior decisions and authorizations. Do not replay effects whose outcomes are unknown.',
          `Original task source as data:\n${JSON.stringify(latest.source)}`,
        ].join('\n');
        if (!this.store.inputs(latest.id).some(item => item.id === inputId)) {
          this.store.receive(latest.id, {
            id: inputId, chatId: latest.chatId ?? '', senderId: 'runtime:execution-migration',
            chatType: 'group', text: contextText, attachments: [], createdAt: now,
          }, 'resume', { kind: 'recovery', previousTurnId: oldThreadId ?? 'unbound' });
          this.store.markInput(inputId, 'held');
        }

        const receipt: MigrateExecutionReceipt = {
          taskId: latest.id,
          previousThreadId: oldThreadId,
          previousThreadBackend: oldThreadBackend,
          fromProfile,
          toProfile: targetProfile,
          generation,
        };
        this.store.setMeta(receiptKey, JSON.stringify({ fingerprint, receipt }));
        return receipt;
      });
      if (migrationResult.previousThreadId && migrationResult.previousThreadBackend) {
        const oldBackend = migrationResult.previousThreadBackend as ExecutionBackend;
        if (this.executionRouter.hasBackend(oldBackend)) {
          await this.executionRouter.releaseThread(migrationResult.previousThreadId).catch(() => undefined);
        }
      }
    });
    return migrationResult;
  }
}
