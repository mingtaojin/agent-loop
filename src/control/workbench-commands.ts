import { z } from 'zod';
import type { Config } from '../config.js';
import {
  businessTaskSchema,
  errorMessage,
  TurnChangedError,
  type ApprovalAction,
  type BusinessTask,
} from '../domain.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ApprovalActionRow, ControlPlaneStore } from '../storage/index.js';
import type { ProjectToolCall } from '../tools.js';
import {
  WorkbenchCommandError,
  type WorkbenchApprovalInput,
  type WorkbenchApprovalResult,
  type WorkbenchBusinessLifecycleChange,
  type WorkbenchBusinessLifecycleInput,
  type WorkbenchBusinessLifecycleResult,
  type WorkbenchCommands,
  type WorkbenchControlInput,
  type WorkbenchControlResult,
  type WorkbenchSendMessageInput,
  type WorkbenchSendMessageResult,
} from '../dashboard/commands.js';
import type { InterruptManager } from './interrupt-manager.js';
import type { ActorWakeup, KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { ActorReconciler } from './reconciler.js';

const MAX_MESSAGE_TEXT_LENGTH = 131_072;
const DASHBOARD_APPROVAL_SENDER_PREFIX = 'dashboard:operator:';

const lifecycleResultSchema = z.object({
  businessTask: businessTaskSchema,
});

function lifecycleMirrorText(businessTask: BusinessTask, lifecycle: WorkbenchBusinessLifecycleChange): string {
  if (lifecycle.kind === 'historical') {
    const label = lifecycle.outcome === 'delivered' ? '已交付' : '已终止';
    return `[工作台] 业务任务「${businessTask.title}」已标记为${label}\n${lifecycle.summary}`;
  }
  return `[工作台] 业务任务「${businessTask.title}」已重新激活\n${lifecycle.summary}`;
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
      };
    }
    throw new WorkbenchCommandError(409, 'Idempotency-Key 已被不同审批决策占用');
  }
  throw new WorkbenchCommandError(409, '审批请求已被处理');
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
    private readonly projectCall: (taskId: string, call: ProjectToolCall) => Promise<unknown>,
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
      rawResult = await this.projectCall(coordinatorTaskId, {
        tool: 'project_action',
        arguments: {
          action: 'set_business_task_lifecycle',
          requestId: input.requestId,
          businessTaskId: existing.id,
          expectedVersion: input.expectedVersion,
          lifecycle: input.lifecycle,
        },
      });
    } catch (error) {
      if (error instanceof z.ZodError) {
        throw new WorkbenchCommandError(400, error.issues[0]?.message ?? '生命周期参数无效');
      }
      const message = errorMessage(error);
      if (message === 'Runtime is stopping' || message === 'Project runtime is stopping') {
        throw new WorkbenchCommandError(503, '控制平面正在停止');
      }
      if (
        message === 'Business task version conflict'
        || message === 'Project request ID already has different content'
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
    if (input.mirrorToFeishu) {
      const coordinator = this.store.actors.findTask(coordinatorTaskId);
      if (coordinator?.chatId) {
        const mirrorText = lifecycleMirrorText(businessTask, input.lifecycle);
        this.store.outbox.enqueue(coordinatorTaskId, mirrorText, 'dashboard-lifecycle:' + input.requestId);
        mirrored = true;
        void this.wakeup.flush(coordinatorTaskId).catch(error => this.reportProblem(coordinatorTaskId, error));
      }
    }

    return {
      ok: true,
      businessTask,
      mirrored,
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
      if (input.mirrorToFeishu && coordinator.chatId) {
        const mirrorText = business
          ? `[工作台 -> 协调者 · ${business.title}]\n${input.text}`
          : `[工作台 -> 协调者]\n${input.text}`;
        this.store.outbox.enqueue(coordinatorTaskId, mirrorText, 'dashboard-mirror:' + input.idempotencyKey);
        mirrored = true;
      }

      let interrupted = false;
      if (
        input.interruptCurrentTurn
        && coordinator.threadId
        && coordinator.status !== 'paused'
        && (coordinator.executionStatus === 'running' || coordinator.status === 'running')
      ) {
        try {
          const obs = await this.reconciler.observation(coordinator);
          const obsStatus = 'kind' in obs ? obs.kind : obs.status;
          if (obsStatus === 'running' && obs.turnId) {
            try {
              await this.executionRouter.interrupt({ threadId: coordinator.threadId, turnId: obs.turnId });
              interrupted = true;
            } catch (error) {
              if (error instanceof TurnChangedError) {
                interrupted = false;
              } else {
                const after = await this.reconciler.inspect(coordinator.threadId).catch(() => null);
                if (after && after.status !== 'running') {
                  interrupted = false;
                } else {
                  this.reportProblem(`workbench-interrupt:${coordinatorTaskId}`, error);
                }
              }
            }
          }
        } catch (error) {
          this.reportProblem(`workbench-interrupt:${coordinatorTaskId}`, error);
        }
      }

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
      };
    });

    if (shouldAdvance && (this.lifecycle.isRunning() || !this.lifecycle.isStarted())) {
      void this.wakeup.advance(coordinatorTaskId).catch(error => this.reportProblem(coordinatorTaskId, error));
    }

    return result;
  }
}
