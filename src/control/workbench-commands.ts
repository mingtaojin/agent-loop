import { z } from 'zod';
import type { Config } from '../config.js';
import {
  businessTaskSchema,
  closureOutcomeLabel,
  deliverableInputSchema,
  errorMessage,
  recordSchema,
  resolveProjectNodePool,
  TurnChangedError,
  type ApprovalAction,
  type BusinessTask,
  type DecisionResolution,
  type ProjectDecision,
  type Task,
} from '../domain.js';
import {
  allowedReasoningEfforts,
  boundWorkerNode,
  InvalidExecutionProfileError,
  normalizeExecutionNode,
  validateWorkerCapabilityProfile,
  workerCapabilityFromProfile,
} from '../execution.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ApprovalActionRow, ControlPlaneStore } from '../storage/index.js';
import type { ProjectToolCallInput } from '../tools.js';
import {
  WorkbenchCommandError,
  type WorkbenchApprovalInput,
  type WorkbenchApprovalResult,
  type WorkbenchArchiveProjectRuleInput,
  type WorkbenchArchiveProjectRuleResult,
  type WorkbenchBusinessLifecycleChange,
  type WorkbenchBusinessLifecycleInput,
  type WorkbenchBusinessLifecycleResult,
  type WorkbenchCommands,
  type WorkbenchControlInput,
  type WorkbenchControlResult,
  type WorkbenchRespondDecisionInput,
  type WorkbenchRespondDecisionResult,
  type WorkbenchSendMessageInput,
  type WorkbenchSendMessageResult,
  type WorkbenchSendWorkerMessageInput,
  type WorkbenchSendWorkerMessageResult,
  type WorkbenchUpdateReasoningEffortInput,
  type WorkbenchUpdateReasoningEffortResult,
  type WorkbenchUpsertProjectRuleInput,
  type WorkbenchUpsertProjectRuleResult,
} from '../dashboard/commands.js';
import type { InterruptManager } from './interrupt-manager.js';
import type { ActorWakeup, KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import { ProjectCommandConflictError, type ProjectCallOptions } from './project-commands.js';
import type { ActorReconciler } from './reconciler.js';

const MAX_MESSAGE_TEXT_LENGTH = 131_072;
const DASHBOARD_APPROVAL_SENDER_PREFIX = 'dashboard:operator:';

const lifecycleResultSchema = z.object({
  businessTask: businessTaskSchema,
});

const projectRuleResultSchema = z.object({
  accepted: z.literal(true),
  record: recordSchema,
});

function lifecycleMirrorText(businessTask: BusinessTask, lifecycle: WorkbenchBusinessLifecycleChange): string {
  if (lifecycle.kind === 'close') {
    const label = closureOutcomeLabel(lifecycle.outcome);
    return `[工作台] 业务任务「${businessTask.title}」已标记为${label}\n${lifecycle.summary}`;
  }
  return `[工作台] 业务任务「${businessTask.title}」已重新打开\n${lifecycle.summary}`;
}

function decisionMailboxText(decision: ProjectDecision): string {
  const header = decision.businessTaskId
    ? `[工作台拍板 · 业务任务 ${decision.businessTaskId}]`
    : '[工作台拍板]';
  const lines = [header, `待决策：${decision.title} (${decision.id})`];
  if (decision.resolution?.kind === 'resolved') {
    if (decision.resolution.selectedOptionId !== undefined) {
      const label = decision.resolution.selectedOptionLabel ?? decision.resolution.selectedOptionId;
      lines.push(`选择方案：${label} (${decision.resolution.selectedOptionId})`);
    }
    if (decision.resolution.note !== undefined) {
      const label = decision.resolution.selectedOptionId !== undefined ? '补充意见' : '自定义方案';
      lines.push(`${label}：${decision.resolution.note}`);
    }
  } else if (decision.resolution?.kind === 'dismissed') {
    lines.push('处置结果：操作员已关闭此待决策');
    lines.push(`关闭说明：${decision.resolution.reason}`);
  }
  return lines.join('\n');
}

function decisionMirrorText(decision: ProjectDecision): string {
  const lines = [`[工作台拍板] ${decision.title}`];
  if (decision.resolution?.kind === 'resolved') {
    if (decision.resolution.selectedOptionId !== undefined) {
      const label = decision.resolution.selectedOptionLabel ?? decision.resolution.selectedOptionId;
      lines.push(`方案：${label}`);
    }
    if (decision.resolution.note !== undefined) {
      const label = decision.resolution.selectedOptionId !== undefined ? '意见' : '自定义方案';
      lines.push(`${label}：${decision.resolution.note}`);
    }
  } else if (decision.resolution?.kind === 'dismissed') {
    lines.push(`结果：已关闭（${decision.resolution.reason}）`);
  }
  return lines.join('\n');
}

function resolveExistingApproval(
  existing: ApprovalActionRow,
  expectedSenderId: string,
  input: WorkbenchApprovalInput,
): WorkbenchApprovalResult {
  if (existing.action.senderId === expectedSenderId) {
    if (existing.action.decision === input.decision) {
      return {
        accepted: true,
        duplicate: true,
        taskId: input.taskId,
        requestId: input.requestId,
        decision: existing.action.decision,
        status: existing.status,
        approvalActionId: existing.id,
      };
    }
    throw new WorkbenchCommandError(409, 'Idempotency-Key 已被不同审批决策占用');
  }
  throw new WorkbenchCommandError(409, '审批请求已被处理', {
    approval: { id: existing.id, decision: existing.action.decision, status: existing.status },
  });
}

export class WorkbenchCommandService implements WorkbenchCommands {
  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly executionRouter: ExecutionRouter,
    private readonly interrupts: InterruptManager,
    private readonly reconciler: ActorReconciler,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly wakeup: ActorWakeup,
    private readonly projectCall: (taskId: string, call: ProjectToolCallInput, options?: ProjectCallOptions) => Promise<unknown>,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  async respondApproval(input: WorkbenchApprovalInput): Promise<WorkbenchApprovalResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const task = this.store.actors.findTask(input.taskId);
    if (!task) {
      throw new WorkbenchCommandError(404, '任务不存在');
    }

    const senderId = DASHBOARD_APPROVAL_SENDER_PREFIX + input.idempotencyKey;
    const findExisting = () => this.store.outbox.approvals(input.taskId).find(item =>
      item.action.requestId === input.requestId && item.action.epoch === input.epoch);

    const existing = findExisting();
    if (existing) {
      return resolveExistingApproval(existing, senderId, input);
    }

    const action: ApprovalAction = {
      id: 'dashboard-approval:' + input.idempotencyKey,
      taskId: input.taskId,
      threadId: input.threadId,
      turnId: input.turnId,
      requestId: input.requestId,
      epoch: input.epoch,
      decision: input.decision,
      chatId: task.chatId ?? 'dashboard',
      senderId,
    };

    try {
      await this.interrupts.approve(action, { channel: 'dashboard' });
    } catch (error) {
      const message = errorMessage(error);
      if (message === 'Approval action was already received') {
        const raced = findExisting();
        if (raced) return resolveExistingApproval(raced, senderId, input);
        throw new WorkbenchCommandError(409, '审批请求已被处理');
      }
      if (message === 'Agent Loop is closing') {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      if (
        message === 'Approval task association expired'
        || message === 'Approval card expired'
        || message === 'Approval card identity expired'
      ) {
        throw new WorkbenchCommandError(409, message);
      }
      if (message === 'Task is not bound to an enabled project') {
        throw new WorkbenchCommandError(404, message);
      }
      throw new WorkbenchCommandError(409, message);
    }

    return {
      accepted: true,
      duplicate: false,
      taskId: input.taskId,
      requestId: input.requestId,
      decision: input.decision,
      status: 'pending',
      approvalActionId: this.store.outbox.approvalKey(action),
    };
  }

  async controlActor(input: WorkbenchControlInput): Promise<WorkbenchControlResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const task = this.store.actors.findTask(input.taskId);
    if (!task) {
      throw new WorkbenchCommandError(404, '任务不存在');
    }
    if (!this.store.actors.membership(input.taskId)) {
      throw new WorkbenchCommandError(404, '任务未关联到任何项目');
    }

    const releaseStats = await this.reconciler.control(
      input.taskId,
      input.action,
      input.reason !== undefined ? { reason: input.reason } : undefined,
    );
    const updated = this.store.actors.task(input.taskId);
    return {
      ok: true,
      taskId: updated.id,
      action: input.action,
      status: updated.status,
      executionStatus: updated.executionStatus,
      ...(releaseStats !== undefined
        ? { releasedCount: releaseStats.releasedCount, resumedHeldCount: releaseStats.resumedHeldCount }
        : {}),
    };
  }

  async setBusinessTaskLifecycle(input: WorkbenchBusinessLifecycleInput): Promise<WorkbenchBusinessLifecycleResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const existing = this.store.projects.findBusinessTask(input.businessTaskId);
    if (!existing) {
      throw new WorkbenchCommandError(404, '业务任务不存在');
    }
    const routing = this.store.projects.routing(existing.projectId);
    if (!routing) {
      throw new WorkbenchCommandError(404, '项目不存在');
    }
    const coordinatorTaskId = routing.coordinatorTaskId;

    let rawResult: unknown;
    try {
      const toolCall: ProjectToolCallInput = input.lifecycle.kind === 'close'
        ? {
            tool: 'manage_business_task',
            arguments: {
              action: 'close',
              requestId: input.requestId,
              businessTaskId: existing.id,
              outcome: input.lifecycle.outcome,
              summary: input.lifecycle.summary,
              ...(input.lifecycle.deliverables !== undefined
                ? { deliverables: z.array(deliverableInputSchema).max(200).parse(input.lifecycle.deliverables) }
                : {}),
              ...(input.lifecycle.addDeliverables !== undefined
                ? { addDeliverables: z.array(deliverableInputSchema).max(200).parse(input.lifecycle.addDeliverables) }
                : {}),
              autoFinishWorkers: input.lifecycle.autoFinishWorkers ?? false,
              ...(input.lifecycle.dismissOpenDecisionsReason !== undefined
                ? { dismissOpenDecisionsReason: input.lifecycle.dismissOpenDecisionsReason }
                : {}),
            },
          }
        : {
            tool: 'manage_business_task',
            arguments: {
              action: 'reopen',
              requestId: input.requestId,
              businessTaskId: existing.id,
              status: input.lifecycle.status ?? 'open',
              ...(input.lifecycle.waitingCategory !== undefined ? { waitingCategory: input.lifecycle.waitingCategory } : {}),
              ...(input.lifecycle.waitingSummary !== undefined ? { waitingSummary: input.lifecycle.waitingSummary } : {}),
              summary: input.lifecycle.summary,
              ...(input.lifecycle.statusNote !== undefined ? { statusNote: input.lifecycle.statusNote } : {}),
            },
          };

      rawResult = await this.projectCall(coordinatorTaskId, toolCall, {
        expectedBusinessTaskVersion: input.expectedVersion,
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new WorkbenchCommandError(400, error.issues[0]?.message ?? '生命周期参数无效');
      }
      if (error instanceof ProjectCommandConflictError) {
        const latest = this.store.projects.findBusinessTask(input.businessTaskId);
        const details: Record<string, unknown> = {
          ...(error.details ?? {}),
          ...(latest ? { businessTask: latest } : {}),
        };
        throw new WorkbenchCommandError(409, error.message, Object.keys(details).length > 0 ? details : undefined);
      }
      const message = errorMessage(error);
      if (message === 'Runtime is stopping' || message === 'Project runtime is stopping') {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      if (
        message === 'Business task version conflict'
        || message === 'Business task is already closed'
        || message === 'Business task is not closed'
      ) {
        const latest = this.store.projects.findBusinessTask(input.businessTaskId);
        throw new WorkbenchCommandError(409, message, latest ? { businessTask: latest } : undefined);
      }
      if (
        message === 'Project request ID already has different content'
        || message === 'Project request conflicts with an existing receipt'
      ) {
        throw new WorkbenchCommandError(409, message);
      }
      if (
        message === 'Business task is not owned by this project'
        || message === 'Project unavailable'
        || message === 'Task is not bound to an enabled project'
      ) {
        throw new WorkbenchCommandError(404, message);
      }
      throw new WorkbenchCommandError(400, message);
    }

    const { businessTask } = lifecycleResultSchema.parse(rawResult);
    let mirrored = false;
    let mirrorOutputId: string | null = null;
    if (input.mirrorToFeishu) {
      const coordinator = this.store.actors.findTask(coordinatorTaskId);
      if (coordinator?.chatId) {
        const mirrorText = lifecycleMirrorText(businessTask, input.lifecycle);
        mirrorOutputId = 'dashboard-lifecycle:' + input.requestId;
        this.store.outbox.enqueue(coordinatorTaskId, mirrorText, mirrorOutputId);
        mirrored = true;
        void this.wakeup.flush(coordinatorTaskId).catch(error => this.reportProblem(coordinatorTaskId, error));
      }
    }

    return {
      ok: true,
      businessTask,
      mirrored,
      mirrorOutputId,
    };
  }

  async sendCoordinatorMessage(input: WorkbenchSendMessageInput): Promise<WorkbenchSendMessageResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const routing = this.store.projects.routing(input.projectId);
    if (!routing) {
      throw new WorkbenchCommandError(404, '项目不存在');
    }
    if (input.text.trim().length === 0) {
      throw new WorkbenchCommandError(400, '消息内容不能为空');
    }
    if (input.text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new WorkbenchCommandError(400, '消息内容超出长度限制');
    }

    let business: BusinessTask | null = null;
    if (input.businessTaskId !== undefined) {
      business = this.store.projects.findBusinessTask(input.businessTaskId);
      if (!business) {
        throw new WorkbenchCommandError(404, '业务任务不存在');
      }
      if (business.projectId !== input.projectId) {
        throw new WorkbenchCommandError(400, '业务任务不属于当前项目');
      }
    }

    const coordinatorTaskId = routing.coordinatorTaskId;
    const storedText = business
      ? `[工作台 · 业务任务 ${business.id} · ${business.title}]\n${input.text}`
      : input.text;
    const inputId = 'dashboard:' + input.idempotencyKey;

    let shouldAdvance = false;
    const result = await this.lanes.run(coordinatorTaskId, async (): Promise<WorkbenchSendMessageResult> => {
      if (this.lifecycle.isStopping()) {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      const existing = this.store.mailbox.input(coordinatorTaskId, inputId);
      if (existing) {
        if (existing.message.text !== storedText) {
          throw new WorkbenchCommandError(409, 'Idempotency-Key 已被不同消息内容占用');
        }
        return {
          accepted: true,
          duplicate: true,
          projectId: input.projectId,
          coordinatorTaskId,
          businessTaskId: business?.id ?? null,
          inputId,
          status: existing.status,
          interrupted: false,
          mirrored: false,
        };
      }

      const coordinator = this.store.actors.task(coordinatorTaskId);
      this.store.mailbox.receive(coordinatorTaskId, {
        id: inputId,
        chatId: coordinator.chatId ?? '',
        senderId: this.config.feishu.userOpenId,
        chatType: 'group',
        text: storedText,
        attachments: [],
        createdAt: Date.now(),
      }, 'user');

      const savedInput = this.store.mailbox.input(coordinatorTaskId, inputId);
      if (!savedInput) {
        throw new WorkbenchCommandError(503, '消息入队失败');
      }

      let mirrored = false;
      let mirrorOutputId: string | null = null;
      if (input.mirrorToFeishu && coordinator.chatId) {
        const mirrorText = business
          ? `[工作台 -> 协调者 · ${business.title}]\n${input.text}`
          : `[工作台 -> 协调者]\n${input.text}`;
        mirrorOutputId = 'dashboard-mirror:' + input.idempotencyKey;
        this.store.outbox.enqueue(coordinatorTaskId, mirrorText, mirrorOutputId);
        mirrored = true;
      }

      const interrupted = input.interruptCurrentTurn
        ? await this.interruptActiveTurn(coordinatorTaskId, coordinator)
        : false;

      shouldAdvance = true;
      return {
        accepted: true,
        duplicate: false,
        projectId: input.projectId,
        coordinatorTaskId,
        businessTaskId: business?.id ?? null,
        inputId,
        status: savedInput.status,
        interrupted,
        mirrored,
        mirrorOutputId,
      };
    });

    if (shouldAdvance && (this.lifecycle.isRunning() || !this.lifecycle.isStarted())) {
      void this.wakeup.advance(coordinatorTaskId).catch(error => this.reportProblem(coordinatorTaskId, error));
    }

    return result;
  }

  async sendWorkerMessage(input: WorkbenchSendWorkerMessageInput): Promise<WorkbenchSendWorkerMessageResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    if (input.text.trim().length === 0) {
      throw new WorkbenchCommandError(400, '消息内容不能为空');
    }
    if (input.text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new WorkbenchCommandError(400, '消息内容超出长度限制');
    }

    const initialTask = this.store.actors.findTask(input.taskId);
    if (!initialTask) {
      throw new WorkbenchCommandError(404, '任务不存在');
    }
    const membership = this.store.actors.membership(input.taskId);
    if (!membership) {
      throw new WorkbenchCommandError(404, '任务未关联到任何项目');
    }
    const enabled = this.config.projects.some(p => p.id === membership.projectId);
    const routing = this.store.projects.routing(membership.projectId);
    if (!enabled || !routing) {
      throw new WorkbenchCommandError(404, '项目不存在或未启用');
    }
    if (membership.role !== 'worker') {
      throw new WorkbenchCommandError(400, '目标任务不是 Worker，请使用项目协调者消息通道');
    }

    const inputId = 'dashboard:' + input.idempotencyKey;
    let shouldAdvance = false;
    const result = await this.lanes.run(input.taskId, async (): Promise<WorkbenchSendWorkerMessageResult> => {
      if (this.lifecycle.isStopping()) {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      const worker = this.store.actors.task(input.taskId);
      const businessTaskId = this.store.actors.businessTaskIdForActor(input.taskId);

      const existing = this.store.mailbox.input(input.taskId, inputId);
      if (existing) {
        if (existing.message.text !== input.text) {
          throw new WorkbenchCommandError(409, 'Idempotency-Key 已被不同消息内容占用');
        }
        return {
          accepted: true,
          duplicate: true,
          projectId: membership.projectId,
          taskId: input.taskId,
          businessTaskId,
          inputId,
          status: existing.status,
          interrupted: false,
          mirrored: false,
        };
      }

      if (worker.status === 'paused') {
        throw new WorkbenchCommandError(409, '该 Worker 已暂停，请先恢复运行后再发送追问');
      }
      if (worker.status === 'failed') {
        throw new WorkbenchCommandError(409, '该 Worker 当前处于执行失败状态，请先恢复运行后再发送追问');
      }

      const directMessage = {
        id: inputId,
        chatId: '',
        senderId: this.config.feishu.userOpenId,
        chatType: 'group' as const,
        text: input.text,
        attachments: [],
        createdAt: Date.now(),
      };
      const inserted = this.store.mailbox.receive(
        input.taskId,
        directMessage,
        'user',
        { kind: 'user', message: directMessage },
      );

      const savedInput = this.store.mailbox.input(input.taskId, inputId);
      if (!savedInput) {
        if (!inserted) {
          throw new WorkbenchCommandError(409, 'Idempotency-Key 已被其他会话占用');
        }
        throw new WorkbenchCommandError(503, '消息入队失败');
      }

      const interrupted = input.interruptCurrentTurn
        ? await this.interruptActiveTurn(input.taskId, worker)
        : false;

      shouldAdvance = true;
      return {
        accepted: true,
        duplicate: false,
        projectId: membership.projectId,
        taskId: input.taskId,
        businessTaskId,
        inputId,
        status: savedInput.status,
        interrupted,
        mirrored: false,
      };
    });

    if (shouldAdvance && (this.lifecycle.isRunning() || !this.lifecycle.isStarted())) {
      void this.wakeup.advance(input.taskId).catch(error => this.reportProblem(input.taskId, error));
    }

    return result;
  }

  async respondDecision(input: WorkbenchRespondDecisionInput): Promise<WorkbenchRespondDecisionResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const routing = this.store.projects.routing(input.projectId);
    if (!routing) {
      throw new WorkbenchCommandError(404, '项目不存在');
    }
    const trimmedNote = input.note?.trim() || undefined;
    if (input.outcome === 'resolved' && !input.selectedOptionId && !trimmedNote) {
      throw new WorkbenchCommandError(400, '拍板需选择方案或填写处理意见');
    }
    if (input.outcome === 'dismissed' && input.selectedOptionId !== undefined) {
      throw new WorkbenchCommandError(400, '关闭待决策时不能指定方案选项');
    }

    const coordinatorTaskId = routing.coordinatorTaskId;
    const inputId = 'dashboard:decision:' + input.idempotencyKey;

    const result = await this.lanes.run(coordinatorTaskId, async (): Promise<WorkbenchRespondDecisionResult> => {
      if (this.lifecycle.isStopping()) {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      const existing = this.store.projects.findDecision(input.decisionId);
      if (!existing || existing.projectId !== input.projectId) {
        throw new WorkbenchCommandError(404, '待决策事项不存在');
      }

      const now = Date.now();
      const resolution: DecisionResolution = input.outcome === 'resolved'
        ? {
            kind: 'resolved',
            channel: 'dashboard',
            ...(input.selectedOptionId !== undefined ? { selectedOptionId: input.selectedOptionId } : {}),
            ...(trimmedNote !== undefined ? { note: trimmedNote } : {}),
            actor: 'dashboard:operator',
            at: now,
          }
        : {
            kind: 'dismissed',
            channel: 'dashboard',
            reason: trimmedNote || '操作员在工作台关闭此待决策',
            actor: 'dashboard:operator',
            at: now,
          };

      const coordinator = this.store.actors.task(coordinatorTaskId);
      const txResult = this.store.transaction(() => {
        let resolved: { decision: ProjectDecision; duplicate: boolean };
        try {
          resolved = this.store.projects.resolveDecision({
            projectId: input.projectId,
            decisionId: input.decisionId,
            resolution,
            responseIdempotencyKey: 'dashboard:' + input.idempotencyKey,
            now,
          });
        } catch (error) {
          if (error instanceof z.ZodError) {
            throw new WorkbenchCommandError(400, error.issues[0]?.message ?? '拍板参数无效');
          }
          const message = errorMessage(error);
          if (message === 'Decision is already closed') {
            const latest = this.store.projects.findDecision(input.decisionId);
            throw new WorkbenchCommandError(409, message, latest ? { decision: latest } : undefined);
          }
          if (message === 'Decision response idempotency conflict') {
            throw new WorkbenchCommandError(409, message);
          }
          if (message === 'Selected decision option does not exist') {
            throw new WorkbenchCommandError(400, message);
          }
          if (message === 'Decision is not owned by this project') {
            throw new WorkbenchCommandError(404, message);
          }
          throw error;
        }

        if (resolved.duplicate) {
          const existingInput = this.store.mailbox.input(coordinatorTaskId, inputId);
          return {
            duplicate: true as const,
            decision: resolved.decision,
            inputId: existingInput ? inputId : null,
            mirrored: false,
          };
        }

        this.store.mailbox.receive(coordinatorTaskId, {
          id: inputId,
          chatId: coordinator.chatId ?? '',
          senderId: this.config.feishu.userOpenId,
          chatType: 'group',
          text: decisionMailboxText(resolved.decision),
          attachments: [],
          createdAt: now,
        }, 'user');

        let mirrored = false;
        let mirrorOutputId: string | null = null;
        if (input.mirrorToFeishu && coordinator.chatId) {
          mirrorOutputId = 'dashboard-decision-mirror:' + input.idempotencyKey;
          this.store.outbox.enqueue(
            coordinatorTaskId,
            decisionMirrorText(resolved.decision),
            mirrorOutputId,
          );
          mirrored = true;
        }

        return {
          duplicate: false as const,
          decision: resolved.decision,
          inputId,
          mirrored,
          mirrorOutputId,
        };
      });

      if (txResult.duplicate) {
        return {
          accepted: true,
          duplicate: true,
          projectId: input.projectId,
          coordinatorTaskId,
          decision: txResult.decision,
          inputId: txResult.inputId,
          interrupted: false,
          mirrored: false,
          mirrorOutputId: null,
        };
      }

      const interrupted = input.interruptCurrentTurn
        ? await this.interruptActiveTurn(coordinatorTaskId, coordinator)
        : false;

      return {
        accepted: true,
        duplicate: false,
        projectId: input.projectId,
        coordinatorTaskId,
        decision: txResult.decision,
        inputId: txResult.inputId,
        interrupted,
        mirrored: txResult.mirrored,
        mirrorOutputId: txResult.mirrorOutputId,
      };
    });

    if (!result.duplicate && (this.lifecycle.isRunning() || !this.lifecycle.isStarted())) {
      void this.wakeup.advance(coordinatorTaskId).catch(error => this.reportProblem(coordinatorTaskId, error));
    }

    return result;
  }

  async updateReasoningEffort(input: WorkbenchUpdateReasoningEffortInput): Promise<WorkbenchUpdateReasoningEffortResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    return this.lanes.run(input.taskId, async (): Promise<WorkbenchUpdateReasoningEffortResult> => {
      if (this.lifecycle.isStopping()) {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      const task = this.store.actors.findTask(input.taskId);
      const membership = task ? this.store.actors.membership(input.taskId) : null;
      if (!task || !membership) {
        throw new WorkbenchCommandError(404, '任务不存在或未关联到任何项目');
      }

      const workerExec = membership.role === 'worker' ? (task.workerExecution ?? null) : null;
      const baseCapability = membership.role === 'worker'
        ? workerExec?.capability ?? null
        : workerCapabilityFromProfile(this.config.execution.coordinator);
      if (!baseCapability) {
        throw new WorkbenchCommandError(404, '任务缺少有效的执行配置');
      }

      const allowed = allowedReasoningEfforts(baseCapability.backend, baseCapability.model);
      if (!allowed.includes(input.reasoningEffort)) {
        const supported = allowed.length > 0 ? allowed.join(', ') : '无可用选项';
        throw new WorkbenchCommandError(
          400,
          `模型 ${baseCapability.model}（${baseCapability.backend}）不支持思考强度「${input.reasoningEffort}」，可选值：${supported}`,
        );
      }

      const nextCapability = { ...baseCapability, reasoningEffort: input.reasoningEffort };
      try {
        validateWorkerCapabilityProfile(membership.role, nextCapability);
      } catch (error) {
        if (error instanceof InvalidExecutionProfileError) {
          throw new WorkbenchCommandError(
            400,
            `模型 ${baseCapability.model}（${baseCapability.backend}）不支持思考强度「${input.reasoningEffort}」：${error.message}`,
          );
        }
        throw new WorkbenchCommandError(400, errorMessage(error));
      }

      this.store.actors.updateReasoningEffort(task.id, input.reasoningEffort, Date.now());
      if (membership.role === 'worker') {
        const resolvedBoundNode = (workerExec ? boundWorkerNode(workerExec) : null) ?? task.threadNode;
        const node = resolvedBoundNode !== null ? normalizeExecutionNode(resolvedBoundNode) : null;
        const placementStatus = node !== null ? 'bound' as const : 'unbound' as const;
        const projectConfig = this.config.projects.find(project => project.id === membership.projectId);
        const candidateNodes = placementStatus === 'unbound'
          ? [
              ...(workerExec?.placement.kind === 'unbound' && workerExec.placement.candidateNodes !== null
                ? workerExec.placement.candidateNodes
                : resolveProjectNodePool(projectConfig ?? {})),
            ]
          : undefined;
        return {
          ok: true,
          taskId: task.id,
          role: membership.role,
          execution: {
            backend: baseCapability.backend,
            node,
            model: baseCapability.model,
            reasoningEffort: input.reasoningEffort,
            allowedEfforts: [...allowed],
            placementStatus,
            ...(candidateNodes !== undefined ? { candidateNodes } : {}),
            ...(workerExec ? { queuePriority: workerExec.queuePriority } : {}),
          },
          appliesOn: task.executionStatus === 'running' ? 'next_turn' : 'next_interaction',
        };
      }

      const node = normalizeExecutionNode(this.config.execution.coordinator.node);
      return {
        ok: true,
        taskId: task.id,
        role: membership.role,
        execution: {
          backend: baseCapability.backend,
          node,
          model: baseCapability.model,
          reasoningEffort: input.reasoningEffort,
          allowedEfforts: [...allowed],
        },
        appliesOn: task.executionStatus === 'running' ? 'next_turn' : 'next_interaction',
      };
    });
  }

  async upsertProjectRule(input: WorkbenchUpsertProjectRuleInput): Promise<WorkbenchUpsertProjectRuleResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const routing = this.store.projects.routing(input.projectId);
    if (!routing) {
      throw new WorkbenchCommandError(404, '项目不存在');
    }
    const key = input.key.trim();
    const text = input.text.trim();
    if (!key) throw new WorkbenchCommandError(400, '规则键名不能为空');
    if (!text) throw new WorkbenchCommandError(400, '规则内容不能为空');
    if (text.length > MAX_MESSAGE_TEXT_LENGTH) {
      throw new WorkbenchCommandError(400, '规则内容超出长度限制');
    }

    const requestId = 'dashboard-rule:' + input.idempotencyKey;
    const existingReceipt = this.store.projects.receipt(input.projectId, routing.coordinatorTaskId, requestId);
    const duplicate = existingReceipt?.status === 'committed';
    let rawResult: unknown;
    try {
      rawResult = await this.projectCall(routing.coordinatorTaskId, {
        tool: 'manage_project_rule',
        arguments: {
          action: 'upsert',
          requestId,
          key,
          kind: input.kind,
          scope: { kind: input.scope },
          text: input.text,
        },
      });
    } catch (error) {
      throw this.mapProjectRuleError(error);
    }

    const { record } = projectRuleResultSchema.parse(rawResult);
    return {
      ok: true,
      duplicate,
      projectId: input.projectId,
      record,
    };
  }

  async archiveProjectRule(input: WorkbenchArchiveProjectRuleInput): Promise<WorkbenchArchiveProjectRuleResult> {
    if (this.lifecycle.isStopping()) {
      throw new WorkbenchCommandError(503, '控制平面正在停止');
    }
    const routing = this.store.projects.routing(input.projectId);
    if (!routing) {
      throw new WorkbenchCommandError(404, '项目不存在');
    }
    const key = input.key.trim();
    if (!key) throw new WorkbenchCommandError(400, '规则键名不能为空');
    const trimmedReason = input.reason?.trim() || undefined;

    const requestId = 'dashboard-rule-archive:' + input.idempotencyKey;
    const existingReceipt = this.store.projects.receipt(input.projectId, routing.coordinatorTaskId, requestId);
    const duplicate = existingReceipt?.status === 'committed';
    let rawResult: unknown;
    try {
      rawResult = await this.projectCall(routing.coordinatorTaskId, {
        tool: 'manage_project_rule',
        arguments: {
          action: 'archive',
          requestId,
          key,
          scope: { kind: input.scope },
          ...(trimmedReason !== undefined ? { reason: trimmedReason } : {}),
        },
      });
    } catch (error) {
      throw this.mapProjectRuleError(error);
    }

    const { record } = projectRuleResultSchema.parse(rawResult);
    return {
      ok: true,
      duplicate,
      projectId: input.projectId,
      record,
    };
  }

  private mapProjectRuleError(error: unknown): WorkbenchCommandError {
    if (error instanceof WorkbenchCommandError) return error;
    if (error instanceof z.ZodError) {
      return new WorkbenchCommandError(400, error.issues[0]?.message ?? '规则参数无效');
    }
    if (error instanceof ProjectCommandConflictError) {
      return new WorkbenchCommandError(409, error.message, error.details);
    }
    const message = errorMessage(error);
    if (message === 'Runtime is stopping' || message === 'Project runtime is stopping') {
      return new WorkbenchCommandError(503, '控制平面正在停止');
    }
    if (message.includes('does not exist') || message === 'Project unavailable' || message === 'Task is not bound to an enabled project') {
      return new WorkbenchCommandError(404, message);
    }
    if (
      message.includes('already archived')
      || message.includes('already has different content')
      || message.includes('conflicts with existing history')
      || message.includes('conflicts with an existing receipt')
    ) {
      return new WorkbenchCommandError(409, message);
    }
    return new WorkbenchCommandError(400, message);
  }

  private async interruptActiveTurn(taskId: string, task: Task): Promise<boolean> {
    if (
      !task.threadId
      || task.status === 'paused'
      || (task.executionStatus !== 'running' && task.status !== 'running')
    ) {
      return false;
    }
    try {
      const obs = await this.reconciler.observation(task);
      const obsStatus = 'kind' in obs ? obs.kind : obs.status;
      if (obsStatus !== 'running' || !obs.turnId) {
        return false;
      }
      try {
        await this.executionRouter.interrupt({ threadId: task.threadId, turnId: obs.turnId });
        return true;
      } catch (error) {
        if (error instanceof TurnChangedError) {
          return false;
        }
        const after = await this.reconciler.inspect(task.threadId).catch(() => null);
        if (after && after.status !== 'running') {
          return false;
        }
        this.reportProblem(`workbench-interrupt:${taskId}`, error);
        return false;
      }
    } catch (error) {
      this.reportProblem(`workbench-interrupt:${taskId}`, error);
      return false;
    }
  }
}
