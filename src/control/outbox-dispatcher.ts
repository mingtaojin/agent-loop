import { errorMessage, type Task } from '../domain.js';
import { FeishuApiError, type FeishuPort } from '../ports.js';
import { NO_GROUP_SUPPRESSION_ERROR, type ControlPlaneStore } from '../storage/index.js';
import { GroupManager, groupGeneration } from './group-manager.js';
import type { PromptAssembler } from './prompt-assembler.js';

export class OutboxDispatcher {
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly feishu: FeishuPort,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  notify(task: Task, text: string, key: string): void {
    const id = this.store.outbox.enqueue(task.id, text, key);
    const isCoordinator = this.store.actors.membership(task.id)?.role === 'coordinator';
    if ((!isCoordinator || !task.chatId) && this.store.outbox.outputs(task.id).find(output => output.id === id)?.status === 'pending') {
      this.store.outbox.markOutput(id, 'dropped', NO_GROUP_SUPPRESSION_ERROR);
    }
  }

  async flush(task: Task): Promise<void> {
    const isCoordinator = this.store.actors.membership(task.id)?.role === 'coordinator';
    if (!isCoordinator) {
      for (const output of this.store.outbox.outputs(task.id, ['pending', 'sending', 'uncertain'])) {
        if (output.kind === 'approval_card') {
          this.store.outbox.markOutput(output.id, 'dropped', '任务群已失效');
        } else if (output.status === 'pending') {
          this.store.outbox.markOutput(output.id, 'dropped', NO_GROUP_SUPPRESSION_ERROR);
        } else if (output.status === 'sending') {
          this.store.outbox.markOutput(output.id, 'uncertain', '重启前发送结果未知');
        }
      }
      return;
    }

    for (const output of this.store.outbox.outputs(task.id, ['pending', 'sending', 'uncertain'])) {
      const card = output.kind === 'approval_card' && output.interrupt_card_id
        ? this.store.outbox.interruptCard(output.interrupt_card_id)
        : null;
      if (output.status === 'uncertain' || output.status === 'sending') {
        if (!card?.chatId) {
          if (output.status === 'sending') this.store.outbox.markOutput(output.id, 'uncertain', '重启前发送结果未知');
          continue;
        }
        if (Date.now() - (card.lastAttemptAt ?? 0) < 30_000) continue;
      }
      task.chatId = this.store.actors.task(task.id).chatId;
      const chatId = task.chatId;
      if (!chatId) {
        if (output.kind !== 'approval_card') this.store.outbox.markOutput(output.id, 'dropped', NO_GROUP_SUPPRESSION_ERROR);
        continue;
      }
      const currentGeneration = groupGeneration(this.store, task.id);
      if (output.kind === 'explicit_group' && (output.target_chat_id !== chatId || output.target_group_generation !== currentGeneration)) {
        this.store.outbox.markOutput(output.id, 'dropped', 'Explicit group destination binding changed');
        continue;
      }
      this.store.outbox.markOutput(output.id, 'sending');
      try {
        if (output.kind === 'approval_card') {
          if (!card) {
            this.store.outbox.markOutput(output.id, 'dropped', '审批卡片记录缺失');
            continue;
          }
          this.prompts.requireMember(task);
          const generation = groupGeneration(this.store, task.id);
          if (card.chatId !== task.chatId || card.groupGeneration !== generation) {
            this.store.outbox.markOutput(output.id, 'dropped', '审批群绑定已改变');
            continue;
          }
          if (!task.requests.some(request => request.id === card.request.id && request.connectionEpoch === card.request.connectionEpoch
            && request.threadId === card.request.threadId && request.turnId === card.request.turnId)) {
            this.store.outbox.markOutput(output.id, 'dropped', '原生请求已结束');
            continue;
          }
          const now = Date.now();
          this.store.outbox.recordApprovalAttempt(card.id, now);
          const delivery = await this.feishu.sendApproval({ chatId, id: output.id, taskId: task.id, request: card.request });
          if (delivery) {
            this.store.outbox.updateInterruptCard(card.id, {
              chatId,
              cardId: delivery.cardId,
              messageId: delivery.messageId,
              sequence: delivery.sequence,
              uuid: delivery.uuid,
              status: 'pending',
              expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
              lastAttemptAt: now,
            });
          } else if (card.status === 'queued') {
            this.store.outbox.updateInterruptCard(card.id, { status: 'pending', lastAttemptAt: now });
          }
        } else {
          const delivery = await this.feishu.send({ chatId, text: output.text, id: output.id });
          if (delivery && output.kind === 'explicit_group') {
            this.store.transaction(() => {
              this.store.outbox.confirmGroupMessage(output.id, delivery.messageId);
              this.store.outbox.markOutput(output.id, 'sent');
            });
            continue;
          }
        }
        this.store.outbox.markOutput(output.id, 'sent');
      } catch (error) {
        this.store.outbox.markOutput(output.id, output.kind === 'approval_card' && error instanceof FeishuApiError ? 'pending' : 'uncertain', errorMessage(error));
        this.reportProblem(task.id, error);
        if (await this.groups.isUnavailable(task, error)) {
          this.groups.retire(task);
          break;
        }
      }
    }
  }
}
