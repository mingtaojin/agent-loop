import type { Config } from '../config.js';
import {
  boundWorkerProfile,
  DEFAULT_EXECUTION_NODE,
  executionProfileRoute,
  executionProfileSchema,
  executionRouteKey,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  sameExecutionProfile,
  sameWorkerCapabilityProfile,
  validateExecutionProfileForBackend,
  workerCapabilityAllowlist,
  workerCapabilityFromProfile,
  type ExecutionProfile,
  type ExecutionRoute,
} from '../execution.js';
import type { Task } from '../domain.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneStore } from '../storage/index.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { ProjectCommandService } from './project-commands.js';
import { sha256Hex } from './prompt-assembler.js';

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
  previousThreadNode: string | null;
  fromProfile: ExecutionProfile | null;
  toProfile: ExecutionProfile;
  generation: number;
}

function persistedThreadRoute(task: Task): ExecutionRoute | null {
  if (!task.threadId) return null;
  if (!task.threadBackend || !isSupportedExecutionBackend(task.threadBackend)) {
    throw new Error(`Thread ${task.threadId} on task ${task.id} is missing persisted threadBackend`);
  }
  return { backend: task.threadBackend, node: normalizeExecutionNode(task.threadNode) };
}

export class ExecutionMigrator {
  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: ProjectCommandService,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
  ) {}

  private hasUnknownInput(taskId: string): boolean {
    return this.store.mailbox.hasInputs(taskId, { statuses: ['delivering', 'uncertain'] });
  }

  async migrateExecution(input: MigrateExecutionInput): Promise<MigrateExecutionReceipt> {
    if (this.lifecycle.isStopping()) throw new Error('Runtime is stopping');
    const targetProfile = executionProfileSchema.parse(input.targetProfile);
    const requestId = input.requestId.trim();
    if (!requestId) throw new Error('Migration requestId must not be blank');
    const fingerprint = sha256Hex(JSON.stringify({
      taskId: input.taskId,
      targetProfile,
      forceOfflineAbandon: Boolean(input.forceOfflineAbandon),
    }));

    let migrationResult!: MigrateExecutionReceipt;
    await this.lanes.run(input.taskId, async () => {
      const saved = this.store.actors.findMigration(input.taskId, requestId);
      if (saved !== null) {
        if (saved.fingerprint !== fingerprint) throw new Error('Migration request ID already used with different parameters');
        migrationResult = {
          taskId: saved.actorId,
          previousThreadId: saved.previousThreadId,
          previousThreadBackend: saved.previousThreadBackend,
          previousThreadNode: saved.previousThreadNode,
          fromProfile: saved.fromProfile,
          toProfile: saved.toProfile,
          generation: saved.generation,
        };
        return;
      }

      const task = this.store.actors.task(input.taskId);
      const member = this.store.actors.membership(task.id);
      if (!member || (member.role !== 'coordinator' && member.role !== 'worker')) {
        throw new Error('Execution migration requires a project coordinator or worker task');
      }
      if (!this.projects.config(task.id)) throw new Error('The execution project is unavailable');

      validateExecutionProfileForBackend(member.role, targetProfile);
      const targetRoute = executionProfileRoute(targetProfile);
      if (member.role === 'worker') {
        const targetCapability = workerCapabilityFromProfile(targetProfile);
        if (!workerCapabilityAllowlist(this.config.execution).some(candidate => sameWorkerCapabilityProfile(candidate, targetCapability))) {
          throw new Error('Target execution profile is outside the configured worker allowlist');
        }
        if (targetRoute.node !== DEFAULT_EXECUTION_NODE) {
          if (!this.config.execution.nodes?.[targetRoute.node]) {
            throw new Error(`Target execution node "${targetRoute.node}" is not declared in execution.nodes`);
          }
          if (targetRoute.backend !== 'agy') {
            throw new Error(`Target backend "${targetRoute.backend}" is not supported on remote node "${targetRoute.node}"`);
          }
        }
      } else if (!sameExecutionProfile(this.config.execution.coordinator, targetProfile)) {
        throw new Error('Target execution profile must match the configured coordinator profile');
      }

      if (!this.executionRouter.hasBackend(targetRoute.backend, targetRoute.node)) {
        throw new Error(`Execution backend "${executionRouteKey(targetRoute.backend, targetRoute.node)}" is not registered`);
      }

      const allowedStatus = task.status === 'paused' || (input.forceOfflineAbandon === true && task.status === 'failed');
      if (!allowedStatus) {
        throw new Error(`Execution migration requires a paused task (or failed task with forceOfflineAbandon); current status is ${task.status}`);
      }
      if (task.requests.length > 0) throw new Error('Execution migration blocked: task has unresolved native requests');
      if (this.store.outbox.approvals(task.id).some(approval => ['pending', 'processing', 'uncertain'].includes(approval.status))) {
        throw new Error('Execution migration blocked: task has unresolved approvals');
      }
      if (this.hasUnknownInput(task.id)) throw new Error('Execution migration blocked: task has unresolved in-flight inputs');

      const currentRoute = persistedThreadRoute(task);
      if (task.threadId !== null && currentRoute) {
        if (this.executionRouter.hasBackend(currentRoute.backend, currentRoute.node)) {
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
        const existingReceipt = this.store.actors.findMigration(input.taskId, requestId);
        if (existingReceipt !== null) {
          if (existingReceipt.fingerprint !== fingerprint) throw new Error('Migration request ID already used with different parameters');
          return {
            taskId: existingReceipt.actorId,
            previousThreadId: existingReceipt.previousThreadId,
            previousThreadBackend: existingReceipt.previousThreadBackend,
            previousThreadNode: existingReceipt.previousThreadNode,
            fromProfile: existingReceipt.fromProfile,
            toProfile: existingReceipt.toProfile,
            generation: existingReceipt.generation,
          };
        }
        const latest = this.store.actors.task(input.taskId);
        const latestAllowed = latest.status === 'paused' || (input.forceOfflineAbandon === true && latest.status === 'failed');
        if (!latestAllowed) {
          throw new Error(`Execution migration requires a paused task (or failed task with forceOfflineAbandon); current status is ${latest.status}`);
        }
        if (latest.requests.length > 0
          || this.store.outbox.approvals(latest.id).some(approval => ['pending', 'processing', 'uncertain'].includes(approval.status))
          || this.hasUnknownInput(latest.id)) {
          throw new Error('Execution migration blocked: unresolved task boundary state');
        }

        const oldThreadId = latest.threadId;
        const oldThreadRoute = persistedThreadRoute(latest);
        const oldThreadLabel = oldThreadRoute ? executionRouteKey(oldThreadRoute.backend, oldThreadRoute.node) : null;
        const fromProfile = member.role === 'worker'
          ? (latest.workerExecution ? boundWorkerProfile(latest.workerExecution) : null)
          : null;

        const generation = this.store.actors.commitExecutionMigration({
          actorId: latest.id,
          role: member.role,
          requestId,
          fingerprint,
          operatorActor: input.actor,
          reason: input.reason ?? null,
          forceOfflineAbandon: Boolean(input.forceOfflineAbandon),
          fromProfile,
          toProfile: targetProfile,
          oldThreadId,
          oldThreadRoute,
          now,
        });

        const migrationText = [
          `Execution backend migrated by ${input.actor}.`,
          `Previous thread: ${oldThreadId ?? 'none'} (${oldThreadLabel ?? 'unbound'}).`,
          `Target profile: ${executionRouteKey(targetRoute.backend, targetRoute.node)}/${targetProfile.model} (${targetProfile.reasoningEffort}).`,
          ...(input.reason ? [`Reason: ${input.reason}`] : []),
          ...(input.forceOfflineAbandon ? ['Mode: forceOfflineAbandon'] : []),
        ].join('\n');

        this.store.actors.recordExecutionEvent(latest.id, targetRoute, {
          threadId: oldThreadId ?? `migration:${generation}`,
          turnId: `migration:${generation}`,
          itemId: requestId,
          kind: 'turn_status',
          label: '执行底座迁移',
          text: migrationText,
          createdAt: now,
        });

        const inputId = `execution-migration:${latest.id}:${requestId}`;
        const contextText = [
          'Execution backend migration context.',
          `The task execution backend was explicitly migrated by ${input.actor} from ${fromProfile ? JSON.stringify(fromProfile) : (oldThreadLabel ?? 'unbound')} (thread ${oldThreadId ?? 'none'}) to ${JSON.stringify(targetProfile)}.`,
          ...(input.reason ? [`Migration reason: ${input.reason}`] : []),
          'Start from durable project, business task, and workspace state; inspect it before acting. Preserve prior decisions and authorizations. Do not replay effects whose outcomes are unknown.',
          `Original task source as data:\n${JSON.stringify(latest.source)}`,
        ].join('\n');
        if (!this.store.mailbox.inputs(latest.id).some(item => item.id === inputId)) {
          this.store.mailbox.receive(latest.id, {
            id: inputId, chatId: latest.chatId ?? '', senderId: 'runtime:execution-migration',
            chatType: 'group', text: contextText, attachments: [], createdAt: now,
          }, 'resume', { kind: 'recovery', previousTurnId: oldThreadId ?? 'unbound' });
          this.store.mailbox.markInput(inputId, 'held');
        }

        return {
          taskId: latest.id,
          previousThreadId: oldThreadId,
          previousThreadBackend: oldThreadRoute?.backend ?? null,
          previousThreadNode: oldThreadRoute?.node ?? null,
          fromProfile,
          toProfile: targetProfile,
          generation,
        };
      });
      const previousBackend = migrationResult.previousThreadBackend;
      if (migrationResult.previousThreadId && isSupportedExecutionBackend(previousBackend)) {
        if (this.executionRouter.hasBackend(previousBackend, migrationResult.previousThreadNode)) {
          await this.executionRouter.releaseThread(migrationResult.previousThreadId).catch(() => undefined);
        }
      }
    });
    return migrationResult;
  }
}
