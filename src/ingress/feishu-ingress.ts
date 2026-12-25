import { randomUUID } from 'node:crypto';
import type { Config } from '../config.js';
import type { IncomingMessage, Task, UserSenderRole } from '../domain.js';
import type {
  FeishuDecisionCallbackAction,
  FeishuDecisionCallbackResponse,
  FeishuPort,
  FeishuReconnectEvent,
} from '../ports.js';
import type { ControlPlaneStore } from '../storage/index.js';
import type { GroupManager } from '../control/group-manager.js';
import type { InterruptManager } from '../control/interrupt-manager.js';
import type { ActorWakeup, RuntimeLifecycle } from '../control/lanes.js';
import type { OutboxDispatcher } from '../control/outbox-dispatcher.js';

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
    private readonly store: ControlPlaneStore,
    private readonly feishu: FeishuPort,
    private readonly groups: GroupManager,
    private readonly outbox: OutboxDispatcher,
    private readonly interrupts: InterruptManager,
    private readonly lifecycle: RuntimeLifecycle,
    private readonly wakeup: ActorWakeup,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly onDecisionAction?: (action: FeishuDecisionCallbackAction) => Promise<FeishuDecisionCallbackResponse>,
  ) {}

  async start(): Promise<void> {
    await this.feishu.start(
      message => this.receive(message),
      error => this.reportProblem('feishu', error),
      action => this.interrupts.approve(action),
      event => this.requestBackfill(event),
      this.onDecisionAction,
    );
  }

  async receive(message: IncomingMessage): Promise<void> {
    if (this.lifecycle.isStopping()) throw new Error('Agent Loop is closing');
    if (message.chatType === 'p2p') return;
    const task = this.store.actors.taskForChat(message.chatId);
    if (!task || !this.receiveMessage(task, message)) return;
    if (this.lifecycle.isRunning() || !this.lifecycle.isStarted()) {
      await this.wakeup.advance(task.id);
    }
  }

  private resolveSenderRole(task: Task, message: IncomingMessage): UserSenderRole | null {
    if (message.senderId === this.config.feishu.userOpenId) {
      return 'owner';
    }
    if (message.chatType !== 'group' || task.chatId !== message.chatId) {
      return null;
    }
    if (!this.config.feishu.collaborativeChatIds.includes(message.chatId)) {
      return null;
    }
    if (this.store.actors.membership(task.id)?.role !== 'worker') {
      return null;
    }
    if (this.store.actors.isCompleted(task.id) || task.status === 'paused') {
      return null;
    }
    return 'collaborator';
  }

  private receiveMessage(task: Task, message: IncomingMessage): boolean {
    const current = this.store.actors.findTask(task.id);
    if (!current) return false;
    const senderRole = this.resolveSenderRole(current, message);
    if (!senderRole) return false;
    if (current.chatId !== null && message.chatId !== current.chatId) return false;
    const sanitizedMessage: IncomingMessage = senderRole === 'collaborator'
      ? { ...message, attachments: message.attachments.filter(attachment => attachment.kind === 'image') }
      : message;
    if (
      senderRole === 'collaborator'
      && sanitizedMessage.text.trim().length === 0
      && sanitizedMessage.attachments.length === 0
    ) {
      return false;
    }
    return this.store.mailbox.receive(current.id, sanitizedMessage, 'user', {
      kind: 'user',
      message: sanitizedMessage,
      ...(senderRole === 'collaborator' ? { senderRole } : {}),
    });
  }

  async backfill(): Promise<void> {
    if (this.backfilling) return this.backfilling;
    const work = Promise.all(
      this.store.actors.tasks()
        .filter(task => task.chatId && (!this.store.actors.isCompleted(task.id) || task.executionStatus === 'running'))
        .map(task => this.backfillTask(task)),
    ).then(() => undefined);
    this.backfilling = work;
    try { await work; } finally { if (this.backfilling === work) this.backfilling = null; }
  }

  private async backfillTask(task: Task): Promise<void> {
    if (!task.chatId) return;
    const state = this.store.actors.backfillState(task.id, task.createdAt);
    const failure = state.failure;
    let recovered = 0;
    try {
      const cursor = Date.now();
      const since = Math.max(task.createdAt, state.cursorMs - this.config.pollIntervalMs * 2);
      for (const message of await this.feishu.history({ chatId: task.chatId, since })) {
        if (this.receiveMessage(task, message)) recovered++;
      }
      this.store.transaction(() => {
        this.store.actors.recordBackfillSuccess(task.id, cursor);
        if (!failure) return;
        if (failure.failures >= historyNoticeAfterFailures) {
          this.outbox.notify(
            this.store.actors.task(task.id),
            historyRecoveredNotice(failure.recoveredCount + recovered),
            `history-recovered:${task.id}:${failure.episodeId}`,
          );
        }
      });
    } catch (error) {
      if (await this.groups.isUnavailable(task, error)) {
        await this.wakeup.retireGroup(task.id, task.chatId);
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
        this.store.actors.recordBackfillFailure(task.id, state.cursorMs, next);
        if (next.failures === historyNoticeAfterFailures) {
          this.outbox.notify(this.store.actors.task(task.id), historyDelayedNotice, `history-delayed:${task.id}:${next.episodeId}`);
        }
      });
    }
    if (recovered > 0) {
      await this.wakeup.advance(task.id);
    } else if (this.store.outbox.hasActionableOutputs(task.id)) {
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
