import { createHash } from 'node:crypto';
import type { BusinessTaskCard, DashboardOverview, ProjectTaskCard } from '../dashboard/reader.js';
import type { ActionGuidance } from '../dashboard/view-model.js';
import { decisionStageLabel, projectDecisionHeadline } from '../decision-content.js';
import type { DecisionInterrupt } from '../domain.js';
import { sanitizeSecretText } from '../security.js';
import type { ProjectStatusSurfaceTier } from '../storage/index.js';

export type StatusSurfaceTier = ProjectStatusSurfaceTier;

export type StatusSurfaceLinkKind = 'approval' | 'task-group' | 'issue';

export interface StatusSurfaceLink {
  readonly kind: StatusSurfaceLinkKind;
  readonly label: string;
  readonly url: string;
}

export interface StatusSurfaceItem {
  readonly key: string;
  readonly title: string;
  readonly subLabel: string;
  readonly tier: Exclude<StatusSurfaceTier, 'idle'>;
  readonly statusKind: 'attention' | 'failed' | 'running' | 'pending_closeout' | 'scheduled' | 'pending_dispatch' | 'waiting';
  readonly actionKind: ActionGuidance['kind'] | null;
  readonly isCoordinator: boolean;
  readonly elapsedText: string;
  readonly summary: string;
  readonly link: StatusSurfaceLink | null;
  readonly sortTimestamp: number;
}

export interface ProjectStatusSurfaceModel {
  readonly projectId: string;
  readonly projectName: string;
  readonly tier: StatusSurfaceTier;
  readonly urgent: readonly StatusSurfaceItem[];
  readonly active: readonly StatusSurfaceItem[];
  readonly pending: readonly StatusSurfaceItem[];
  readonly totalUrgentCount: number;
  readonly totalActiveCount: number;
  readonly totalPendingCount: number;
  readonly overflowCount: number;
  readonly totalOpenCount: number;
  readonly summaryLine: string;
  readonly semanticDigest: string;
}

const FEISHU_CHAT_ID_RE = /^oc_[A-Za-z0-9_-]+$/;
const HTTPS_URL_RE = /^https:\/\//i;
const DAY_MS = 24 * 60 * 60 * 1000;
const CARD_JSON_BYTE_LIMIT = 64_000;
const TITLE_CHAR_LIMIT = 28;
const SUMMARY_CHAR_LIMIT = 56;
const URGENT_CAP = 5;
const ACTIVE_CAP = 4;
const PENDING_CAP = 3;
const TOTAL_DISPLAY_CAP = 10;

function singleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
}

function truncateText(text: string, maxChars: number): string {
  const clean = singleLine(text);
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, Math.max(1, maxChars - 1)).join('')}…`;
}

function sanitizeSummary(raw: string | null | undefined): string {
  if (!raw) return '';
  const sanitized = sanitizeSecretText(singleLine(raw));
  return truncateText(sanitized, SUMMARY_CHAR_LIMIT);
}

function escapeCardMarkdown(text: string): string {
  return text
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/([\\`*_~[\]])/g, '\\$1');
}

function formatDuration(deltaMs: number): string {
  const clamped = Math.max(0, deltaMs);
  const totalMinutes = Math.floor(clamped / 60_000);
  if (totalMinutes < 1) return '<1m';
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  return `${days}d`;
}

function formatClockHHmm(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function formatClockHHmmss(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '--:--:--';
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}:${String(date.getSeconds()).padStart(2, '0')}`;
}

function resolveLink(input: {
  interruptChatId?: string | null;
  workerChatId?: string | null;
  sourceUrl?: string | null;
}): StatusSurfaceLink | null {
  if (input.interruptChatId && input.interruptChatId.trim().length > 0) {
    return {
      kind: 'approval',
      label: '去审批 ↗',
      url: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(input.interruptChatId)}`,
    };
  }
  if (input.workerChatId && FEISHU_CHAT_ID_RE.test(input.workerChatId)) {
    return {
      kind: 'task-group',
      label: '任务群 ↗',
      url: `https://applink.feishu.cn/client/chat/open?openChatId=${encodeURIComponent(input.workerChatId)}`,
    };
  }
  if (input.sourceUrl && HTTPS_URL_RE.test(input.sourceUrl)) {
    return {
      kind: 'issue',
      label: 'Issue ↗',
      url: input.sourceUrl,
    };
  }
  return null;
}

function formatIssueTitle(issueNumber: number | null, rawTitle: string): string {
  const cleaned = singleLine(rawTitle);
  if (issueNumber === null) return truncateText(cleaned, TITLE_CHAR_LIMIT);
  const stripped = cleaned.replace(new RegExp(`^#${issueNumber}\\s*`), '').trim();
  return truncateText(stripped ? `#${issueNumber} ${stripped}` : `#${issueNumber}`, TITLE_CHAR_LIMIT);
}

function extractIssueNumberFromUrl(sourceUrl: string | null): number | null {
  if (!sourceUrl) return null;
  const match = /\/issues\/(\d+)\b/i.exec(sourceUrl);
  return match ? Number(match[1]) : null;
}

function workerSummaryText(card: ProjectTaskCard): string {
  if (card.operational.guidance?.prompt) return sanitizeSummary(card.operational.guidance.prompt);
  if (card.latestActivity) {
    const combined = card.latestActivity.text
      ? `${card.latestActivity.label}: ${card.latestActivity.text}`
      : card.latestActivity.label;
    return sanitizeSummary(combined);
  }
  if (card.waitingReason) return sanitizeSummary(card.waitingReason);
  if (card.nextReminder?.text) return sanitizeSummary(card.nextReminder.text);
  return '';
}

function pickRepresentativeWorker(
  bt: BusinessTaskCard,
  tasksById: ReadonlyMap<string, ProjectTaskCard>,
): ProjectTaskCard | null {
  const cards = bt.workers
    .map(worker => tasksById.get(worker.id))
    .filter((card): card is ProjectTaskCard => card !== undefined);
  if (cards.length === 0) return null;

  if (bt.rollup.status === 'attention' || bt.rollup.status === 'failed') {
    const urgent = cards
      .filter(card => card.operational.status === 'attention' || card.operational.status === 'failed')
      .sort((a, b) => {
        if (a.operational.status !== b.operational.status) {
          return a.operational.status === 'attention' ? -1 : 1;
        }
        return a.updatedAt - b.updatedAt || a.id.localeCompare(b.id);
      });
    if (urgent[0]) return urgent[0];
  }

  if (bt.rollup.status === 'running') {
    const running = cards
      .filter(card => card.operational.status === 'running')
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    if (running[0]) return running[0];
  }

  const withReminder = cards
    .filter(card => card.nextReminder !== null)
    .sort((a, b) => a.nextReminder!.dueAt - b.nextReminder!.dueAt);
  if (withReminder[0]) return withReminder[0];

  return cards.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))[0] ?? null;
}

function decisionSummaryText(decision: DecisionInterrupt, fallbackTitle?: string): string {
  const headline = projectDecisionHeadline(decision);
  const sameTitle = fallbackTitle !== undefined && singleLine(fallbackTitle) === singleLine(decision.title);
  const raw = sameTitle || singleLine(decision.title) === singleLine(headline)
    ? headline
    : `${decision.title}：${headline}`;
  return sanitizeSummary(raw);
}

function businessTaskToItem(
  bt: BusinessTaskCard,
  tasksById: ReadonlyMap<string, ProjectTaskCard>,
  now: number,
  openDecision: DecisionInterrupt | null = null,
): StatusSurfaceItem {
  const rep = pickRepresentativeWorker(bt, tasksById);
  const assignedCards = bt.workers
    .map(worker => tasksById.get(worker.id))
    .filter((card): card is ProjectTaskCard => card !== undefined);
  const interruptCard = rep?.interruptCards[0]
    ?? assignedCards.flatMap(card => card.interruptCards)[0]
    ?? null;
  const workerChatId = rep?.chatId ?? assignedCards.find(card => card.chatId && FEISHU_CHAT_ID_RE.test(card.chatId))?.chatId ?? null;
  const sourceUrl = bt.source.kind === 'issue' ? bt.source.url : (rep?.sourceUrl ?? null);
  const issueNumber = bt.source.kind === 'issue' ? bt.source.number : extractIssueNumberFromUrl(sourceUrl);
  const rawTitle = bt.display?.shortTitle ?? bt.title;
  const title = formatIssueTitle(issueNumber, rawTitle);

  if (openDecision) {
    return {
      key: `business:${bt.id}`,
      title,
      subLabel: decisionStageLabel(openDecision),
      tier: 'urgent',
      statusKind: 'attention',
      actionKind: 'decision',
      isCoordinator: false,
      elapsedText: `${openDecision.kind === 'question' ? '待答复' : '待拍板'} ${formatDuration(now - openDecision.createdAt)}`,
      summary: decisionSummaryText(openDecision, rawTitle),
      link: resolveLink({ workerChatId, sourceUrl }),
      sortTimestamp: openDecision.createdAt,
    };
  }

  const rollupStatus = bt.rollup.status;
  if (rollupStatus === 'attention' || rollupStatus === 'failed') {
    const since = rep?.updatedAt ?? bt.updatedAt;
    return {
      key: `business:${bt.id}`,
      title,
      subLabel: bt.rollup.subLabel,
      tier: 'urgent',
      statusKind: rollupStatus,
      actionKind: rep?.operational.guidance?.kind ?? (rollupStatus === 'failed' ? 'failed' : 'unsupported'),
      isCoordinator: false,
      elapsedText: `${rollupStatus === 'failed' ? '异常' : '阻塞'} ${formatDuration(now - since)}`,
      summary: rep ? workerSummaryText(rep) : sanitizeSummary(bt.rollup.note || bt.lifecycle.summary),
      link: resolveLink({
        interruptChatId: interruptCard?.chatId ?? null,
        workerChatId,
        sourceUrl,
      }),
      sortTimestamp: since,
    };
  }

  if (rollupStatus === 'running') {
    const since = rep?.updatedAt ?? bt.updatedAt;
    return {
      key: `business:${bt.id}`,
      title,
      subLabel: bt.rollup.subLabel,
      tier: 'active',
      statusKind: 'running',
      actionKind: null,
      isCoordinator: false,
      elapsedText: `运行 ${formatDuration(now - since)}`,
      summary: rep ? workerSummaryText(rep) : sanitizeSummary(bt.rollup.note || bt.lifecycle.summary),
      link: resolveLink({ workerChatId, sourceUrl }),
      sortTimestamp: bt.updatedAt,
    };
  }

  const reminder = rep?.nextReminder ?? assignedCards.map(card => card.nextReminder).find(Boolean) ?? null;
  const isCloseout = bt.rollup.subLabel === '待验收归档';
  const isDispatch = bt.rollup.subLabel === '待派发' || bt.rollup.subLabel === '待重新派发';
  const isStageHandoffOrDispatched = bt.rollup.subLabel === '阶段性收口' || bt.rollup.subLabel === '合批交付中';
  const statusKind: StatusSurfaceItem['statusKind'] = isCloseout
    ? 'pending_closeout'
    : reminder
      ? 'scheduled'
      : isDispatch
        ? 'pending_dispatch'
        : 'waiting';
  const elapsedText = statusKind === 'scheduled' && reminder
    ? `将于 ${formatClockHHmm(reminder.dueAt)}`
    : `${isCloseout ? '完工' : '等待'} ${formatDuration(now - bt.updatedAt)}`;
  const sortTimestamp = statusKind === 'scheduled' && reminder ? reminder.dueAt : bt.updatedAt;
  const summary = rep && !isCloseout && !isDispatch && !isStageHandoffOrDispatched
    ? workerSummaryText(rep)
    : sanitizeSummary(bt.rollup.note || bt.lifecycle.summary);

  return {
    key: `business:${bt.id}`,
    title,
    subLabel: bt.rollup.subLabel,
    tier: 'pending',
    statusKind,
    actionKind: null,
    isCoordinator: false,
    elapsedText,
    summary,
    link: resolveLink({ workerChatId, sourceUrl }),
    sortTimestamp,
  };
}

function workerCardToItem(card: ProjectTaskCard, now: number): StatusSurfaceItem {
  const refIssueNum = card.display?.refKey?.startsWith('#')
    ? Number(card.display.refKey.slice(1))
    : extractIssueNumberFromUrl(card.sourceUrl);
  const issueNumber = refIssueNum !== null && Number.isFinite(refIssueNum) ? refIssueNum : null;
  const title = formatIssueTitle(issueNumber, card.display?.shortTitle ?? card.title);
  const link = resolveLink({
    interruptChatId: card.interruptCards[0]?.chatId ?? null,
    workerChatId: card.chatId,
    sourceUrl: card.sourceUrl,
  });

  if (card.operational.status === 'attention' || card.operational.status === 'failed') {
    return {
      key: `worker:${card.id}`,
      title,
      subLabel: card.operational.subLabel,
      tier: 'urgent',
      statusKind: card.operational.status,
      actionKind: card.operational.guidance?.kind ?? (card.operational.status === 'failed' ? 'failed' : 'unsupported'),
      isCoordinator: false,
      elapsedText: `${card.operational.status === 'failed' ? '异常' : '阻塞'} ${formatDuration(now - card.updatedAt)}`,
      summary: workerSummaryText(card),
      link,
      sortTimestamp: card.updatedAt,
    };
  }

  if (card.operational.status === 'running') {
    return {
      key: `worker:${card.id}`,
      title,
      subLabel: card.operational.subLabel,
      tier: 'active',
      statusKind: 'running',
      actionKind: null,
      isCoordinator: false,
      elapsedText: `运行 ${formatDuration(now - card.updatedAt)}`,
      summary: workerSummaryText(card),
      link,
      sortTimestamp: card.updatedAt,
    };
  }

  const statusKind: StatusSurfaceItem['statusKind'] = card.nextReminder
    ? 'scheduled'
    : card.status === 'pending'
      ? 'pending_dispatch'
      : 'waiting';
  return {
    key: `worker:${card.id}`,
    title,
    subLabel: card.operational.subLabel,
    tier: 'pending',
    statusKind,
    actionKind: null,
    isCoordinator: false,
    elapsedText: statusKind === 'scheduled' && card.nextReminder
      ? `将于 ${formatClockHHmm(card.nextReminder.dueAt)}`
      : `等待 ${formatDuration(now - card.updatedAt)}`,
    summary: workerSummaryText(card),
    link,
    sortTimestamp: statusKind === 'scheduled' && card.nextReminder ? card.nextReminder.dueAt : card.updatedAt,
  };
}

function coordinatorToItem(coordinator: ProjectTaskCard, now: number): StatusSurfaceItem | null {
  if (coordinator.operational.status === 'attention' || coordinator.operational.status === 'failed') {
    return {
      key: `coordinator:${coordinator.id}`,
      title: '项目协调者',
      subLabel: coordinator.operational.subLabel,
      tier: 'urgent',
      statusKind: coordinator.operational.status,
      actionKind: coordinator.operational.guidance?.kind ?? (coordinator.operational.status === 'failed' ? 'failed' : 'unsupported'),
      isCoordinator: true,
      elapsedText: `${coordinator.operational.status === 'failed' ? '异常' : '阻塞'} ${formatDuration(now - coordinator.updatedAt)}`,
      summary: workerSummaryText(coordinator),
      link: resolveLink({
        interruptChatId: coordinator.interruptCards[0]?.chatId ?? null,
        sourceUrl: null,
      }),
      sortTimestamp: coordinator.updatedAt,
    };
  }

  if (coordinator.operational.status === 'running') {
    return {
      key: `coordinator:${coordinator.id}`,
      title: '项目协调者',
      subLabel: coordinator.operational.subLabel,
      tier: 'active',
      statusKind: 'running',
      actionKind: null,
      isCoordinator: true,
      elapsedText: `运行 ${formatDuration(now - coordinator.updatedAt)}`,
      summary: workerSummaryText(coordinator) || '正在统筹协调项目任务',
      link: null,
      sortTimestamp: coordinator.updatedAt,
    };
  }

  if (coordinator.nextReminder) {
    return {
      key: `coordinator:${coordinator.id}`,
      title: '项目协调者 · 定时自我唤醒',
      subLabel: coordinator.operational.subLabel,
      tier: 'pending',
      statusKind: 'scheduled',
      actionKind: null,
      isCoordinator: true,
      elapsedText: `将于 ${formatClockHHmm(coordinator.nextReminder.dueAt)}`,
      summary: sanitizeSummary(coordinator.nextReminder.text),
      link: null,
      sortTimestamp: coordinator.nextReminder.dueAt,
    };
  }

  return null;
}

function compareUrgent(a: StatusSurfaceItem, b: StatusSurfaceItem): number {
  if (a.statusKind !== b.statusKind) return a.statusKind === 'attention' ? -1 : 1;
  if (a.isCoordinator !== b.isCoordinator) return a.isCoordinator ? -1 : 1;
  return a.sortTimestamp - b.sortTimestamp || a.key.localeCompare(b.key);
}

function compareActive(a: StatusSurfaceItem, b: StatusSurfaceItem): number {
  return b.sortTimestamp - a.sortTimestamp || a.key.localeCompare(b.key);
}

function pendingPriority(kind: StatusSurfaceItem['statusKind']): number {
  if (kind === 'pending_closeout') return 0;
  if (kind === 'scheduled') return 1;
  return 2;
}

function comparePending(a: StatusSurfaceItem, b: StatusSurfaceItem): number {
  const rankDiff = pendingPriority(a.statusKind) - pendingPriority(b.statusKind);
  if (rankDiff !== 0) return rankDiff;
  if (a.statusKind === 'scheduled' && b.statusKind === 'scheduled') {
    return a.sortTimestamp - b.sortTimestamp || a.key.localeCompare(b.key);
  }
  return b.sortTimestamp - a.sortTimestamp || a.key.localeCompare(b.key);
}

function computeSemanticDigest(payload: {
  projectId: string;
  projectName: string;
  tier: StatusSurfaceTier;
  urgent: readonly StatusSurfaceItem[];
  active: readonly StatusSurfaceItem[];
  pending: readonly StatusSurfaceItem[];
  overflowCount: number;
  totalOpenCount: number;
  summaryLine: string;
}): string {
  const stripClockFields = (item: StatusSurfaceItem) => ({
    key: item.key,
    title: item.title,
    subLabel: item.subLabel,
    tier: item.tier,
    statusKind: item.statusKind,
    actionKind: item.actionKind,
    isCoordinator: item.isCoordinator,
    summary: item.summary,
    link: item.link,
  });
  return createHash('sha256').update(JSON.stringify({
    projectId: payload.projectId,
    projectName: payload.projectName,
    tier: payload.tier,
    urgent: payload.urgent.map(stripClockFields),
    active: payload.active.map(stripClockFields),
    pending: payload.pending.map(stripClockFields),
    overflowCount: payload.overflowCount,
    totalOpenCount: payload.totalOpenCount,
    summaryLine: payload.summaryLine,
  })).digest('hex');
}

function decisionToItem(decision: DecisionInterrupt, now: number): StatusSurfaceItem {
  return {
    key: `decision:${decision.id}`,
    title: truncateText(decision.title, TITLE_CHAR_LIMIT),
    subLabel: decisionStageLabel(decision),
    tier: 'urgent',
    statusKind: 'attention',
    actionKind: 'decision',
    isCoordinator: false,
    elapsedText: `${decision.kind === 'question' ? '待答复' : '待拍板'} ${formatDuration(now - decision.createdAt)}`,
    summary: sanitizeSummary(projectDecisionHeadline(decision)),
    link: null,
    sortTimestamp: decision.createdAt,
  };
}

export function buildProjectStatusSurfaceModel(
  overview: DashboardOverview,
  projectId: string,
  now = Date.now(),
  openDecisions: readonly DecisionInterrupt[] = [],
): ProjectStatusSurfaceModel | null {
  const project = overview.projects.find(item => item.id === projectId);
  if (!project) return null;

  const tasksById = new Map(project.tasks.map(task => [task.id, task]));
  const items: StatusSurfaceItem[] = [];
  const openDecisionByTaskId = new Map<string, DecisionInterrupt>();
  for (const decision of openDecisions) {
    if (decision.projectId === projectId && decision.status === 'open') {
      openDecisionByTaskId.set(decision.businessTaskId, decision);
    }
  }
  const coveredDecisionIds = new Set<string>();

  for (const bt of overview.businessTasks) {
    if (bt.projectId !== projectId || bt.lifecycle.kind !== 'active') continue;
    const matchedDecision = openDecisionByTaskId.get(bt.id)
      ?? (bt.openDecision && bt.openDecision.status === 'open' ? bt.openDecision : null);
    if (matchedDecision) coveredDecisionIds.add(matchedDecision.id);
    items.push(businessTaskToItem(bt, tasksById, now, matchedDecision));
  }

  for (const decision of openDecisions) {
    if (decision.projectId !== projectId || decision.status !== 'open') continue;
    if (coveredDecisionIds.has(decision.id)) continue;
    items.push(decisionToItem(decision, now));
  }

  for (const worker of overview.unassociatedWorkers) {
    if (worker.projectId !== projectId || worker.lifecycle.kind === 'completed') continue;
    items.push(workerCardToItem(worker, now));
  }

  const coordinator = tasksById.get(project.coordinatorTaskId);
  if (coordinator) {
    const coordItem = coordinatorToItem(coordinator, now);
    if (coordItem) items.push(coordItem);
  }

  const allUrgent = items.filter(item => item.tier === 'urgent').sort(compareUrgent);
  const allActive = items.filter(item => item.tier === 'active').sort(compareActive);
  const allPending = items.filter(item => item.tier === 'pending').sort(comparePending);

  const totalUrgentCount = allUrgent.length;
  const totalActiveCount = allActive.length;
  const totalPendingCount = allPending.length;
  const totalOpenCount = totalUrgentCount + totalActiveCount + totalPendingCount;

  const urgent = allUrgent.slice(0, URGENT_CAP);
  const active = allActive.slice(0, ACTIVE_CAP);
  const pending = allPending.slice(0, PENDING_CAP);

  while (urgent.length + active.length + pending.length > TOTAL_DISPLAY_CAP) {
    if (pending.length > 0) pending.pop();
    else if (active.length > 0) active.pop();
    else urgent.pop();
  }

  const displayedCount = urgent.length + active.length + pending.length;
  const overflowCount = totalOpenCount - displayedCount;

  const tier: StatusSurfaceTier = totalUrgentCount > 0
    ? 'urgent'
    : totalActiveCount > 0
      ? 'active'
      : totalPendingCount > 0
        ? 'pending'
        : 'idle';

  const summaryParts: string[] = [];
  if (totalUrgentCount > 0) summaryParts.push(`需介入 ${totalUrgentCount}`);
  if (totalActiveCount > 0) summaryParts.push(`执行中 ${totalActiveCount}`);
  if (totalPendingCount > 0) summaryParts.push(`待处理 ${totalPendingCount}`);
  const summaryLine = truncateText(
    tier === 'idle'
      ? `${project.name} · 当前无在制工作`
      : `${project.name} · ${summaryParts.join(' · ')}`,
    100,
  );

  const semanticDigest = computeSemanticDigest({
    projectId: project.id,
    projectName: project.name,
    tier,
    urgent,
    active,
    pending,
    overflowCount,
    totalOpenCount,
    summaryLine,
  });

  return {
    projectId: project.id,
    projectName: project.name,
    tier,
    urgent,
    active,
    pending,
    totalUrgentCount,
    totalActiveCount,
    totalPendingCount,
    overflowCount,
    totalOpenCount,
    summaryLine,
    semanticDigest,
  };
}

function selectHeaderTemplate(model: ProjectStatusSurfaceModel): 'red' | 'orange' | 'blue' | 'wathet' | 'green' {
  if (model.tier === 'urgent') {
    const severe = model.urgent.some(
      item => item.statusKind === 'failed'
        || item.actionKind === 'approval'
        || item.actionKind === 'permissions'
        || item.actionKind === 'failed',
    );
    return severe ? 'red' : 'orange';
  }
  if (model.tier === 'active') return 'blue';
  if (model.tier === 'pending') return 'wathet';
  return 'green';
}

function buildTextTags(model: ProjectStatusSurfaceModel): Array<{ tag: 'text_tag'; text: { tag: 'plain_text'; content: string }; color: string }> {
  if (model.tier === 'idle') {
    return [{ tag: 'text_tag', text: { tag: 'plain_text', content: '空闲' }, color: 'green' }];
  }
  const tags: Array<{ tag: 'text_tag'; text: { tag: 'plain_text'; content: string }; color: string }> = [];
  if (model.totalUrgentCount > 0) {
    tags.push({ tag: 'text_tag', text: { tag: 'plain_text', content: `需介入 ${model.totalUrgentCount}` }, color: 'red' });
  }
  if (model.totalActiveCount > 0) {
    tags.push({ tag: 'text_tag', text: { tag: 'plain_text', content: `执行中 ${model.totalActiveCount}` }, color: 'blue' });
  }
  if (model.totalPendingCount > 0) {
    tags.push({ tag: 'text_tag', text: { tag: 'plain_text', content: `待处理 ${model.totalPendingCount}` }, color: 'wathet' });
  }
  return tags.slice(0, 3);
}

function formatItemMarkdown(item: StatusSurfaceItem): string {
  const linkPart = item.link ? ` · [${item.link.label}](${item.link.url})` : '';
  const summaryPart = item.summary ? `\n  ${escapeCardMarkdown(item.summary)}` : '';
  return `- **${escapeCardMarkdown(item.title)}** · \`${item.subLabel.replace(/`/g, "'")}\` (${item.elapsedText})${linkPart}${summaryPart}`;
}

function buildCardPayload(model: ProjectStatusSurfaceModel, meta: { syncedAt: number; cardExpiresAt: number }): Record<string, unknown> {
  const remainingDays = Math.max(0, Math.ceil((meta.cardExpiresAt - meta.syncedAt) / DAY_MS));
  const elements: Array<Record<string, unknown>> = [];

  if (model.tier === 'idle') {
    elements.push({
      tag: 'markdown',
      content: '✅ **当前无在制工作** · 所有已接入业务任务均已收口，无待处理审批或定时唤醒',
    });
  } else {
    let hasSection = false;
    if (model.urgent.length > 0) {
      elements.push({
        tag: 'markdown',
        content: `**🔴 需人工介入 / 执行失败 (${model.totalUrgentCount})**\n${model.urgent.map(formatItemMarkdown).join('\n')}`,
      });
      hasSection = true;
    }
    if (model.active.length > 0) {
      if (hasSection) elements.push({ tag: 'hr' });
      elements.push({
        tag: 'markdown',
        content: `**🔵 活跃执行中 (${model.totalActiveCount})**\n${model.active.map(formatItemMarkdown).join('\n')}`,
      });
      hasSection = true;
    }
    if (model.pending.length > 0) {
      if (hasSection) elements.push({ tag: 'hr' });
      const displayedTotal = model.urgent.length + model.active.length + model.pending.length;
      const pendingBody = model.pending.map(formatItemMarkdown).join('\n');
      if (displayedTotal > 4) {
        elements.push({
          tag: 'collapsible_panel',
          expanded: false,
          header: {
            title: {
              tag: 'plain_text',
              content: `🟡 待归档 / 定时唤醒 (${model.totalPendingCount})`,
            },
          },
          elements: [
            { tag: 'markdown', content: pendingBody },
          ],
        });
      } else {
        elements.push({
          tag: 'markdown',
          content: `**🟡 待归档 / 定时唤醒 (${model.totalPendingCount})**\n${pendingBody}`,
        });
      }
    }
    if (model.overflowCount > 0) {
      elements.push({
        tag: 'markdown',
        content: `另有 ${model.overflowCount} 项未展示，请前往控制台查看完整列表`,
      });
    }
  }

  elements.push({ tag: 'hr' });
  elements.push({
    tag: 'markdown',
    content: `<font color='grey'>最后同步 ${formatClockHHmmss(meta.syncedAt)} · 控制面只读投影 (0 Token) · 卡有效期剩余 ${remainingDays} 天</font>`,
  });

  return {
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: model.summaryLine,
      },
    },
    header: {
      title: {
        tag: 'plain_text',
        content: `${truncateText(model.projectName, 40)} · 实时任务看板`,
      },
      template: selectHeaderTemplate(model),
      text_tag_list: buildTextTags(model),
    },
    body: {
      elements,
    },
  };
}

export function renderStatusCardJson(
  model: ProjectStatusSurfaceModel,
  meta: { syncedAt: number; cardExpiresAt: number },
): string {
  const urgent = [...model.urgent];
  const active = [...model.active];
  const pending = [...model.pending];
  let overflowCount = model.overflowCount;

  while (true) {
    const candidate: ProjectStatusSurfaceModel = {
      ...model,
      urgent,
      active,
      pending,
      overflowCount,
    };
    const json = JSON.stringify(buildCardPayload(candidate, meta));
    if (Buffer.byteLength(json, 'utf8') <= CARD_JSON_BYTE_LIMIT) return json;
    if (pending.length > 0) {
      pending.pop();
      overflowCount++;
    } else if (active.length > 0) {
      active.pop();
      overflowCount++;
    } else if (urgent.length > 0) {
      urgent.pop();
      overflowCount++;
    } else {
      const minimal: ProjectStatusSurfaceModel = {
        ...candidate,
        projectName: truncateText(model.projectName, 24),
        summaryLine: truncateText(model.summaryLine, 48),
      };
      return JSON.stringify(buildCardPayload(minimal, meta));
    }
  }
}

export function renderArchivedStatusCardJson(projectName: string, rotatedAt: number): string {
  return JSON.stringify({
    schema: '2.0',
    config: {
      update_multi: true,
      width_mode: 'fill',
      summary: {
        content: truncateText(`${projectName} · 看板已自动续期`, 100),
      },
    },
    header: {
      title: {
        tag: 'plain_text',
        content: `${truncateText(projectName, 40)} · 历史状态看板`,
      },
      template: 'grey',
    },
    body: {
      elements: [
        {
          tag: 'markdown',
          content: `该状态看板已于 ${formatClockHHmmss(rotatedAt)} 自动轮换归档。请查看群顶部最新置顶状态卡。`,
        },
      ],
    },
  });
}
