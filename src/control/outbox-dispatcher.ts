import { z } from 'zod';
import type { Config } from '../config.js';
import { errorMessage, requestSchema, type AgentOutput, type ExecutionSnapshot, type Task } from '../domain.js';
import type { ExecutionEvent } from '../execution-events.js';
import { FeishuApiError, type FeishuPort, type RunningActivity } from '../ports.js';
import type { ProjectLedger } from '../project.js';
import type { Store } from '../store.js';
import { GroupManager, groupGeneration } from './group-manager.js';
import type { KeyedLaneQueue, RuntimeLifecycle } from './lanes.js';
import { sha256Hex, type PromptAssembler } from './prompt-assembler.js';

export const approvalOutputSchema = z.object({
  taskId: z.string(),
  request: requestSchema,
  chatId: z.string().optional(),
  lastAttemptAt: z.number().optional(),
});

export class WorkerChatTurn {
  private readonly turnKey: string;
  private readonly statusKey: string;

  constructor(private readonly store: Store, private readonly task: Task, threadId: string, readonly turnId: string) {
    this.turnKey = JSON.stringify([task.id, threadId, turnId]);
    this.statusKey = JSON.stringify(['worker-chat', threadId, turnId, task.chatId]);
  }

  private status(kind: 'working' | 'ended', after?: string): void {
    if (!this.task.chatId) return;
    const key = `${this.statusKey}:${kind}:${after ?? ''}`;
    if (this.store.hasOutput(this.task.id, key)) return;
    this.store.enqueueWorkerOutput(
      this.task.id,
      kind === 'working' ? '处理中' : '本轮已结束',
      key,
      { turn_key: this.turnKey, chat_id: this.task.chatId, kind },
    );
  }

  get ended(): boolean {
    return this.store.meta(`worker-chat-ended:${this.turnKey}`) !== null;
  }

  start(): void {
    this.status('working');
  }

  message(output: Pick<AgentOutput, 'id' | 'text' | 'phase'>, running: boolean): void {
    const key = `agent-output:${output.id}`;
    if (!output.text.trim() || this.store.hasOutput(this.task.id, key)) return;
    this.store.enqueueWorkerOutput(
      this.task.id,
      this.task.chatId || output.phase === 'final' ? output.text : '',
      key,
      { turn_key: this.turnKey, chat_id: this.task.chatId, kind: 'body' },
    );
    if (running) this.status('working', output.id);
  }

  end(): void {
    this.status('ended');
    this.store.setMeta(`worker-chat-ended:${this.turnKey}`, 'ended');
  }
}

export class OutboxDispatcher {
  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly feishu: FeishuPort,
    private readonly ledger: ProjectLedger,
    private readonly groups: GroupManager,
    private readonly prompts: PromptAssembler,
    private readonly lanes: KeyedLaneQueue,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  workerChatTurn(task: Task, threadId: string, turnId: string | null): WorkerChatTurn | null {
    if (!turnId || task.threadId !== threadId || this.ledger.membership(task.id)?.role !== 'worker') return null;
    return new WorkerChatTurn(this.store, task, threadId, turnId);
  }

  notify(task: Task, text: string, key: string): void {
    const id = this.store.enqueue(task.id, text, key);
    if (!task.chatId && this.store.outputs(task.id).find(output => output.id === id)?.status === 'pending') {
      this.store.markOutput(id, 'dropped', '任务当前无群，不补发历史');
    }
  }

  publishWorkerSnapshot(task: Task, snapshot: ExecutionSnapshot | RunningActivity): void {
    if (snapshot.turnId === task.lastHandledTurnId) return;
    const turn = this.workerChatTurn(task, snapshot.threadId, snapshot.turnId);
    if (!turn || turn.ended) return;
    const running = ('kind' in snapshot ? snapshot.kind : snapshot.status) === 'running';
    this.store.transaction(() => {
      turn.start();
      for (const output of snapshot.outputs) {
        if (output.threadId !== snapshot.threadId) throw new Error('Agent output thread identity changed');
        if (output.turnId === turn.turnId) turn.message(output, running);
      }
      if (!running) turn.end();
    });
  }

  onWorkerEvent(taskId: string, event: ExecutionEvent, inspect: (threadId: string) => Promise<ExecutionSnapshot>): void {
    if (this.lifecycle.isStopping() || !event.turnId || !['turn_start', 'agent_message', 'turn_end'].includes(event.kind)) return;
    const task = this.store.task(taskId);
    if (this.ledger.membership(taskId)?.role !== 'worker') return;
    if (event.kind === 'turn_end') {
      void this.lanes.run(taskId, async () => {
        const latest = this.store.task(taskId);
        if (this.lifecycle.isStopping() || latest.threadId !== event.threadId || latest.turnId !== event.turnId) return;
        this.publishWorkerSnapshot(latest, await inspect(event.threadId));
        await this.flush(this.store.task(taskId));
      }).catch(error => this.reportProblem(taskId, error));
      return;
    }
    if (task.lastHandledTurnId === event.turnId) return;
    const turn = this.workerChatTurn(task, event.threadId, event.turnId);
    if (!turn || turn.ended) return;
    this.store.transaction(() => {
      turn.start();
      if (event.kind === 'agent_message' && event.itemId) {
        turn.message({
          id: `${event.threadId}:${event.turnId}:${event.itemId}`,
          text: event.text,
          phase: event.isFinalAnswer ? 'final' : 'progress',
        }, true);
      }
    });
    if (task.chatId && (event.kind === 'agent_message' || !this.lanes.has(taskId))) {
      void this.lanes.run(taskId, () => this.flush(this.store.task(taskId))).catch(error => this.reportProblem(taskId, error));
    }
  }

  async flush(task: Task): Promise<void> {
    for (const output of this.store.outputs(task.id, ['pending', 'sending', 'uncertain'])) {
      const approval = this.store.meta(`approval-output:${output.id}`);
      const native = approval ? approvalOutputSchema.parse(JSON.parse(approval)) : null;
      if (output.status === 'uncertain' || output.status === 'sending') {
        if (!native?.chatId) {
          if (output.status === 'sending') this.store.markOutput(output.id, 'uncertain', '重启前发送结果未知');
          continue;
        }
        if (Date.now() - (native.lastAttemptAt ?? 0) < 30_000) continue;
      }
      task.chatId = this.store.task(task.id).chatId;
      const chatId = task.chatId;
      if (!chatId) {
        if (!approval) this.store.markOutput(output.id, 'dropped', '任务当前无群，不补发历史');
        continue;
      }
      const explicit = this.store.groupMessage(output.id);
      if (explicit && (explicit.chat_id !== chatId || explicit.generation !== groupGeneration(this.store, task.id))) {
        this.store.markOutput(output.id, 'dropped', 'Explicit group destination binding changed');
        continue;
      }
      const worker = this.store.workerOutput(output.id);
      if (worker && worker.chat_id !== chatId) {
        this.store.markOutput(output.id, 'dropped', '任务群绑定已改变');
        continue;
      }
      if (worker?.kind === 'ended' && this.store.hasUndeliveredWorkerBody(worker.turn_key, chatId)) continue;
      this.store.markOutput(output.id, 'sending');
      try {
        if (native) {
          this.prompts.requireMember(task);
          const data = native;
          if (data.chatId && data.chatId !== task.chatId) {
            this.store.markOutput(output.id, 'dropped', '审批群绑定已改变');
            continue;
          }
          if (!task.requests.some(request => request.id === data.request.id && request.connectionEpoch === data.request.connectionEpoch
            && request.threadId === data.request.threadId && request.turnId === data.request.turnId)) {
            this.store.markOutput(output.id, 'dropped', '原生请求已结束');
            continue;
          }
          const generation = groupGeneration(this.store, task.id);
          this.store.setMeta(`approval-output:${output.id}`, JSON.stringify({ ...data, chatId, lastAttemptAt: Date.now() }));
          const delivery = await this.feishu.sendApproval({ chatId, id: output.id, taskId: task.id, request: data.request });
          if (delivery) {
            this.store.saveFeishuCard({
              id: `native:${task.id}:${data.request.connectionEpoch}:${data.request.id}:group:${generation}`,
              kind: 'native_approval',
              requestId: data.request.id,
              taskId: task.id,
              chatId,
              ownerId: this.config.feishu.userOpenId,
              cardId: delivery.cardId,
              messageId: delivery.messageId,
              sequence: delivery.sequence,
              uuid: delivery.uuid,
              status: 'pending',
              expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
              fingerprint: sha256Hex(JSON.stringify({ taskId: task.id, requestId: data.request.id, epoch: data.request.connectionEpoch, generation })),
              receipt: null,
              updatedAt: Date.now(),
            });
          }
        } else {
          const delivery = await this.feishu.send({ chatId, text: output.text, id: output.id });
          if (delivery && explicit) {
            this.store.transaction(() => {
              this.store.confirmGroupMessage(output.id, delivery.messageId);
              this.store.markOutput(output.id, 'sent');
            });
          }
        }
        this.store.markOutput(output.id, 'sent');
      } catch (error) {
        this.store.markOutput(output.id, approval && error instanceof FeishuApiError ? 'pending' : 'uncertain', errorMessage(error));
        this.reportProblem(task.id, error);
        if (await this.groups.isUnavailable(task, error)) {
          this.groups.retire(task);
          break;
        }
      }
    }
  }
}
