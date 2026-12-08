import type { Config } from '../config.js';
import { errorMessage, type ApprovalAction, type ExecutionSnapshot, type Task } from '../domain.js';
import type { RunningActivity } from '../ports.js';
import type { ExecutionRouter } from '../adapters/execution-router.js';
import type { ControlPlaneStore } from '../storage/index.js';
import { assertGroupBinding, GroupManager, groupGeneration } from './group-manager.js';
import type { ActorWakeup, RuntimeLifecycle } from './lanes.js';
import type { OutboxDispatcher } from './outbox-dispatcher.js';
import type { ProjectCommandService } from './project-commands.js';
import type { PromptAssembler } from './prompt-assembler.js';

export class InterruptManager {
  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly executionRouter: ExecutionRouter,
    private readonly projects: ProjectCommandService,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly outbox: OutboxDispatcher,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly wakeup: ActorWakeup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  async syncRequests(
    task: Task,
    snapshot: ExecutionSnapshot | RunningActivity,
    oldRequests: Set<string>,
    status: string,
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
    if (approvals.length && task.status !== 'paused') {
      try {
        task.chatId = await this.groups.open(task.id);
        if (status === 'running') {
          const turn = this.outbox.workerChatTurn(task, snapshot.threadId, snapshot.turnId);
          if (turn) this.store.transaction(() => turn.start());
        }
        assertGroupBinding(this.store, task.id, task.chatId);
        const generation = groupGeneration(this.store, task.id);
        for (const request of approvals) {
          this.store.outbox.enqueueApprovalCard({
            actorId: task.id,
            request,
            chatId: task.chatId,
            groupGeneration: generation,
            ownerId: this.config.feishu.userOpenId,
          });
          const identity = `${request.connectionEpoch}:${request.id}:group:${generation}`;
          const membership = this.store.actors.membership(task.id);
          const coordinator = membership && membership.role !== 'coordinator'
            ? this.store.projects.routing(membership.projectId)?.coordinatorTaskId
            : null;
          if (coordinator) {
            this.store.outbox.enqueue(
              coordinator,
              `任务 ${task.id} 需要点击审批，请打开任务群。\nhttps://applink.feishu.cn/client/chat/open?chatId=${encodeURIComponent(task.chatId)}`,
              `approval-group:${task.id}:${identity}`,
            );
          }
        }
      } catch (error) {
        task.chatId = this.store.actors.task(task.id).chatId;
        this.reportProblem(`approval-group:${task.id}`, error);
      }
    }
  }

  async approve(action: ApprovalAction): Promise<void> {
    if (this.lifecycle.isStopping()) throw new Error('Agent Loop is closing');
    if (action.senderId !== this.config.feishu.userOpenId) throw new Error('Approval actor is not authorized');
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
    if (card?.kind === 'native_approval' && card.messageId && action.messageId && card.messageId !== action.messageId) {
      throw new Error('Approval card identity expired');
    }
    const request = task.requests.find(item => item.id === action.requestId && item.connectionEpoch === action.epoch);
    if (task.status === 'paused' || task.status === 'failed' || task.chatId !== action.chatId || task.threadId !== action.threadId
      || task.turnId !== action.turnId || !request || !['approval', 'permissions'].includes(request.kind)) {
      throw new Error('Approval task association expired');
    }
    if (!this.store.outbox.queueApproval(action)) throw new Error('Approval action was already received');
    if (this.lifecycle.isRunning() || !this.lifecycle.isStarted()) {
      void this.wakeup.advance(task.id).catch(error => this.reportProblem(task.id, error));
    }
  }

  async processApprovals(task: Task, snapshot: Pick<ExecutionSnapshot, 'requests'>): Promise<void> {
    const generation = groupGeneration(this.store, task.id);
    const findCard = (requestId: string, epoch: string) =>
      this.store.outbox.interruptCardForRequest(requestId, { actorId: task.id, connectionEpoch: epoch, groupGeneration: generation })
      ?? this.store.outbox.interruptCardForRequest(requestId, { actorId: task.id, connectionEpoch: epoch })
      ?? this.store.outbox.interruptCardForRequest(requestId, { actorId: task.id });

    for (const queued of this.store.outbox.approvals(task.id)) {
      if (queued.status === 'processing') {
        this.store.outbox.markApproval(queued.id, 'uncertain', 'Approval acknowledgement was lost across restart');
        const card = findCard(queued.action.requestId, queued.action.epoch);
        if (card) this.store.outbox.updateInterruptCard(card.id, { status: 'uncertain' });
        this.outbox.notify(task, '工具审批结果不确定，已保留操作记录，未自动再次批准。', queued.id);
        continue;
      }
      if (queued.status !== 'pending') continue;
      const action = queued.action;
      const request = snapshot.requests.find(item =>
        item.id === action.requestId && item.threadId === action.threadId && item.turnId === action.turnId
        && item.connectionEpoch === action.epoch && ['approval', 'permissions'].includes(item.kind));
      if (!request || task.status === 'paused' || task.status === 'failed') {
        this.store.outbox.markApproval(queued.id, 'rejected', 'Native approval request expired');
        const expiredCard = findCard(action.requestId, action.epoch);
        if (expiredCard) this.store.outbox.updateInterruptCard(expiredCard.id, { status: 'expired' });
        continue;
      }
      this.store.outbox.markApproval(queued.id, 'processing');
      const card = findCard(action.requestId, action.epoch);
      if (card) {
        const baseUuid = card.uuid ?? card.id;
        this.store.outbox.updateInterruptCard(card.id, { status: 'processing', sequence: card.sequence + 1, uuid: `${baseUuid}:processing` });
      }
      try {
        const result = await this.executionRouter.respondApproval({ request, decision: action.decision });
        this.store.outbox.markApproval(queued.id, result, result === 'uncertain' ? 'Native approval resolution is unconfirmed' : null);
        if (card) {
          const current = this.store.outbox.interruptCard(card.id);
          const baseUuid = current?.uuid ?? card.uuid ?? card.id;
          this.store.outbox.updateInterruptCard(card.id, {
            status: result === 'uncertain' ? 'uncertain' : action.decision === 'approve' ? 'confirmed' : 'rejected',
            receipt: queued.id,
            sequence: (current?.sequence ?? card.sequence) + 1,
            uuid: `${baseUuid}:final`,
          });
        }
        if (result === 'uncertain') this.outbox.notify(task, '工具审批结果不确定，已保留操作记录，未自动再次批准。', queued.id);
      } catch (error) {
        this.store.outbox.markApproval(queued.id, 'uncertain', errorMessage(error));
        this.reportProblem(task.id, error);
        if (card) {
          const current = this.store.outbox.interruptCard(card.id);
          const baseUuid = current?.uuid ?? card.uuid ?? card.id;
          this.store.outbox.updateInterruptCard(card.id, {
            status: 'uncertain',
            sequence: (current?.sequence ?? card.sequence) + 1,
            uuid: `${baseUuid}:uncertain`,
          });
        }
        this.outbox.notify(task, '工具审批结果不确定，已保留操作记录，未自动再次批准。', queued.id);
      }
    }
  }
}
