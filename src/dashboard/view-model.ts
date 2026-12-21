import type {
  BusinessTask,
  Task,
  WatchdogStallKind,
  WatchdogStallLevel,
  WatchdogStallState,
  WatchdogStuckTool,
} from '../domain.js';
import { isWorkerSlotQueuedReason } from '../execution.js';
import {
  parseStoredExecutionPlan,
  type PlanStepStatus,
  type VisibleExecution,
} from '../execution-events.js';
import { NO_GROUP_SUPPRESSION_ERROR, WORKBENCH_APPROVAL_CHAT_ID, type Inbox, type MailboxAuditData, type MailboxStatus, type Outbox, type OutboxAuditData, type OutboxStatus } from '../storage/index.js';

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
  kind: 'task-group' | 'project-group' | 'source-link';
  label: string;
  target: string;
  chatId: string | null;
  url: string | null;
  cardId: string | null;
  expiresAt: number | null;
}

export type OutboxDisposition =
  | 'sent'
  | 'pending'
  | 'sending'
  | 'filtered_no_group'
  | 'retired_binding'
  | 'uncertain'
  | 'dropped_other';

export type InboxDisposition =
  | 'delivered'
  | 'pending'
  | 'delivering'
  | 'held'
  | 'uncertain_barrier'
  | 'failed'
  | 'released_barrier';

export interface DeliveryAuditItem {
  id: string;
  direction: 'in' | 'out';
  disposition: InboxDisposition | OutboxDisposition;
  kind: string;
  status: string;
  reason: string | null;
  textPreview: string;
  createdAt: number;
}

export interface DeliveryAuditSummary {
  filteredNoGroupCount: number;
  retiredBindingCount: number;
  uncertainBarrierCount: number;
  failedCount: number;
  releasedBarrierCount: number;
  items: DeliveryAuditItem[];
}

export const RETIRED_BINDING_ERROR_LIST = [
  '任务群已失效',
  '任务群绑定已改变',
  'Explicit group destination binding changed',
  '审批群绑定已改变',
  '审批卡片已过期',
  '原生请求已结束',
  '原生审批请求已失效',
  '新任务群不补发历史',
] as const;

const RETIRED_BINDING_ERRORS: ReadonlySet<string> = new Set(RETIRED_BINDING_ERROR_LIST);

const INBOX_STATUS_DISPOSITION: Readonly<Record<MailboxStatus, InboxDisposition>> = {
  delivered: 'delivered',
  pending: 'pending',
  held: 'held',
  delivering: 'uncertain_barrier',
  uncertain: 'uncertain_barrier',
  failed: 'failed',
  dropped: 'released_barrier',
};

const OUTBOX_NON_DROPPED_DISPOSITION: Readonly<Record<Exclude<OutboxStatus, 'dropped'>, OutboxDisposition>> = {
  sent: 'sent',
  pending: 'pending',
  sending: 'sending',
  uncertain: 'uncertain',
};

const AUDIT_ITEM_LIMIT = 100;
const AUDIT_PREVIEW_LIMIT = 200;

function auditPreview(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= AUDIT_PREVIEW_LIMIT ? normalized : normalized.slice(0, AUDIT_PREVIEW_LIMIT) + '…';
}

export function classifyOutboxDelivery(
  output: Pick<Outbox, 'kind' | 'status' | 'error' | 'target_chat_id'>,
): OutboxDisposition {
  if (output.status !== 'dropped') {
    return OUTBOX_NON_DROPPED_DISPOSITION[output.status];
  }
  if (output.error === NO_GROUP_SUPPRESSION_ERROR || (output.target_chat_id === null && output.kind !== 'approval_card')) {
    return 'filtered_no_group';
  }
  if (output.error !== null && RETIRED_BINDING_ERRORS.has(output.error)) {
    return 'retired_binding';
  }
  return 'dropped_other';
}

export function classifyInboxDelivery(input: Pick<Inbox, 'status'>): InboxDisposition {
  return INBOX_STATUS_DISPOSITION[input.status];
}

export function buildDeliveryAudit(
  inputs: readonly Inbox[],
  outputs: readonly Outbox[],
): DeliveryAuditSummary {
  let filteredNoGroupCount = 0;
  let retiredBindingCount = 0;
  let uncertainBarrierCount = 0;
  let failedCount = 0;
  let releasedBarrierCount = 0;
  const items: DeliveryAuditItem[] = [];

  for (const input of inputs) {
    const disposition = classifyInboxDelivery(input);
    if (disposition === 'uncertain_barrier') {
      uncertainBarrierCount++;
    } else if (disposition === 'failed') {
      failedCount++;
    } else if (disposition === 'released_barrier') {
      releasedBarrierCount++;
    } else {
      continue;
    }
    items.push({
      id: input.id,
      direction: 'in',
      disposition,
      kind: input.provenance.kind,
      status: input.status,
      reason: input.error,
      textPreview: auditPreview(input.message.text),
      createdAt: input.message.createdAt,
    });
  }

  for (const output of outputs) {
    const disposition = classifyOutboxDelivery(output);
    if (disposition === 'filtered_no_group') {
      filteredNoGroupCount++;
    } else if (disposition === 'retired_binding') {
      retiredBindingCount++;
    } else if (disposition === 'uncertain' || disposition === 'dropped_other') {
      failedCount++;
    } else {
      continue;
    }
    items.push({
      id: output.id,
      direction: 'out',
      disposition,
      kind: output.kind,
      status: output.status,
      reason: output.error,
      textPreview: auditPreview(output.text),
      createdAt: output.created_at,
    });
  }

  items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  if (items.length > AUDIT_ITEM_LIMIT) {
    items.length = AUDIT_ITEM_LIMIT;
  }

  return {
    filteredNoGroupCount,
    retiredBindingCount,
    uncertainBarrierCount,
    failedCount,
    releasedBarrierCount,
    items,
  };
}

export function buildDeliveryAuditFromData(
  mailboxAudit: MailboxAuditData,
  outboxAudit: OutboxAuditData,
): DeliveryAuditSummary {
  const items: DeliveryAuditItem[] = [];
  for (const row of mailboxAudit.items) {
    const disposition = INBOX_STATUS_DISPOSITION[row.status];
    if (disposition !== 'uncertain_barrier' && disposition !== 'failed' && disposition !== 'released_barrier') continue;
    items.push({
      id: row.id,
      direction: 'in',
      disposition,
      kind: row.provenanceKind,
      status: row.status,
      reason: row.error,
      textPreview: auditPreview(row.text),
      createdAt: row.createdAt,
    });
  }
  for (const row of outboxAudit.items) {
    const disposition = classifyOutboxDelivery({
      kind: row.kind,
      status: row.status,
      error: row.error,
      target_chat_id: row.targetChatId,
    });
    if (disposition !== 'filtered_no_group' && disposition !== 'retired_binding' && disposition !== 'uncertain' && disposition !== 'dropped_other') continue;
    items.push({
      id: row.id,
      direction: 'out',
      disposition,
      kind: row.kind,
      status: row.status,
      reason: row.error,
      textPreview: auditPreview(row.text),
      createdAt: row.createdAt,
    });
  }
  items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  if (items.length > AUDIT_ITEM_LIMIT) {
    items.length = AUDIT_ITEM_LIMIT;
  }
  return {
    filteredNoGroupCount: outboxAudit.filteredNoGroupCount,
    retiredBindingCount: outboxAudit.retiredBindingCount,
    uncertainBarrierCount: mailboxAudit.uncertainBarrierCount,
    failedCount: mailboxAudit.failedCount + outboxAudit.failedCount,
    releasedBarrierCount: mailboxAudit.releasedBarrierCount,
    items,
  };
}

export interface ActionGuidance {
  kind: 'approval' | 'permissions' | 'question' | 'unsupported' | 'failed' | 'uncertain_barrier' | 'decision';
  headline: string;
  prompt: string;
  destinations: ActionDestination[];
}

export interface ActorStallView {
  kind: WatchdogStallKind;
  level: WatchdogStallLevel;
  sinceAt: number;
  lastActivityAt: number;
  idleMs: number;
  label: string;
  detail: string;
  stuckTool: WatchdogStuckTool | null;
  interruptedAt: number | null;
}

export function formatStallDuration(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  if (safeMs < 60_000) {
    return `${Math.max(1, Math.floor(safeMs / 1_000))}s`;
  }
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 60) {
    return `${totalMinutes}m`;
  }
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

function buildStallDetail(watchdog: WatchdogStallState, durationText: string): string {
  if (watchdog.stuckTool) {
    const cmd = watchdog.stuckTool.text ? ` (${watchdog.stuckTool.text})` : '';
    return `工具「${watchdog.stuckTool.label}」${cmd} 已持续 ${durationText} 未结束 · ${watchdog.message}`;
  }
  return watchdog.message || `已连续 ${durationText} 无任何活动`;
}

function stallPriority(stall: ActorStallView | null | undefined): number {
  if (!stall) return 0;
  if (stall.level === 'hard_warn') return 3;
  if (stall.level === 'warn') return 2;
  return 1;
}

export interface ActorOperationalView {
  status: OperationalStatus;
  subLabel: string;
  rank: number;
  guidance: ActionGuidance | null;
  stall?: ActorStallView | null;
}

export interface BusinessRollupView {
  status: OperationalStatus;
  subLabel: string;
  rank: number;
  counts: Record<OperationalStatus, number>;
  note: string;
  stall?: ActorStallView | null;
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
  uncertainBarrierCount?: number;
  openDecisionCount?: number;
  firstOpenDecisionTitle?: string | null;
  watchdog?: WatchdogStallState | null;
}

const FEISHU_CHAT_ID_PATTERN = /^oc_[A-Za-z0-9_-]+$/;
const HTTP_URL_PATTERN = /^https?:\/\//;

const REQUEST_KIND_TABLE: Readonly<Record<string, { kind: Exclude<ActionGuidance['kind'], 'failed' | 'uncertain_barrier' | 'decision'>; subLabel: string }>> = {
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
    if (openCard.chatId === WORKBENCH_APPROVAL_CHAT_ID) {
      if (input.role !== 'coordinator' && input.coordinatorChatId) {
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
    } else {
      const cardRef = openCard.cardId ?? openCard.id;
      const isCoordinator = input.role === 'coordinator';
      destinations.push({
        kind: isCoordinator ? 'project-group' : 'task-group',
        label: isCoordinator ? '项目协调群 · 人工中断卡片' : '任务群 · 人工中断卡片',
        target: `${openCard.chatId} · 卡片 ${cardRef}`,
        chatId: openCard.chatId,
        url: feishuAppLink(openCard.chatId),
        cardId: cardRef,
        expiresAt: openCard.expiresAt,
      });
    }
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

  const isFormallyCompleted = input.formalCompletion === 'delivered' || input.formalCompletion === 'terminated';
  const trimmedReason = input.reason?.trim() ?? '';
  if (!isFormallyCompleted && input.status === 'paused' && trimmedReason.length > 0) {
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

  const uncertainBarrierCount = input.uncertainBarrierCount ?? 0;
  if (uncertainBarrierCount > 0) {
    return {
      status: 'attention',
      subLabel: '投递屏障阻塞',
      rank: OPERATIONAL_STATUS_META.attention.rank,
      guidance: {
        kind: 'uncertain_barrier',
        headline: '需人工介入 · 投递屏障阻塞',
        prompt: `存在 ${uncertainBarrierCount} 条未确认投递屏障，已暂停后续输入投递，请确认执行状态后释放屏障。`,
        destinations: buildDestinations(input, false),
      },
    };
  }

  const openDecisionCount = input.openDecisionCount ?? 0;
  if (openDecisionCount > 0) {
    return {
      status: 'attention',
      subLabel: openDecisionCount > 1 ? `待拍板 (${openDecisionCount})` : '待你拍板',
      rank: OPERATIONAL_STATUS_META.attention.rank,
      guidance: {
        kind: 'decision',
        headline: `需人工拍板 · ${openDecisionCount} 项待确认`,
        prompt: input.firstOpenDecisionTitle?.trim() || `存在 ${openDecisionCount} 项待拍板事项，请确认处置方案。`,
        destinations: buildDestinations(input, false),
      },
    };
  }

  if (!isFormallyCompleted && (input.status === 'failed' || input.executionStatus === 'failed')) {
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
    const wd = input.watchdog;
    if (wd && (wd.level === 'warn' || wd.level === 'hard_warn')) {
      const dur = formatStallDuration(wd.idleMs);
      const prefix = wd.level === 'hard_warn' ? '严重卡顿' : '疑似卡顿';
      const label = `${prefix} · ${dur}`;
      const stall: ActorStallView = {
        kind: wd.kind,
        level: wd.level,
        sinceAt: wd.sinceAt,
        lastActivityAt: wd.lastActivityAt,
        idleMs: wd.idleMs,
        label,
        detail: buildStallDetail(wd, dur),
        stuckTool: wd.stuckTool,
        interruptedAt: null,
      };
      return {
        status: 'running',
        subLabel: label,
        rank: OPERATIONAL_STATUS_META.running.rank,
        guidance: null,
        stall,
      };
    }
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

  if (input.watchdog?.level === 'interrupted') {
    const wd = input.watchdog;
    const label = '超时已中断';
    const stall: ActorStallView = {
      kind: wd.kind,
      level: 'interrupted',
      sinceAt: wd.sinceAt,
      lastActivityAt: wd.lastActivityAt,
      idleMs: wd.idleMs,
      label,
      detail: wd.message,
      stuckTool: wd.stuckTool,
      interruptedAt: wd.interruptedAt,
    };
    return {
      status: 'idle',
      subLabel: label,
      rank: OPERATIONAL_STATUS_META.idle.rank,
      guidance: null,
      stall,
    };
  }

  const idleSubLabel = isWorkerSlotQueuedReason(trimmedReason)
    ? '排队等待槽位'
    : input.nextReminder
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

export function deriveBusinessRollup(
  lifecycle: BusinessTask['lifecycle'],
  workerOperationalViews: readonly ActorOperationalView[],
  openDecisionCount = 0,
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
    } else if (view.rank === top.rank && (view.status === 'running' || view.status === 'idle')) {
      const viewPriority = stallPriority(view.stall);
      const topPriority = stallPriority(top.stall);
      if (
        viewPriority > topPriority
        || (viewPriority > 0 && viewPriority === topPriority && (view.stall?.idleMs ?? 0) > (top.stall?.idleMs ?? 0))
      ) {
        top = view;
      }
    }
  }

  if (lifecycle.kind === 'historical') {
    return {
      status: 'completed',
      subLabel: lifecycle.outcome === 'delivered' ? '已交付' : '已终止',
      rank: OPERATIONAL_STATUS_META.completed.rank,
      counts,
      note: lifecycle.summary,
    };
  }

  if (openDecisionCount > 0 && top?.status !== 'attention') {
    return {
      status: 'attention',
      subLabel: openDecisionCount > 1 ? `待拍板 (${openDecisionCount})` : '待你拍板',
      rank: OPERATIONAL_STATUS_META.attention.rank,
      counts,
      note: '存在待人工拍板事项',
    };
  }

  if (!top) {
    return {
      status: 'idle',
      subLabel: '待派发',
      rank: OPERATIONAL_STATUS_META.idle.rank,
      counts,
      note: '尚未委派 Worker',
    };
  }

  if (top.status === 'completed') {
    return {
      status: 'idle',
      subLabel: '待验收归档',
      rank: OPERATIONAL_STATUS_META.idle.rank,
      counts,
      note: '子 Worker 已完工，待协调者确认归档',
    };
  }

  return {
    status: top.status,
    subLabel: top.subLabel,
    rank: OPERATIONAL_STATUS_META[top.status].rank,
    counts,
    note: '',
    ...(top.stall && (top.status === 'running' || top.status === 'idle') ? { stall: top.stall } : {}),
  };
}

export interface ActorPlanStepView {
  title: string;
  status: PlanStepStatus;
  startedAt: number | null;
  updatedAt: number | null;
}

export interface ActorPlanView {
  threadId: string;
  turnId: string | null;
  explanation: string | null;
  steps: ActorPlanStepView[];
  totalCount: number;
  completedCount: number;
  inProgressCount: number;
  pendingCount: number;
  skippedCount: number;
  failedCount: number;
  currentStepIndex: number | null;
  currentStepTitle: string | null;
  currentStepStartedAt: number | null;
  updatedAt: number;
  isAllCompleted: boolean;
  hasActiveStep: boolean;
  stalled: boolean;
  stallLevel: WatchdogStallLevel | null;
  stallLabel: string | null;
  stallDetail: string | null;
}

export function deriveActorPlanView(
  planEvent: VisibleExecution | null,
  operational: ActorOperationalView,
  currentTurnId: string | null,
): ActorPlanView | null {
  if (!planEvent) return null;
  const plan = parseStoredExecutionPlan(planEvent.text);
  if (!plan) return null;
  const isAllCompleted = plan.totalCount > 0 && plan.pendingCount === 0 && plan.inProgressCount === 0 && plan.failedCount === 0;
  const hasActiveStep = plan.currentStepIndex !== null;
  const stall = operational.stall ?? null;
  const isActiveStall = operational.status === 'running' && stall !== null && (stall.level === 'warn' || stall.level === 'hard_warn');
  const matchesTurn = !currentTurnId || !planEvent.turnId || planEvent.turnId === currentTurnId;
  const stalled = Boolean(isActiveStall && matchesTurn && (hasActiveStep || !isAllCompleted));
  return {
    threadId: planEvent.threadId,
    turnId: planEvent.turnId,
    explanation: plan.explanation ?? null,
    steps: plan.steps.map(step => ({
      title: step.title,
      status: step.status,
      startedAt: step.startedAt ?? null,
      updatedAt: step.updatedAt ?? null,
    })),
    totalCount: plan.totalCount,
    completedCount: plan.completedCount,
    inProgressCount: plan.inProgressCount,
    pendingCount: plan.pendingCount,
    skippedCount: plan.skippedCount,
    failedCount: plan.failedCount,
    currentStepIndex: plan.currentStepIndex,
    currentStepTitle: plan.currentStepTitle,
    currentStepStartedAt: plan.currentStepStartedAt,
    updatedAt: plan.updatedAt,
    isAllCompleted,
    hasActiveStep,
    stalled,
    stallLevel: stalled && stall ? stall.level : null,
    stallLabel: stalled && stall ? stall.label : null,
    stallDetail: stalled && stall ? stall.detail : null,
  };
}
