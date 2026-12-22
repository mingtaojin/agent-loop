import type {
  BusinessTask,
  ProjectDecision,
  Task,
  WatchdogStallKind,
  WatchdogStallLevel,
  WatchdogStallState,
  WatchdogStuckTool,
  WorkerSlotQueuedInfo,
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

export type SupervisoryStatus =
  | 'needs_decision'
  | 'blocked'
  | 'pending_acceptance'
  | 'in_progress'
  | 'queued_waiting'
  | 'archived';

export type SupervisoryTone = 'warn' | 'err' | 'info' | 'calm';

export type SupervisorySubStatus =
  | 'decision'
  | 'approval'
  | 'permissions'
  | 'question'
  | 'native_request'
  | 'uncertain_barrier'
  | 'failed'
  | 'paused'
  | 'watchdog_interrupted'
  | 'watchdog_hard_stall'
  | 'watchdog_warn_stall'
  | 'awaiting_acceptance'
  | 'running'
  | 'slot_queued'
  | 'pending_dispatch'
  | 'scheduled_wakeup'
  | 'waiting_input'
  | 'delivered'
  | 'terminated';

export interface SupervisoryStatusMeta {
  readonly key: SupervisoryStatus;
  readonly rank: number;
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: SupervisoryTone;
}

export const SUPERVISORY_STATUS_META: Readonly<Record<SupervisoryStatus, SupervisoryStatusMeta>> = {
  needs_decision:     { key: 'needs_decision',     rank: 6, label: '待拍板 / 需审批', shortLabel: '待拍板/审批', tone: 'warn' },
  blocked:            { key: 'blocked',            rank: 5, label: '异常 / 卡顿阻塞', shortLabel: '异常/阻塞',   tone: 'err'  },
  pending_acceptance: { key: 'pending_acceptance', rank: 4, label: '待验收归档',     shortLabel: '待验收',     tone: 'info' },
  in_progress:        { key: 'in_progress',        rank: 3, label: '推进中',         shortLabel: '推进中',     tone: 'calm' },
  queued_waiting:     { key: 'queued_waiting',     rank: 2, label: '排队 / 等待条件', shortLabel: '排队/等待',   tone: 'calm' },
  archived:           { key: 'archived',           rank: 1, label: '已归档',         shortLabel: '已归档',     tone: 'calm' },
};

export interface SupervisoryStateView {
  status: SupervisoryStatus;
  subStatus: SupervisorySubStatus;
  subLabel: string;
  rank: number;
  tone: SupervisoryTone;
  requiresTriage: boolean;
  agingSinceAt: number | null;
  detail: string | null;
}

export interface ActorSupervisoryInput {
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  formalCompletion: 'open' | 'delivered' | 'terminated';
  reason: string | null;
  requests: readonly { id?: string; kind: string; prompt: string; connectionEpoch?: string }[];
  requestObservedAt?: ReadonlyMap<string, number> | null;
  recovery: Pick<Task['recovery'], 'attempts' | 'lastError'>;
  nextReminder?: NextReminderSummary | null;
  uncertainBarrierCount?: number;
  oldestUncertainBarrierAt?: number | null;
  openDecisions?: readonly Pick<ProjectDecision, 'id' | 'title' | 'createdAt'>[];
  watchdog?: WatchdogStallState | null;
  slotQueued?: WorkerSlotQueuedInfo | null;
  updatedAt: number;
  completedAt?: number | null;
}

const SUB_STATUS_PRIORITY: Readonly<Record<SupervisorySubStatus, number>> = {
  decision: 100,
  approval: 95,
  permissions: 94,
  question: 90,
  native_request: 88,
  uncertain_barrier: 80,
  failed: 78,
  watchdog_interrupted: 76,
  watchdog_hard_stall: 74,
  paused: 72,
  watchdog_warn_stall: 65,
  awaiting_acceptance: 50,
  running: 40,
  slot_queued: 30,
  pending_dispatch: 28,
  scheduled_wakeup: 25,
  waiting_input: 20,
  delivered: 10,
  terminated: 9,
};

function firstRequestAgingAt(
  requests: readonly { id?: string; connectionEpoch?: string }[],
  observedAt: ReadonlyMap<string, number> | null | undefined,
  fallbackAt: number,
): number {
  let oldest: number | null = null;
  if (observedAt && observedAt.size > 0) {
    for (const req of requests) {
      if (!req.id || !req.connectionEpoch) continue;
      const ts = observedAt.get(`${req.connectionEpoch}:${req.id}`);
      if (typeof ts === 'number' && Number.isFinite(ts) && (oldest === null || ts < oldest)) {
        oldest = ts;
      }
    }
  }
  return oldest ?? fallbackAt;
}

export function deriveActorSupervisory(input: ActorSupervisoryInput): SupervisoryStateView {
  const isFormallyCompleted = input.formalCompletion === 'delivered' || input.formalCompletion === 'terminated';
  const trimmedReason = input.reason?.trim() ?? '';
  const openDecisions = input.openDecisions ?? [];

  const firstReq = input.requests[0];
  if (firstReq) {
    const subStatus: SupervisorySubStatus = firstReq.kind === 'approval'
      ? 'approval'
      : firstReq.kind === 'permissions'
        ? 'permissions'
        : firstReq.kind === 'question'
          ? 'question'
          : 'native_request';
    const subLabel = subStatus === 'approval'
      ? '执行审批'
      : subStatus === 'permissions'
        ? '权限确认'
        : subStatus === 'question'
          ? '等待回答'
          : '待处理请求';
    return {
      status: 'needs_decision',
      subStatus,
      subLabel,
      rank: SUPERVISORY_STATUS_META.needs_decision.rank,
      tone: 'warn',
      requiresTriage: true,
      agingSinceAt: firstRequestAgingAt(input.requests, input.requestObservedAt, input.updatedAt),
      detail: firstReq.prompt,
    };
  }

  if (openDecisions.length > 0) {
    const oldestDecision = openDecisions.reduce((best, cur) => (cur.createdAt < best.createdAt ? cur : best), openDecisions[0]!);
    return {
      status: 'needs_decision',
      subStatus: 'decision',
      subLabel: openDecisions.length > 1 ? `待拍板 (${openDecisions.length})` : '待你拍板',
      rank: SUPERVISORY_STATUS_META.needs_decision.rank,
      tone: 'warn',
      requiresTriage: true,
      agingSinceAt: oldestDecision.createdAt,
      detail: oldestDecision.title,
    };
  }

  const barrierCount = input.uncertainBarrierCount ?? 0;
  if (barrierCount > 0) {
    return {
      status: 'blocked',
      subStatus: 'uncertain_barrier',
      subLabel: '投递屏障',
      rank: SUPERVISORY_STATUS_META.blocked.rank,
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: input.oldestUncertainBarrierAt ?? input.updatedAt,
      detail: `存在 ${barrierCount} 条未确认投递屏障，已暂停后续输入投递防重复副作用`,
    };
  }

  if (!isFormallyCompleted && (input.status === 'failed' || input.executionStatus === 'failed')) {
    const subLabel = input.recovery.attempts > 0 ? `失败 · 重试 ${input.recovery.attempts} 次` : '执行失败';
    return {
      status: 'blocked',
      subStatus: 'failed',
      subLabel,
      rank: SUPERVISORY_STATUS_META.blocked.rank,
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: input.updatedAt,
      detail: input.recovery.lastError?.trim() || trimmedReason || '执行异常，已停止自动恢复',
    };
  }

  if (!isFormallyCompleted && input.status === 'paused') {
    return {
      status: 'blocked',
      subStatus: 'paused',
      subLabel: '已暂停',
      rank: SUPERVISORY_STATUS_META.blocked.rank,
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: input.updatedAt,
      detail: trimmedReason || '执行者已人工暂停，待手动恢复运行',
    };
  }

  const wd = input.watchdog ?? null;
  if (!isFormallyCompleted && wd?.level === 'interrupted') {
    return {
      status: 'blocked',
      subStatus: 'watchdog_interrupted',
      subLabel: '超时已中断',
      rank: SUPERVISORY_STATUS_META.blocked.rank,
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: wd.interruptedAt ?? wd.detectedAt ?? input.updatedAt,
      detail: wd.message,
    };
  }

  if (input.status === 'running' || input.executionStatus === 'running') {
    if (wd && wd.level === 'hard_warn') {
      const dur = formatStallDuration(wd.idleMs);
      return {
        status: 'blocked',
        subStatus: 'watchdog_hard_stall',
        subLabel: `严重卡顿 · ${dur}`,
        rank: SUPERVISORY_STATUS_META.blocked.rank,
        tone: 'err',
        requiresTriage: true,
        agingSinceAt: wd.sinceAt,
        detail: buildStallDetail(wd, dur),
      };
    }
    if (wd && wd.level === 'warn') {
      const dur = formatStallDuration(wd.idleMs);
      return {
        status: 'blocked',
        subStatus: 'watchdog_warn_stall',
        subLabel: `疑似卡顿 · ${dur}`,
        rank: SUPERVISORY_STATUS_META.blocked.rank,
        tone: 'warn',
        requiresTriage: false,
        agingSinceAt: wd.sinceAt,
        detail: buildStallDetail(wd, dur),
      };
    }
    return {
      status: 'in_progress',
      subStatus: 'running',
      subLabel: '推进中',
      rank: SUPERVISORY_STATUS_META.in_progress.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: null,
      detail: null,
    };
  }

  if (isFormallyCompleted) {
    return {
      status: 'archived',
      subStatus: input.formalCompletion === 'delivered' ? 'delivered' : 'terminated',
      subLabel: input.formalCompletion === 'delivered' ? '已交付' : '已终止',
      rank: SUPERVISORY_STATUS_META.archived.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: input.completedAt ?? input.updatedAt,
      detail: null,
    };
  }

  if (input.slotQueued) {
    const q = input.slotQueued;
    const prio = q.priority === 'user_followup' ? ' · 追问优先' : '';
    return {
      status: 'queued_waiting',
      subStatus: 'slot_queued',
      subLabel: '排队等槽位',
      rank: SUPERVISORY_STATUS_META.queued_waiting.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: q.queuedAt,
      detail: `排队等待 ${q.routeKey} 并发槽位（${q.activeCount}/${q.limit}${prio}）`,
    };
  }

  if (isWorkerSlotQueuedReason(trimmedReason)) {
    return {
      status: 'queued_waiting',
      subStatus: 'slot_queued',
      subLabel: '排队等槽位',
      rank: SUPERVISORY_STATUS_META.queued_waiting.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: input.updatedAt,
      detail: trimmedReason,
    };
  }

  if (input.nextReminder) {
    const clock = formatClockHHmm(input.nextReminder.dueAt);
    return {
      status: 'queued_waiting',
      subStatus: 'scheduled_wakeup',
      subLabel: `定时唤醒 ${clock}`,
      rank: SUPERVISORY_STATUS_META.queued_waiting.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: null,
      detail: `定时 ${clock} · ${cleanSummarySentence(input.nextReminder.text, 120)}`,
    };
  }

  if (input.status === 'pending') {
    return {
      status: 'queued_waiting',
      subStatus: 'pending_dispatch',
      subLabel: '待启动',
      rank: SUPERVISORY_STATUS_META.queued_waiting.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: input.updatedAt,
      detail: '已委派执行者，等待首次启动运行',
    };
  }

  return {
    status: 'queued_waiting',
    subStatus: 'waiting_input',
    subLabel: '运行等待',
    rank: SUPERVISORY_STATUS_META.queued_waiting.rank,
    tone: 'calm',
    requiresTriage: false,
    agingSinceAt: null,
    detail: null,
  };
}

export interface BusinessSupervisoryInput {
  lifecycle: BusinessTask['lifecycle'];
  workerViews: readonly SupervisoryStateView[];
  openDecisions: readonly Pick<ProjectDecision, 'id' | 'title' | 'createdAt'>[];
  latestWorkerCompletedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export function deriveBusinessSupervisory(input: BusinessSupervisoryInput): SupervisoryStateView {
  if (input.lifecycle.kind === 'historical') {
    return {
      status: 'archived',
      subStatus: input.lifecycle.outcome === 'delivered' ? 'delivered' : 'terminated',
      subLabel: input.lifecycle.outcome === 'delivered' ? '已交付' : '已终止',
      rank: SUPERVISORY_STATUS_META.archived.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: input.lifecycle.at,
      detail: input.lifecycle.summary,
    };
  }

  const workerNeedsDecision = input.workerViews
    .filter(view => view.status === 'needs_decision')
    .sort((a, b) => (SUB_STATUS_PRIORITY[b.subStatus] - SUB_STATUS_PRIORITY[a.subStatus]) || ((a.agingSinceAt ?? Infinity) - (b.agingSinceAt ?? Infinity)));

  if (input.openDecisions.length > 0 && workerNeedsDecision.length === 0) {
    const oldest = input.openDecisions.reduce((best, cur) => (cur.createdAt < best.createdAt ? cur : best), input.openDecisions[0]!);
    return {
      status: 'needs_decision',
      subStatus: 'decision',
      subLabel: input.openDecisions.length > 1 ? `待拍板 (${input.openDecisions.length})` : '待你拍板',
      rank: SUPERVISORY_STATUS_META.needs_decision.rank,
      tone: 'warn',
      requiresTriage: true,
      agingSinceAt: oldest.createdAt,
      detail: oldest.title,
    };
  }

  if (workerNeedsDecision.length > 0) {
    const top = workerNeedsDecision[0]!;
    if (input.openDecisions.length > 0) {
      const oldest = input.openDecisions.reduce((best, cur) => (cur.createdAt < best.createdAt ? cur : best), input.openDecisions[0]!);
      if (oldest.createdAt < (top.agingSinceAt ?? Infinity)) {
        return {
          status: 'needs_decision',
          subStatus: 'decision',
          subLabel: `待拍板 (${input.openDecisions.length + workerNeedsDecision.length})`,
          rank: SUPERVISORY_STATUS_META.needs_decision.rank,
          tone: 'warn',
          requiresTriage: true,
          agingSinceAt: oldest.createdAt,
          detail: oldest.title,
        };
      }
    }
    return top;
  }

  if (input.workerViews.length === 0) {
    return {
      status: 'queued_waiting',
      subStatus: 'pending_dispatch',
      subLabel: '待派发',
      rank: SUPERVISORY_STATUS_META.queued_waiting.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: input.createdAt,
      detail: '已建档，尚未委派执行者，等待协调者排期派发',
    };
  }

  const blocked = input.workerViews
    .filter(view => view.status === 'blocked')
    .sort((a, b) => (SUB_STATUS_PRIORITY[b.subStatus] - SUB_STATUS_PRIORITY[a.subStatus]) || ((a.agingSinceAt ?? Infinity) - (b.agingSinceAt ?? Infinity)));
  if (blocked.length > 0) {
    return blocked[0]!;
  }

  const running = input.workerViews.filter(view => view.status === 'in_progress');
  if (running.length > 0) {
    return {
      status: 'in_progress',
      subStatus: 'running',
      subLabel: running.length > 1 ? `推进中 · ${running.length} 执行者` : '推进中',
      rank: SUPERVISORY_STATUS_META.in_progress.rank,
      tone: 'calm',
      requiresTriage: false,
      agingSinceAt: null,
      detail: null,
    };
  }

  const waiting = input.workerViews
    .filter(view => view.status === 'queued_waiting')
    .sort((a, b) => (SUB_STATUS_PRIORITY[b.subStatus] - SUB_STATUS_PRIORITY[a.subStatus]) || ((a.agingSinceAt ?? Infinity) - (b.agingSinceAt ?? Infinity)));
  if (waiting.length > 0) {
    return waiting[0]!;
  }

  // All assigned workers are formally completed while the business task is still active
  return {
    status: 'pending_acceptance',
    subStatus: 'awaiting_acceptance',
    subLabel: '待验收归档',
    rank: SUPERVISORY_STATUS_META.pending_acceptance.rank,
    tone: 'info',
    requiresTriage: true,
    agingSinceAt: input.latestWorkerCompletedAt ?? input.updatedAt,
    detail: '全部子执行者已正式完工，待确认交付或终止归档',
  };
}

export type DecisionSummarySourceKind =
  | 'decision'
  | 'native_request'
  | 'barrier'
  | 'watchdog'
  | 'failure'
  | 'paused'
  | 'acceptance'
  | 'archived'
  | 'plan'
  | 'group_report'
  | 'task_record'
  | 'worker_report'
  | 'final_summary'
  | 'waiting_condition'
  | 'fallback';

export interface DecisionSummary {
  text: string;
  sourceKind: DecisionSummarySourceKind;
  sourceLabel: string;
  updatedAt: number | null;
}

const DEFAULT_SUMMARY_MAX_LEN = 180;

const CLEAN_TITLE_SECTION_HEADING = /(?:\r?\n|\s+)#{1,6}\s+[\s\S]*$/;
const CLEAN_TITLE_LEADING_BRACKET = /^(?:\[[^\]]{1,40}\]|【[^】]{1,40}】)\s*/;
const CLEAN_TITLE_WORKER_PREFIX = /^你是(?!负责)[^，,。：:\n]{0,48}?Worker[，,：:\s]*(?:负责[：:\s]*)?/i;
const CLEAN_TITLE_ROLE_ASSIGN_PREFIX = /^(?:你是负责|请负责)(?:对|处理|排查|修复|调研|推进)?\s*/;
const CLEAN_TITLE_TRAILING_WORKER = /\s*的(?:[^\s，,。]{0,12})?\s*Worker$/i;
const CLEAN_TITLE_SKILL_PREFIX = /^(?:请)?(?:使用|按|按照|遵循)\s*[`'""「《]?[^，,。：:\n`'"」》]{1,48}[`'""」》]?\s*(?:技能|流程|模式|规范)?\s*端到端(?:完成|推进|处理|执行|排查|修复)?[：:，,\s]*/i;
const CLEAN_TITLE_E2E_PREFIX = /^(?:请)?端到端(?:完成|推进|处理|执行|排查(?:并修复)?|修复)[：:，,\s]*/i;
const CLEAN_TITLE_FEISHU_ID = /\b(?:om_x[a-z0-9]+|(?:om|oc|ou)_[a-zA-Z0-9_-]{8,})\b/gi;
const CLEAN_TITLE_PAREN_URL = /[（(]\s*https?:\/\/[^)）\s]+\s*[)）]/gi;
const CLEAN_TITLE_TRUNCATED_URL = /[（(]\s*https?:\/\/\S*$/gi;

function boundSingleLineText(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;
  return maxLen > 1 ? `${normalized.slice(0, maxLen - 1)}…` : normalized.slice(0, maxLen);
}

export function deriveCleanActorTitle(rawTitle: string, explicitTitle?: string | null, maxLen = 64): string {
  const explicit = explicitTitle?.trim();
  if (explicit) {
    return boundSingleLineText(explicit, maxLen);
  }

  let text = rawTitle.replace(/```[\s\S]*?```/g, ' ').trim();
  text = text.replace(CLEAN_TITLE_SECTION_HEADING, '');
  text = text.replace(/^\s*#{1,6}\s+/, '');
  text = text.replace(/^\s*[-*•]\s+/, '');
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/`([^`]+)`/g, '$1');
  text = text.replace(CLEAN_TITLE_FEISHU_ID, '');
  text = text.replace(CLEAN_TITLE_PAREN_URL, ' ');
  text = text.replace(CLEAN_TITLE_TRUNCATED_URL, '');
  text = text.replace(/[（(]\s*[)）]/g, '');

  for (let i = 0; i < 6; i++) {
    const before = text;
    text = text.trim();
    text = text.replace(CLEAN_TITLE_LEADING_BRACKET, '');
    text = text.replace(CLEAN_TITLE_ROLE_ASSIGN_PREFIX, '');
    text = text.replace(CLEAN_TITLE_WORKER_PREFIX, '');
    text = text.replace(CLEAN_TITLE_SKILL_PREFIX, '');
    text = text.replace(CLEAN_TITLE_E2E_PREFIX, '');
    text = text.replace(/^[：:，,、·\-—\s]+/, '');
    if (text === before) break;
  }

  const firstClause = text
    .split(/[\r\n。；;]+/)
    .map(part => part.replace(/\s+/g, ' ').trim())
    .find(part => part.length > 0 && !/^[-=_]{3,}$/.test(part)) ?? '';

  const candidate = firstClause
    .replace(CLEAN_TITLE_TRAILING_WORKER, '')
    .replace(/[：:，,、·\s]+$/, '')
    .trim();
  if (candidate) {
    return boundSingleLineText(candidate, maxLen);
  }
  return boundSingleLineText(rawTitle, maxLen);
}

export function cleanSummarySentence(raw: string, maxLen = DEFAULT_SUMMARY_MAX_LEN): string {
  const lines = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .split(/\r?\n/)
    .map(line => line
      .replace(/^\s*#{1,6}\s+/, '')
      .replace(/^\s*[-*•]\s+/, '')
      .replace(/^\s*\d+[.)、]\s+/, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/^\[(?:工作台|Agent\s*Loop)[^\]]*\]\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim())
    .filter(line => line.length > 0 && !/^[-=_]{3,}$/.test(line));
  const picked = lines[0] ?? '';
  if (!picked) return '';
  return picked.length <= maxLen ? picked : `${picked.slice(0, maxLen - 1)}…`;
}

export interface DecisionSummaryInput {
  supervisory: SupervisoryStateView;
  openDecisionTitle?: string | null;
  openDecisionAt?: number | null;
  nativeRequestKind?: string | null;
  nativeRequestPrompt?: string | null;
  nativeRequestAt?: number | null;
  archiveSummary?: string | null;
  archiveAt?: number | null;
  latestCompletionSummary?: string | null;
  latestCompletionRefCount?: number;
  latestCompletionAt?: number | null;
  currentPlan?: ActorPlanView | null;
  latestGroupReport?: { text: string; createdAt: number } | null;
  latestTaskRecord?: { key: string; text: string; createdAt: number } | null;
  latestWorkerReport?: { text: string; createdAt: number } | null;
  lastFinalSummary?: { text: string; updatedAt: number } | null;
}

export function deriveDecisionSummary(input: DecisionSummaryInput): DecisionSummary {
  const sup = input.supervisory;

  if (sup.status === 'needs_decision') {
    if (sup.subStatus === 'decision') {
      const title = cleanSummarySentence(input.openDecisionTitle ?? sup.detail ?? '');
      return {
        text: title ? `待确认：${title}` : '存在待拍板事项，请确认方案',
        sourceKind: 'decision',
        sourceLabel: '未决待拍板',
        updatedAt: input.openDecisionAt ?? sup.agingSinceAt,
      };
    }
    const prompt = cleanSummarySentence(input.nativeRequestPrompt ?? sup.detail ?? '');
    const prefix = sup.subStatus === 'permissions'
      ? '权限确认'
      : sup.subStatus === 'question'
        ? '等待回答'
        : '审批';
    return {
      text: prompt ? `${prefix}：${prompt}` : `存在待处理的${sup.subLabel}`,
      sourceKind: 'native_request',
      sourceLabel: sup.subLabel,
      updatedAt: input.nativeRequestAt ?? sup.agingSinceAt,
    };
  }

  if (sup.status === 'blocked') {
    if (sup.subStatus === 'uncertain_barrier') {
      return {
        text: cleanSummarySentence(sup.detail ?? '存在未确认投递屏障，已暂停后续输入'),
        sourceKind: 'barrier',
        sourceLabel: '投递屏障阻塞',
        updatedAt: sup.agingSinceAt,
      };
    }
    if (sup.subStatus === 'watchdog_hard_stall' || sup.subStatus === 'watchdog_warn_stall' || sup.subStatus === 'watchdog_interrupted') {
      return {
        text: cleanSummarySentence(sup.detail ?? sup.subLabel),
        sourceKind: 'watchdog',
        sourceLabel: sup.subStatus === 'watchdog_interrupted'
          ? '看门狗自动中断'
          : sup.subStatus === 'watchdog_hard_stall'
            ? '看门狗严重卡顿'
            : '看门狗疑似卡顿',
        updatedAt: sup.agingSinceAt,
      };
    }
    if (sup.subStatus === 'paused') {
      return {
        text: cleanSummarySentence(sup.detail ?? '执行者已人工暂停，等待恢复'),
        sourceKind: 'paused',
        sourceLabel: '人工暂停',
        updatedAt: sup.agingSinceAt,
      };
    }
    return {
      text: cleanSummarySentence(sup.detail ?? '执行异常，已停止自动恢复'),
      sourceKind: 'failure',
      sourceLabel: '执行失败',
      updatedAt: sup.agingSinceAt,
    };
  }

  if (sup.status === 'archived') {
    const cleaned = cleanSummarySentence(input.archiveSummary ?? input.latestCompletionSummary ?? '');
    const prefix = sup.subStatus === 'terminated' ? '已终止' : '已交付';
    return {
      text: cleaned ? (cleaned.startsWith(prefix) ? cleaned : `${prefix}：${cleaned}`) : `${prefix}归档`,
      sourceKind: 'archived',
      sourceLabel: '结单摘要',
      updatedAt: input.archiveAt ?? sup.agingSinceAt,
    };
  }

  if (sup.status === 'pending_acceptance') {
    const cleaned = cleanSummarySentence(input.latestCompletionSummary ?? '');
    const refSuffix = (input.latestCompletionRefCount ?? 0) > 0 ? `（含 ${input.latestCompletionRefCount} 项交付引用）` : '';
    return {
      text: cleaned ? `${cleaned}${refSuffix}` : `全部子执行者已完工${refSuffix}，待确认交付或终止`,
      sourceKind: 'acceptance',
      sourceLabel: '交付结论',
      updatedAt: input.latestCompletionAt ?? sup.agingSinceAt,
    };
  }

  if (sup.status === 'in_progress' && input.currentPlan && input.currentPlan.totalCount > 0) {
    const stepText = input.currentPlan.currentStepTitle
      ? ` · ${cleanSummarySentence(input.currentPlan.currentStepTitle, 110)}`
      : input.currentPlan.isAllCompleted
        ? ' · 全部计划步骤已完成'
        : '';
    return {
      text: `进度 ${input.currentPlan.completedCount}/${input.currentPlan.totalCount}${stepText}`,
      sourceKind: 'plan',
      sourceLabel: '实时计划',
      updatedAt: input.currentPlan.updatedAt,
    };
  }

  if (sup.status === 'queued_waiting' && sup.subStatus !== 'waiting_input' && sup.detail) {
    return {
      text: cleanSummarySentence(sup.detail),
      sourceKind: 'waiting_condition',
      sourceLabel: sup.subStatus === 'slot_queued'
        ? '并发槽位调度'
        : sup.subStatus === 'scheduled_wakeup'
          ? '自我唤醒提醒'
          : '等待条件',
      updatedAt: sup.agingSinceAt,
    };
  }

  const substantiveCandidates: Array<{
    text: string;
    sourceKind: DecisionSummarySourceKind;
    sourceLabel: string;
    updatedAt: number;
  }> = [];

  if (input.latestGroupReport) {
    const t = cleanSummarySentence(input.latestGroupReport.text);
    if (t) substantiveCandidates.push({ text: t, sourceKind: 'group_report', sourceLabel: '对外汇报', updatedAt: input.latestGroupReport.createdAt });
  }
  if (input.latestTaskRecord) {
    const t = cleanSummarySentence(input.latestTaskRecord.text);
    if (t) substantiveCandidates.push({ text: t, sourceKind: 'task_record', sourceLabel: '阶段记录', updatedAt: input.latestTaskRecord.createdAt });
  }
  if (input.latestWorkerReport) {
    const t = cleanSummarySentence(input.latestWorkerReport.text);
    if (t) substantiveCandidates.push({ text: t, sourceKind: 'worker_report', sourceLabel: '执行回报', updatedAt: input.latestWorkerReport.createdAt });
  }
  if (input.lastFinalSummary) {
    const t = cleanSummarySentence(input.lastFinalSummary.text);
    if (t) substantiveCandidates.push({ text: t, sourceKind: 'final_summary', sourceLabel: '最近结论', updatedAt: input.lastFinalSummary.updatedAt });
  }

  if (substantiveCandidates.length > 0) {
    substantiveCandidates.sort((a, b) => b.updatedAt - a.updatedAt);
    return substantiveCandidates[0]!;
  }

  if (input.currentPlan && input.currentPlan.totalCount > 0) {
    const stepText = input.currentPlan.currentStepTitle
      ? ` · ${cleanSummarySentence(input.currentPlan.currentStepTitle, 110)}`
      : '';
    return {
      text: `进度 ${input.currentPlan.completedCount}/${input.currentPlan.totalCount}${stepText}`,
      sourceKind: 'plan',
      sourceLabel: '实时计划',
      updatedAt: input.currentPlan.updatedAt,
    };
  }

  if (sup.status === 'queued_waiting') {
    return {
      text: cleanSummarySentence(sup.detail ?? '保留会话上下文，静候后续指令或外部事件'),
      sourceKind: 'waiting_condition',
      sourceLabel: '运行等待',
      updatedAt: null,
    };
  }

  return {
    text: '正在自主推进，等待首次实质进展',
    sourceKind: 'fallback',
    sourceLabel: '状态摘要',
    updatedAt: null,
  };
}
