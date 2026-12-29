import type { Config } from '../config.js';
import { errorMessage, type ApprovalAction, type ExecutionSnapshot, type InterruptCardRecord, type Task } from '../domain.js';
import type { FeishuPort, RunningActivity } from '../ports.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import { WORKBENCH_APPROVAL_CHAT_ID, type ControlPlaneStore } from '../storage/index.js';
import { assertGroupBinding, GroupManager, groupGeneration } from './group-manager.js';
import type { ActorWakeup, RuntimeLifecycle } from './lanes.js';
import type { OutboxDispatcher } from './outbox-dispatcher.js';
import type { ProjectCommandService } from './project-commands.js';
import type { PromptAssembler } from './prompt-assembler.js';

function approvalPromptPreview(prompt: string, maxChars = 160): string {
  const singleLine = prompt.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, maxChars - 1)}…`;
}

export class InterruptManager {
  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly feishu: FeishuPort,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: ProjectCommandService,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly outbox: OutboxDispatcher,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly wakeup: ActorWakeup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  private async syncRemoteCard(card: InterruptCardRecord | null, content: string, closed: boolean): Promise<void> {
    if (!card?.cardId || !this.feishu.updateCard) return;
    try {
      await this.feishu.updateCard({
        cardId: card.cardId,
        sequence: card.sequence,
        uuid: card.uuid ?? card.id,
        content,
        closed,
      });
    } catch (error) {
      this.reportProblem(`card-update:${card.id}`, error);
    }
  }

  private async expireCard(card: InterruptCardRecord, reason: string, remoteContent: string): Promise<void> {
    const baseUuid = card.uuid ?? card.id;
    const nextSeq = Math.max(card.sequence + 1, 2);
    const updated = this.store.outbox.updateInterruptCard(card.id, {
      status: 'expired',
      sequence: nextSeq,
      uuid: `${baseUuid}:expired:${nextSeq}`,
    });
    this.store.outbox.dropApprovalOutboxForCard(card.id, reason);
    await this.syncRemoteCard(updated, remoteContent, true);
  }

  private async rejectExpiredNativeRequest(taskId: string, request: ExecutionSnapshot['requests'][number]): Promise<void> {
    try {
      await this.executionRouter.respondApproval({ request, decision: 'reject' });
    } catch (error) {
      this.reportProblem(`expired-approval:${taskId}:${request.id}`, error);
    }
  }

  async syncRequests(
    task: Task,
    snapshot: ExecutionSnapshot | RunningActivity,
    oldRequests: Set<string>,
    _status: string,
    persist: (task: Task) => void,
  ): Promise<void> {
    for (const request of snapshot.requests) {
      const identity = `${request.connectionEpoch}:${request.id}`;
      if (!oldRequests.has(identity)) {
        this.projects.observe(task, `request:${identity}`, `${request.kind}: ${request.prompt}`, request.kind === 'question' ? 'question' : 'native_request');
        if (request.kind !== 'approval' && request.kind !== 'permissions') {
          this.outbox.notify(task, request.prompt, `request:${identity}`);
        }
      }
    }
    persist(task);
    const approvals = snapshot.requests.filter(request => request.kind === 'approval' || request.kind === 'permissions');
    const now = Date.now();
    const activeApprovalsByKey = new Map(
      approvals.map(request => [JSON.stringify([request.id, request.connectionEpoch, request.threadId, request.turnId]), request]),
    );
    const expiredKeys = new Set<string>();
    for (const openCard of this.store.outbox.openInterruptCardsForActor(task.id)) {
      const cardKey = JSON.stringify([openCard.requestId, openCard.connectionEpoch, openCard.threadId, openCard.turnId]);
      const expiredByTime = now > openCard.expiresAt;
      const activeRequest = activeApprovalsByKey.get(cardKey);
      const missingRequest = !activeRequest;
      if (expiredByTime || missingRequest) {
        const hasInFlightApproval = this.store.outbox.approvals(task.id).some(item =>
          item.action.requestId === openCard.requestId
          && item.action.epoch === openCard.connectionEpoch
          && item.status === 'processing');
        if (hasInFlightApproval) continue;
        if (expiredByTime && activeRequest) {
          expiredKeys.add(cardKey);
          await this.rejectExpiredNativeRequest(task.id, activeRequest);
        }
        await this.expireCard(
          openCard,
          expiredByTime ? '审批卡片已过期' : '原生审批请求已失效',
          expiredByTime ? '审批请求已过期，卡片已关闭' : '原生审批请求已失效，卡片已关闭',
        );
      }
    }
    const openApprovals = approvals.filter(request =>
      !expiredKeys.has(JSON.stringify([request.id, request.connectionEpoch, request.threadId, request.turnId])));
    if (openApprovals.length && task.status !== 'paused') {
      const membership = this.store.actors.membership(task.id);
      if (membership?.role === 'coordinator') {
        try {
          task.chatId = await this.groups.open(task.id);
          assertGroupBinding(this.store, task.id, task.chatId);
          const generation = groupGeneration(this.store, task.id);
          for (const request of openApprovals) {
            this.store.outbox.enqueueApprovalCard({
              actorId: task.id,
              request,
              chatId: task.chatId,
              groupGeneration: generation,
              ownerId: this.config.feishu.userOpenId,
            });
          }
        } catch (error) {
          task.chatId = this.store.actors.task(task.id).chatId;
          this.reportProblem(`approval-group:${task.id}`, error);
        }
      } else if (membership?.role === 'worker') {
        const generation = groupGeneration(this.store, task.id);
        const coordinator = this.store.projects.routing(membership.projectId)?.coordinatorTaskId ?? null;
        const businessTaskId = this.store.actors.businessTaskIdForActor(task.id);
        const businessTitle = businessTaskId ? this.store.projects.findBusinessTask(businessTaskId)?.title ?? null : null;
        const targetLabel = businessTitle ? `任务「${businessTitle}」（Worker ${task.id}）` : `Worker ${task.id}`;
        let enqueuedReminder = false;
        for (const request of openApprovals) {
          this.store.outbox.recordWorkbenchApprovalCard({
            actorId: task.id,
            request,
            groupGeneration: generation,
            ownerId: this.config.feishu.userOpenId,
          });
          if (coordinator) {
            const reminderKey = `approval-workbench:${task.id}:${request.connectionEpoch}:${request.id}`;
            if (!this.store.outbox.hasOutput(coordinator, reminderKey)) {
              const kindLabel = request.kind === 'permissions' ? '权限确认' : '执行审批';
              const preview = approvalPromptPreview(request.prompt, 160);
              const reminderText = preview
                ? `[${kindLabel}] ${targetLabel} 需要审批，请前往 Agent Loop 工作台处理。\n摘要：${preview}`
                : `[${kindLabel}] ${targetLabel} 需要审批，请前往 Agent Loop 工作台处理。`;
              this.store.outbox.enqueue(coordinator, reminderText, reminderKey);
              enqueuedReminder = true;
            }
          }
        }
        if (enqueuedReminder && coordinator) {
          const coordinatorTask = this.store.actors.task(coordinator);
          if (coordinatorTask.chatId && (this.lifecycle.isRunning() || !this.lifecycle.isStarted())) {
            void this.wakeup.flush(coordinator).catch(error => this.reportProblem(coordinator, error));
          }
        }
      }
    }
  }

  async approve(action: ApprovalAction, options?: { channel?: 'feishu' | 'dashboard' }): Promise<void> {
    const channel = options?.channel ?? 'feishu';
    if (this.lifecycle.isStopping()) throw new Error('Agent Loop is closing');
    if (channel !== 'dashboard' && action.senderId !== this.config.feishu.userOpenId) {
      throw new Error('Approval actor is not authorized');
    }
    const task = this.store.actors.task(action.taskId);
    this.prompts.requireMember(task);
    const generation = groupGeneration(this.store, task.id);
    const card = this.store.outbox.interruptCardForRequest(action.requestId, {
      actorId: task.id,
      connectionEpoch: action.epoch,
      groupGeneration: generation,
    }) ?? this.store.outbox.interruptCardForRequest(action.requestId, {
      actorId: task.id,
      connectionEpoch: action.epoch,
    }) ?? this.store.outbox.interruptCardForRequest(action.requestId, {
      actorId: task.id,
    });
    if (channel !== 'dashboard' && card?.chatId === WORKBENCH_APPROVAL_CHAT_ID) {
      throw new Error('Approval task association expired');
    }
    if (card?.kind === 'native_approval' && card.messageId && action.messageId && card.messageId !== action.messageId) {
      throw new Error('Approval card identity expired');
    }
    if (card && Date.now() > card.expiresAt) {
      const liveRequest = task.requests.find(item =>
        item.id === action.requestId && item.connectionEpoch === action.epoch && ['approval', 'permissions'].includes(item.kind));
      if (liveRequest) await this.rejectExpiredNativeRequest(task.id, liveRequest);
      if (card.status === 'queued' || card.status === 'pending') {
        await this.expireCard(card, '审批卡片已过期', '审批请求已过期，卡片已关闭');
      }
      throw new Error('Approval card expired');
    }
    const request = task.requests.find(item => item.id === action.requestId && item.connectionEpoch === action.epoch);
    const chatMismatch = channel !== 'dashboard' && task.chatId !== action.chatId;
    if (task.status === 'paused' || task.status === 'failed' || chatMismatch || task.threadId !== action.threadId
      || task.turnId !== action.turnId || !request || !['approval', 'permissions'].includes(request.kind)) {
      throw new Error('Approval task association expired');
    }
    if (!this.store.outbox.queueApproval(action)) throw new Error('Approval action was already received');
    if (card && card.status === 'pending' && card.sequence < 1) {
      this.store.outbox.updateInterruptCard(card.id, { sequence: 1 });
    }
    if (this.lifecycle.isRunning() || !this.lifecycle.isStarted()) {
      void this.wakeup.advance(task.id).catch(error => this.reportProblem(task.id, error));
    }
  }

  async processApprovals(task: Task, snapshot: Pick<ExecutionSnapshot, 'requests'>): Promise<boolean> {
    let resolvedAny = false;
    const generation = groupGeneration(this.store, task.id);
    const findCard = (requestId: string, epoch: string) =>
      this.store.outbox.interruptCardForRequest(requestId, { actorId: task.id, connectionEpoch: epoch, groupGeneration: generation })
      ?? this.store.outbox.interruptCardForRequest(requestId, { actorId: task.id, connectionEpoch: epoch })
      ?? this.store.outbox.interruptCardForRequest(requestId, { actorId: task.id });

    for (const queued of this.store.outbox.approvals(task.id)) {
      if (queued.status === 'processing') {
        this.store.outbox.markApproval(queued.id, 'uncertain', 'Approval acknowledgement was lost across restart');
        const card = findCard(queued.action.requestId, queued.action.epoch);
        if (card) {
          const nextSeq = Math.max(card.sequence + 1, 2);
          const updated = this.store.outbox.updateInterruptCard(card.id, {
            status: 'uncertain',
            sequence: nextSeq,
            uuid: `${card.uuid ?? card.id}:uncertain:${nextSeq}`,
          });
          await this.syncRemoteCard(updated, '工具审批结果不确定，未自动再次批准，卡片已关闭', true);
        }
        this.outbox.notify(task, '工具审批结果不确定，已保留操作记录，未自动再次批准。', queued.id);
        continue;
      }
      if (queued.status !== 'pending') continue;
      const action = queued.action;
      const card = findCard(action.requestId, action.epoch);
      const cardExpired = card !== null && Date.now() > card.expiresAt;
      const request = snapshot.requests.find(item =>
        item.id === action.requestId && item.threadId === action.threadId && item.turnId === action.turnId
        && item.connectionEpoch === action.epoch && ['approval', 'permissions'].includes(item.kind));
      if (!request || task.status === 'paused' || task.status === 'failed' || cardExpired) {
        this.store.outbox.markApproval(queued.id, 'rejected', cardExpired ? 'Approval card expired' : 'Native approval request expired');
        if (cardExpired && request) {
          await this.rejectExpiredNativeRequest(task.id, request);
        }
        if (card && (card.status === 'queued' || card.status === 'pending')) {
          await this.expireCard(
            card,
            cardExpired ? '审批卡片已过期' : '原生审批请求已失效',
            cardExpired ? '审批请求已过期，卡片已关闭' : '原生审批请求已失效，卡片已关闭',
          );
        }
        continue;
      }
      this.store.outbox.markApproval(queued.id, 'processing');
      if (card) {
        const nextSeq = Math.max(card.sequence + 1, 2);
        const baseUuid = card.uuid ?? card.id;
        this.store.outbox.updateInterruptCard(card.id, { status: 'processing', sequence: nextSeq, uuid: `${baseUuid}:processing` });
      }
      try {
        const result = await this.executionRouter.respondApproval({ request, decision: action.decision });
        resolvedAny = true;
        this.store.outbox.markApproval(queued.id, result, result === 'uncertain' ? 'Native approval resolution is unconfirmed' : null);
        if (card) {
          const current = this.store.outbox.interruptCard(card.id);
          const baseUuid = current?.uuid ?? card.uuid ?? card.id;
          const nextSeq = (current?.sequence ?? card.sequence) + 1;
          const updated = this.store.outbox.updateInterruptCard(card.id, {
            status: result === 'uncertain' ? 'uncertain' : action.decision === 'approve' ? 'confirmed' : 'rejected',
            receipt: queued.id,
            sequence: nextSeq,
            uuid: `${baseUuid}:final`,
          });
          const remoteText = result === 'uncertain'
            ? '工具审批结果不确定，未自动再次批准，卡片已关闭'
            : action.decision === 'approve'
              ? '已批准，执行器已确认，卡片已关闭'
              : '已拒绝，执行器已确认，卡片已关闭';
          await this.syncRemoteCard(updated, remoteText, true);
        }
        if (result === 'uncertain') this.outbox.notify(task, '工具审批结果不确定，已保留操作记录，未自动再次批准。', queued.id);
      } catch (error) {
        this.store.outbox.markApproval(queued.id, 'uncertain', errorMessage(error));
        this.reportProblem(task.id, error);
        if (card) {
          const current = this.store.outbox.interruptCard(card.id);
          const baseUuid = current?.uuid ?? card.uuid ?? card.id;
          const nextSeq = (current?.sequence ?? card.sequence) + 1;
          const updated = this.store.outbox.updateInterruptCard(card.id, {
            status: 'uncertain',
            sequence: nextSeq,
            uuid: `${baseUuid}:uncertain`,
          });
          await this.syncRemoteCard(updated, '工具审批结果不确定，未自动再次批准，卡片已关闭', true);
        }
        this.outbox.notify(task, '工具审批结果不确定，已保留操作记录，未自动再次批准。', queued.id);
      }
    }
    return resolvedAny;
  }
}
