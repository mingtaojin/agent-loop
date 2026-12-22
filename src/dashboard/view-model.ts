import type { BusinessDeliveryState, BusinessTask, DecisionInterrupt, Task } from '../domain.js';
import { decisionStageLabel, projectDecisionHeadline } from '../decision-content.js';

export type OperationalStatus = 'attention' | 'failed' | 'running' | 'idle' | 'completed';
export type OperationalLane = 'urgent' | 'active' | 'idle' | 'archived';

export interface OperationalStatusMeta {
  readonly key: OperationalStatus;
  readonly rank: number;
  readonly label: string;
  readonly shortLabel: string;
  readonly lane: OperationalLane;
}

export const OPERATIONAL_STATUS_META: Readonly<Record<OperationalStatus, OperationalStatusMeta>> = {
  attention: { key: 'attention', rank: 5, label: '需人工介入', shortLabel: '人工介入', lane: 'urgent' },
  failed:    { key: 'failed',    rank: 4, label: '执行失败',   shortLabel: '执行失败', lane: 'urgent' },
  running:   { key: 'running',   rank: 3, label: '执行中',     shortLabel: '执行中',   lane: 'active' },
  idle:      { key: 'idle',      rank: 2, label: '空闲待命',   shortLabel: '空闲待命', lane: 'idle' },
  completed: { key: 'completed', rank: 1, label: '已交付/终止', shortLabel: '已归档',   lane: 'archived' },
};

export interface ActionDestination {
  kind: 'task-group' | 'project-group' | 'source-link' | 'local-inbox';
  label: string;
  target: string;
  chatId: string | null;
  url: string | null;
  cardId: string | null;
  expiresAt: number | null;
}

export interface ActionGuidance {
  kind: 'approval' | 'permissions' | 'question' | 'unsupported' | 'failed' | 'decision';
  headline: string;
  prompt: string;
  destinations: ActionDestination[];
}

export interface ActorOperationalView {
  status: OperationalStatus;
  subLabel: string;
  rank: number;
  guidance: ActionGuidance | null;
}

export interface BusinessRollupView {
  status: OperationalStatus;
  subLabel: string;
  rank: number;
  counts: Record<OperationalStatus, number>;
  note: string;
  actionGuidance?: ActionGuidance | null;
}

export interface InterruptCardSummary {
  id: string;
  requestId: string;
  chatId: string;
  cardId: string | null;
  status: string;
  expiresAt: number;
}

export interface NextReminderSummary {
  dueAt: number;
  text: string;
}

export interface ActorOperationalInput {
  role: 'coordinator' | 'worker' | null;
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  formalCompletion: 'open' | 'delivered' | 'terminated';
  reason: string | null;
  requests: readonly { kind: string; prompt: string }[];
  recovery: Pick<Task['recovery'], 'attempts' | 'lastError'>;
  chatId: string | null;
  coordinatorChatId?: string | null;
  sourceUrl?: string | null;
  interruptCards?: readonly InterruptCardSummary[];
  nextReminder?: NextReminderSummary | null;
}

const FEISHU_CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]+$/;
const HTTP_URL_PATTERN = /^https?:\/\//;

const REQUEST_KIND_TABLE: Readonly<Record<string, { kind: Exclude<ActionGuidance['kind'], 'failed'>; subLabel: string }>> = {
  approval: { kind: 'approval', subLabel: '等待审批' },
  permissions: { kind: 'permissions', subLabel: '权限确认' },
  question: { kind: 'question', subLabel: '等待回答' },
  unsupported: { kind: 'unsupported', subLabel: '待处理请求' },
};

function feishuAppLink(chatId: string): string | null {
  return FEISHU_CHAT_ID_PATTERN.test(chatId)
    ? `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(chatId)}`
    : null;
}

function formatClockHHmm(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function buildDestinations(input: ActorOperationalInput, preferInterruptCard: boolean): ActionDestination[] {
  const destinations: ActionDestination[] = [];
  const openCard = preferInterruptCard ? input.interruptCards?.[0] ?? null : null;

  if (openCard) {
    const cardRef = openCard.cardId ?? openCard.id;
    destinations.push({
      kind: 'task-group',
      label: '任务群 · 人工中断卡片',
      target: `${openCard.chatId} · 卡片 ${cardRef}`,
      chatId: openCard.chatId,
      url: feishuAppLink(openCard.chatId),
      cardId: cardRef,
      expiresAt: openCard.expiresAt,
    });
  } else if (input.chatId) {
    const isCoordinator = input.role === 'coordinator';
    destinations.push({
      kind: isCoordinator ? 'project-group' : 'task-group',
      label: isCoordinator ? '项目协调群' : '任务群',
      target: input.chatId,
      chatId: input.chatId,
      url: feishuAppLink(input.chatId),
      cardId: null,
      expiresAt: null,
    });
  } else if (input.role !== 'coordinator' && input.coordinatorChatId) {
    destinations.push({
      kind: 'project-group',
      label: '项目协调群',
      target: input.coordinatorChatId,
      chatId: input.coordinatorChatId,
      url: feishuAppLink(input.coordinatorChatId),
      cardId: null,
      expiresAt: null,
    });
  }

  if (input.sourceUrl && HTTP_URL_PATTERN.test(input.sourceUrl)) {
    destinations.push({
      kind: 'source-link',
      label: '原始外部来源',
      target: input.sourceUrl,
      chatId: null,
      url: input.sourceUrl,
      cardId: null,
      expiresAt: null,
    });
  }

  return destinations;
}

export function deriveActorOperational(input: ActorOperationalInput): ActorOperationalView {
  const firstRequest = input.requests[0];
  if (firstRequest) {
    const meta = REQUEST_KIND_TABLE[firstRequest.kind] ?? REQUEST_KIND_TABLE.unsupported!;
    return {
      status: 'attention',
      subLabel: meta.subLabel,
      rank: OPERATIONAL_STATUS_META.attention.rank,
      guidance: {
        kind: meta.kind,
        headline: `需人工介入 · ${meta.subLabel}`,
        prompt: firstRequest.prompt,
        destinations: buildDestinations(input, true),
      },
    };
  }

  const trimmedReason = input.reason?.trim() ?? '';
  if (input.status === 'paused' && trimmedReason.length > 0) {
    return {
      status: 'attention',
      subLabel: '等待人工处理',
      rank: OPERATIONAL_STATUS_META.attention.rank,
      guidance: {
        kind: 'unsupported',
        headline: '需人工介入 · 等待人工处理',
        prompt: trimmedReason,
        destinations: buildDestinations(input, true),
      },
    };
  }

  if (input.status === 'failed' || input.executionStatus === 'failed') {
    const subLabel = input.recovery.attempts > 0 ? `已重试 ${input.recovery.attempts} 次` : '执行异常';
    const prompt = input.recovery.lastError?.trim() || trimmedReason || '执行异常，已停止自动恢复';
    return {
      status: 'failed',
      subLabel,
      rank: OPERATIONAL_STATUS_META.failed.rank,
      guidance: {
        kind: 'failed',
        headline: `执行失败 · ${subLabel}`,
        prompt,
        destinations: buildDestinations(input, false),
      },
    };
  }

  if (input.status === 'running' || input.executionStatus === 'running') {
    return {
      status: 'running',
      subLabel: '推进中',
      rank: OPERATIONAL_STATUS_META.running.rank,
      guidance: null,
    };
  }

  if (input.formalCompletion === 'delivered' || input.formalCompletion === 'terminated') {
    return {
      status: 'completed',
      subLabel: input.formalCompletion === 'delivered' ? '已交付' : '已终止',
      rank: OPERATIONAL_STATUS_META.completed.rank,
      guidance: null,
    };
  }

  const idleSubLabel = input.nextReminder
    ? `定时唤醒 ${formatClockHHmm(input.nextReminder.dueAt)}`
    : input.status === 'pending'
      ? '待启动'
      : '运行等待';

  return {
    status: 'idle',
    subLabel: idleSubLabel,
    rank: OPERATIONAL_STATUS_META.idle.rank,
    guidance: null,
  };
}

export interface BusinessRollupContext {
  deliveryState?: BusinessDeliveryState;
  hasCurrentCycleWorkers?: boolean;
  latestCurrentCycleCompletion?: {
    outcome: 'open' | 'delivered' | 'terminated';
    deliveryReady: boolean;
  } | null;
}

export function deriveBusinessRollup(
  lifecycle: BusinessTask['lifecycle'],
  workerOperationalViews: readonly ActorOperationalView[],
  openDecision: DecisionInterrupt | null = null,
  context?: BusinessRollupContext,
): BusinessRollupView {
  const counts: Record<OperationalStatus, number> = {
    attention: 0,
    failed: 0,
    running: 0,
    idle: 0,
    completed: 0,
  };
  let top: ActorOperationalView | null = null;

  for (const view of workerOperationalViews) {
    counts[view.status]++;
    if (!top || view.rank > top.rank) {
      top = view;
    }
  }

  if (lifecycle.kind === 'historical') {
    return {
      status: 'completed',
      subLabel: lifecycle.outcome === 'delivered' ? '已交付' : '已终止',
      rank: OPERATIONAL_STATUS_META.completed.rank,
      counts,
      note: lifecycle.summary,
      actionGuidance: null,
    };
  }

  if (openDecision) {
    const subLabel = decisionStageLabel(openDecision);
    const headline = projectDecisionHeadline(openDecision);
    return {
      status: 'attention',
      subLabel,
      rank: OPERATIONAL_STATUS_META.attention.rank,
      counts,
      note: headline,
      actionGuidance: {
        kind: 'decision',
        headline: `需人工决策 · ${subLabel}`,
        prompt: headline,
        destinations: [
          {
            kind: 'local-inbox',
            label: '本地决策收件箱',
            target: `/api/v1/inbox?decision=${encodeURIComponent(openDecision.id)}`,
            chatId: null,
            url: `/?decision=${encodeURIComponent(openDecision.id)}`,
            cardId: null,
            expiresAt: null,
          },
        ],
      },
    };
  }

  if (!top) {
    return {
      status: 'idle',
      subLabel: '待派发',
      rank: OPERATIONAL_STATUS_META.idle.rank,
      counts,
      note: '尚未委派 Worker',
      actionGuidance: null,
    };
  }

  if (top.status === 'completed') {
    if (context) {
      if (context.hasCurrentCycleWorkers === false) {
        return {
          status: 'idle',
          subLabel: '待重新派发',
          rank: OPERATIONAL_STATUS_META.idle.rank,
          counts,
          note: '任务已重新激活，等待派发新一轮实施任务',
          actionGuidance: null,
        };
      }
      if (context.deliveryState === 'dispatched') {
        return {
          status: 'idle',
          subLabel: '合批交付中',
          rank: OPERATIONAL_STATUS_META.idle.rank,
          counts,
          note: '已进入合批验收 / PR 流程，等待合入归档',
          actionGuidance: null,
        };
      }
      const latest = context.latestCurrentCycleCompletion;
      if (latest?.outcome === 'terminated') {
        return {
          status: 'idle',
          subLabel: '待重新派发',
          rank: OPERATIONAL_STATUS_META.idle.rank,
          counts,
          note: '前序子任务已终止，等待重新派发或协调者归档',
          actionGuidance: null,
        };
      }
      const isDeliveryReady = context.deliveryState === 'queued'
        || (latest?.outcome === 'delivered' && latest.deliveryReady);
      if (!isDeliveryReady) {
        return {
          status: 'idle',
          subLabel: '阶段性收口',
          rank: OPERATIONAL_STATUS_META.idle.rank,
          counts,
          note: '子任务已阶段性结项，尚未进入待合批交付',
          actionGuidance: null,
        };
      }
    }
    return {
      status: 'idle',
      subLabel: '待验收归档',
      rank: OPERATIONAL_STATUS_META.idle.rank,
      counts,
      note: '子 Worker 已完工，待协调者确认归档',
      actionGuidance: null,
    };
  }

  return {
    status: top.status,
    subLabel: top.subLabel,
    rank: OPERATIONAL_STATUS_META[top.status].rank,
    counts,
    note: '',
    actionGuidance: top.guidance,
  };
}
