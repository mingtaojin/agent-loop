import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import type { DecisionDelivery, DecisionInterrupt } from '../domain.js';
import {
  TaskGroupBindingChanged,
  type DecisionChannelAdapter,
  type DecisionChannelDeliveryResult,
  type DecisionChannelTarget,
  type FeishuPort,
} from '../ports.js';
import { sanitizeSecretText } from '../security.js';
import type { ControlPlaneStore } from '../storage/index.js';

const TARGET_KEY_RE = /^chat:(.+):gen:(\d+)$/;

function stableUuid(seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20)}`;
}

function compactSingleLine(value: string): string {
  return sanitizeSecretText(value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim());
}

function channelDisplayName(channel: string | null): string {
  switch (channel) {
    case 'feishu_card':
      return '飞书手机端';
    case 'local_web':
      return '本机决策收件箱';
    case 'mobile_app':
      return '手机端';
    default:
      return channel ? compactSingleLine(channel) : '控制面';
  }
}

function resolutionActionLabel(action: DecisionInterrupt['resolutionAction']): string {
  switch (action) {
    case 'approve':
      return '批准';
    case 'approve_with_edits':
      return '带意见批准';
    case 'reject':
      return '打回';
    case 'answer':
      return '答复';
    default:
      return '处理';
  }
}

export function formatDecisionClosureSummary(decision: DecisionInterrupt): string {
  if (decision.status === 'superseded') {
    return '已被新版方案取代，本卡作废';
  }
  if (decision.status === 'cancelled') {
    const reason = decision.resolutionNote?.trim();
    return reason ? `待办已取消：${compactSingleLine(reason)}` : '待办已取消';
  }
  const channelLabel = channelDisplayName(decision.resolvedChannel);
  const actionLabel = resolutionActionLabel(decision.resolutionAction);
  const optionTitle = decision.resolutionOption
    ? decision.options.find(opt => opt.id === decision.resolutionOption)?.title ?? decision.resolutionOption
    : null;
  const note = decision.resolutionNote?.trim() ? compactSingleLine(decision.resolutionNote) : null;
  const parts = [`已由${channelLabel}${actionLabel}`];
  const cleanOption = optionTitle ? compactSingleLine(optionTitle) : '';
  if (cleanOption) parts.push(`（${cleanOption}）`);
  if (note) parts.push(`：${note}`);
  return parts.join('');
}

export class FeishuDecisionChannel implements DecisionChannelAdapter {
  readonly channel = 'feishu_card';

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly feishu: FeishuPort,
  ) {}

  private localUrlFor(decisionId: string): string {
    return `http://127.0.0.1:${this.config.dashboard.port}/#decision=${encodeURIComponent(decisionId)}`;
  }

  isEnabled(): boolean {
    return Boolean(this.config.feishu.decisionCards.enabled);
  }

  async resolveTarget(decision: DecisionInterrupt): Promise<DecisionChannelTarget | null> {
    const routing = this.store.projects.routing(decision.projectId);
    const coordinatorId = routing?.coordinatorTaskId;
    if (!coordinatorId) return null;
    const coordinator = this.store.actors.findTask(coordinatorId);
    if (!coordinator?.chatId) return null;
    const generation = this.store.actors.groupGeneration(coordinatorId);
    return { targetKey: `chat:${coordinator.chatId}:gen:${generation}` };
  }

  async deliver(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<DecisionChannelDeliveryResult> {
    const match = TARGET_KEY_RE.exec(delivery.targetKey);
    if (!match) {
      throw new Error(`Invalid Feishu decision targetKey: ${delivery.targetKey}`);
    }
    const chatId = match[1]!;
    const targetGeneration = Number(match[2]!);
    const routing = this.store.projects.routing(decision.projectId);
    const coordinatorId = routing?.coordinatorTaskId;
    if (!coordinatorId) {
      throw new Error(`Project ${decision.projectId} has no coordinator`);
    }
    const coordinator = this.store.actors.findTask(coordinatorId);
    const currentGeneration = this.store.actors.groupGeneration(coordinatorId);
    if (!coordinator || coordinator.chatId !== chatId || currentGeneration !== targetGeneration) {
      throw new TaskGroupBindingChanged('Coordinator group binding changed before decision delivery');
    }
    if (!this.feishu.sendDecisionCard) {
      throw new Error('Feishu adapter does not support sendDecisionCard');
    }
    const localUrl = this.localUrlFor(decision.id);
    const delivered = await this.feishu.sendDecisionCard({ chatId, decision, localUrl });
    return {
      externalCardId: delivered.cardId,
      externalMessageId: delivered.messageId,
      sequence: delivered.sequence,
    };
  }

  async closeDelivery(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<void> {
    if (!delivery.externalCardId || !this.feishu.closeDecisionCard) return;
    const sequence = Math.max(delivery.sequence + 1, 1);
    const uuid = stableUuid(
      `close-decision:${decision.id}:v${decision.version}:${delivery.channel}:${delivery.targetKey}:${sequence}`,
    );
    await this.feishu.closeDecisionCard({
      cardId: delivery.externalCardId,
      sequence,
      uuid,
      decision,
      summaryText: formatDecisionClosureSummary(decision),
      localUrl: this.localUrlFor(decision.id),
    });
  }
}
