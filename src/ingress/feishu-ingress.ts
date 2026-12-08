import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { IncomingMessage, Task } from '../domain.js';
import type { FeishuPort, FeishuReconnectEvent } from '../ports.js';
import type { Store } from '../store.js';
import type { GroupManager } from '../control/group-manager.js';
import type { InterruptManager } from '../control/interrupt-manager.js';
import type { ActorWakeup, RuntimeLifecycle } from '../control/lanes.js';
import type { OutboxDispatcher } from '../control/outbox-dispatcher.js';

const historyFailureSchema = z.object({
  episodeId: z.string().min(1),
  startedAt: z.number(),
  failures: z.number().int().positive(),
  recoveredCount: z.number().int().nonnegative(),
});

const historyNoticeAfterFailures = 2;
const historyDelayedNotice = [
  '飞书历史消息暂时拉取失败，正在自动重试。',
  '这一步只用于补收可能漏掉的群消息，与代码提交、push 等操作无关，不影响已回复的结果。',
  '目前没有确认丢失消息。如果你最近发的消息没有回应，可能是还没收到，恢复后会自动补上处理，不用重发。恢复后会在本群告知。',
].join('\n');

const historyRecoveredNotice = (recovered: number) => recovered
  ? `飞书历史消息已恢复拉取，补收到 ${recovered} 条之前没收到的消息，会按顺序处理。`
  : '飞书历史消息已恢复拉取，核对后没有漏收的消息。';

export class FeishuIngress {
  private backfilling: Promise<void> | null = null;
  private backfillRequested = false;

  constructor(
    private readonly config: Config,
    private readonly store: Store,
    private readonly feishu: FeishuPort,
    private readonly groups: GroupManager,
    private readonly outbox: OutboxDispatcher,
    private readonly interrupts: InterruptManager,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly wakeup: ActorWakeup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
  ) {}

  async start(): Promise<void> {
    await this.feishu.start(
      message => this.receive(message),
      error => this.reportProblem('feishu', error),
      action => this.interrupts.approve(action),
      event => this.requestBackfill(event),
    );
  }

  async receive(message: IncomingMessage): Promise<void> {
    if (this.lifecycle.isStopping()) throw new Error('Agent Loop is closing');
    if (message.senderId !== this.config.feishu.userOpenId) return;
    if (message.chatType === 'p2p') return;
    const task = this.store.taskForChat(message.chatId);
    if (!task || !this.receiveOwner(task, message)) return;
    if (this.lifecycle.isRunning() || !this.lifecycle.isStarted()) {
      await this.wakeup.advance(task.id);
    }
  }

  private receiveOwner(task: Task, message: IncomingMessage): boolean {
    return this.store.receive(task.id, message, 'user');
  }

  async backfill(): Promise<void> {
    if (this.backfilling) return this.backfilling;
    const work = Promise.all(
      this.store.tasks().filter(task => task.chatId).map(task => this.backfillTask(task)),
    ).then(() => undefined);
    this.backfilling = work;
    try { await work; } finally { if (this.backfilling === work) this.backfilling = null; }
  }

  private async backfillTask(task: Task): Promise<void> {
    if (!task.chatId) return;
    const previous = Number(this.store.meta(`history:${task.id}`) ?? task.createdAt);
    const failureKey = `history-failure:${task.id}`;
    const rawFailure = this.store.meta(failureKey);
    const failure = rawFailure ? historyFailureSchema.parse(JSON.parse(rawFailure)) : null;
    let recovered = 0;
    try {
      const cursor = Date.now();
      const since = Math.max(task.createdAt, previous - this.config.pollIntervalMs * 2);
      for (const message of await this.feishu.history({ chatId: task.chatId, since })) {
        if (message.senderId === this.config.feishu.userOpenId && this.receiveOwner(task, message)) recovered++;
      }
      this.store.transaction(() => {
        this.store.setMeta(`history:${task.id}`, String(cursor));
        if (!failure) return;
        this.store.deleteMeta(failureKey);
        if (failure.failures >= historyNoticeAfterFailures) {
          this.outbox.notify(
            this.store.task(task.id),
            historyRecoveredNotice(failure.recoveredCount + recovered),
            `history-recovered:${task.id}:${failure.episodeId}`,
          );
        }
      });
    } catch (error) {
      if (await this.groups.isUnavailable(task, error)) {
        this.groups.retire(task);
        return;
      }
      this.reportProblem(`history:${task.id}`, error);
      const next = {
        episodeId: failure?.episodeId ?? randomUUID(),
        startedAt: failure?.startedAt ?? Date.now(),
        failures: (failure?.failures ?? 0) + 1,
        recoveredCount: (failure?.recoveredCount ?? 0) + recovered,
      };
      this.store.transaction(() => {
        this.store.setMeta(failureKey, JSON.stringify(next));
        if (next.failures === historyNoticeAfterFailures) {
          this.outbox.notify(this.store.task(task.id), historyDelayedNotice, `history-delayed:${task.id}:${next.episodeId}`);
        }
      });
    }
    if (recovered > 0) {
      await this.wakeup.advance(task.id);
    } else if (this.store.hasOutputs(task.id, ['pending', 'sending', 'uncertain'])) {
      await this.wakeup.flush(task.id);
    }
  }

  private requestBackfill(event: FeishuReconnectEvent): void {
    this.reportProblem(
      'feishu-reconnect',
      new Error(`Feishu reconnect ${event.state}: attempt=${event.attempt}${event.durationMs === undefined ? '' : ` durationMs=${event.durationMs}`}`),
    );
    if (event.state !== 'reconnected' || !this.lifecycle.isRunning() || this.lifecycle.isStopping() || this.backfillRequested) return;
    this.backfillRequested = true;
    queueMicrotask(() => {
      this.backfillRequested = false;
      void this.backfill().catch(error => this.reportProblem('backfill', error));
    });
  }
}
