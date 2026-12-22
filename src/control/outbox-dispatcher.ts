import { errorMessage, type AgentOutput, type ExecutionSnapshot, type Task } from '../domain.js';
import type { ExecutionEvent } from '../execution-events.js';
import { FeishuApiError, type FeishuPort, type RunningActivity } from '../ports.js';
import { isUserMirrorOutboxId, isWorkerFinalOutboxId, type ControlPlaneStore } from '../storage/index.js';
import { GroupManager, groupGeneration } from './group-manager.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import type { PromptAssembler } from './prompt-assembler.js';

export const WORKER_TURN_ENDED_TEXT = '本轮已结束';
export const WORKER_TURN_ENDED_SUFFIX = `\n\n---\n${WORKER_TURN_ENDED_TEXT}`;

export function appendWorkerTurnEndedNotice(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed) return text;
  if (trimmed.endsWith(WORKER_TURN_ENDED_SUFFIX)) return trimmed;
  return `${trimmed}${WORKER_TURN_ENDED_SUFFIX}`;
}

export class WorkerChatTurn {
  private readonly turnKey: string;
  private readonly statusKey: string;
  private readonly generation: number;

  constructor(private readonly store: ControlPlaneStore, private readonly task: Task, threadId: string, readonly turnId: string) {
    this.generation = groupGeneration(store, task.id);
    this.turnKey = JSON.stringify([task.id, threadId, turnId]);
    this.statusKey = JSON.stringify(['worker-chat', threadId, turnId, task.chatId, this.generation]);
  }

  private status(kind: 'working' | 'ended', after?: string): void {
    if (kind === 'working' && !this.task.chatId) return;
    const key = `${this.statusKey}:${kind}:${after ?? ''}`;
    if (this.store.outbox.hasOutput(this.task.id, key)) return;
    this.store.outbox.enqueueWorkerOutput(
      this.task.id,
      kind === 'working' ? '处理中' : WORKER_TURN_ENDED_TEXT,
      key,
      { turn_key: this.turnKey, chat_id: this.task.chatId, generation: this.task.chatId ? this.generation : null, kind },
    );
  }

  get ended(): boolean {
    return this.store.outbox.isWorkerTurnEnded(this.task.id, this.turnKey);
  }

  start(): void {
    this.status('working');
  }

  message(output: Pick<AgentOutput, 'id' | 'text' | 'phase'>): void {
    const key = `agent-output:${output.id}`;
    if (!output.text.trim() || this.store.outbox.hasWorkerOutput(this.task.id, key)) return;
    this.store.outbox.enqueueWorkerOutput(
      this.task.id,
      this.task.chatId || output.phase === 'final' ? output.text : '',
      key,
      {
        turn_key: this.turnKey,
        chat_id: this.task.chatId,
        generation: this.task.chatId ? this.generation : null,
        kind: 'body',
        is_final: output.phase === 'final',
      },
    );
  }

  end(): void {
    this.status('ended');
  }
}

export class OutboxDispatcher {
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly feishu: FeishuPort,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly isQuietStatusChat?: (chatId: string) => boolean,
  ) {}

  workerChatTurn(task: Task, threadId: string, turnId: string | null): WorkerChatTurn | null {
    if (!turnId || task.threadId !== threadId || this.store.actors.membership(task.id)?.role !== 'worker') return null;
    return new WorkerChatTurn(this.store, task, threadId, turnId);
  }

  notify(task: Task, text: string, key: string): void {
    const id = this.store.outbox.enqueue(task.id, text, key);
    if (!task.chatId && this.store.outbox.outputs(task.id).find(output => output.id === id)?.status === 'pending') {
      this.store.outbox.markOutput(id, 'dropped', '任务当前无群，不补发历史');
    }
  }

  publishWorkerSnapshot(task: Task, snapshot: ExecutionSnapshot | RunningActivity): void {
    if (snapshot.turnId === task.lastHandledTurnId) return;
    const turn = this.workerChatTurn(task, snapshot.threadId, snapshot.turnId);
    if (!turn || turn.ended) return;
    const running = ('kind' in snapshot ? snapshot.kind : snapshot.status) === 'running';
    let lastFinalOutputId: string | null = null;
    for (const output of snapshot.outputs) {
      if (output.threadId !== snapshot.threadId) throw new Error('Agent output thread identity changed');
      if (output.turnId === turn.turnId && output.phase === 'final' && output.text.trim()) {
        lastFinalOutputId = output.id;
      }
    }
    this.store.transaction(() => {
      turn.start();
      for (const output of snapshot.outputs) {
        if (output.turnId !== turn.turnId) continue;
        const phase = output.phase === 'final' && output.id === lastFinalOutputId ? 'final' : 'progress';
        turn.message({ id: output.id, text: output.text, phase });
      }
      if (!running) turn.end();
    });
  }

  onWorkerEvent(taskId: string, event: ExecutionEvent, inspect: (threadId: string) => Promise<ExecutionSnapshot>): void {
    if (this.lifecycle.isStopping() || !event.turnId || !['turn_start', 'agent_message', 'turn_end'].includes(event.kind)) return;
    if (this.store.actors.membership(taskId)?.role !== 'worker') return;
    const turnId = event.turnId;
    if (event.kind === 'turn_end') {
      void this.lanes.run(taskId, async () => {
        const latest = this.store.actors.task(taskId);
        if (this.lifecycle.isStopping() || latest.threadId !== event.threadId || latest.turnId !== turnId) return;
        this.publishWorkerSnapshot(latest, await inspect(event.threadId));
        await this.flush(this.store.actors.task(taskId));
      }).catch(error => this.reportProblem(taskId, error));
      return;
    }
    if (event.kind === 'turn_start' && (this.lanes.has(taskId) || !this.store.actors.task(taskId).chatId)) return;
    void this.lanes.run(taskId, async () => {
      if (this.lifecycle.isStopping()) return;
      const latest = this.store.actors.task(taskId);
      if (latest.lastHandledTurnId === turnId) return;
      const turn = this.workerChatTurn(latest, event.threadId, turnId);
      if (!turn || turn.ended) return;
      this.store.transaction(() => {
        turn.start();
        if (event.kind === 'agent_message' && event.itemId) {
          turn.message({
            id: `${event.threadId}:${turnId}:${event.itemId}`,
            text: event.text,
            phase: event.isFinalAnswer ? 'final' : 'progress',
          });
        }
      });
      if (latest.chatId) {
        await this.flush(this.store.actors.task(taskId));
      }
    }).catch(error => this.reportProblem(taskId, error));
  }

  async flush(task: Task): Promise<void> {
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
        if (output.kind !== 'approval_card') this.store.outbox.markOutput(output.id, 'dropped', '任务当前无群，不补发历史');
        continue;
      }
      const currentGeneration = groupGeneration(this.store, task.id);
      if (output.kind === 'explicit_group' && (output.target_chat_id !== chatId || output.target_group_generation !== currentGeneration)) {
        this.store.outbox.markOutput(output.id, 'dropped', 'Explicit group destination binding changed');
        continue;
      }
      if (output.kind === 'system_notice' && output.target_chat_id !== null
        && (output.target_chat_id !== chatId
          || (output.target_group_generation !== null && output.target_group_generation !== currentGeneration))) {
        this.store.outbox.markOutput(output.id, 'dropped', '任务群绑定已改变');
        continue;
      }
      const isWorkerOutput = output.kind === 'worker_body' || output.kind === 'worker_working' || output.kind === 'worker_ended';
      if (isWorkerOutput && (output.target_chat_id !== chatId
        || (output.target_group_generation !== null && output.target_group_generation !== currentGeneration))) {
        this.store.outbox.markOutput(output.id, 'dropped', '任务群绑定已改变');
        continue;
      }
      if (output.kind === 'worker_ended' && output.worker_turn_key && this.store.outbox.hasUndeliveredWorkerBody(output.worker_turn_key, chatId)) continue;
      const quietStatus = this.isQuietStatusChat?.(chatId) === true;
      if ((output.kind === 'worker_working' || output.kind === 'worker_ended') && quietStatus) {
        this.store.outbox.markOutput(output.id, 'dropped', '静默状态群不发送系统状态回执');
        continue;
      }
      if (
        output.kind === 'worker_ended'
        && output.worker_turn_key
        && this.store.outbox.hasDeliveredWorkerFinalBody(output.worker_turn_key, chatId, currentGeneration)
      ) {
        this.store.outbox.markOutput(output.id, 'dropped', '本轮已结束已随最终回复合并发送');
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
          const renderMode = output.kind === 'worker_working' || output.kind === 'worker_ended' || isUserMirrorOutboxId(output.id)
            ? 'plain'
            : 'auto';
          const text = output.kind === 'worker_body' && isWorkerFinalOutboxId(output.id) && !quietStatus
            ? appendWorkerTurnEndedNotice(output.text)
            : output.text;
          const delivery = await this.feishu.send({ chatId, text, id: output.id, renderMode });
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
