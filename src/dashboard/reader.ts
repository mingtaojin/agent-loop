import { LiveExecution, type ExecutionObservation } from './live-execution.js';
import {
  buildDeliveryAudit,
  buildDeliveryAuditFromData,
  classifyInboxDelivery,
  classifyOutboxDelivery,
  cleanSummarySentence,
  deriveActorOperational,
  deriveActorPlanView,
  deriveActorSupervisory,
  deriveBusinessRollup,
  deriveBusinessSupervisoryState,
  deriveDecisionSummary,
  resolveStructuredActorTitle,
  RETIRED_BINDING_ERROR_LIST,
  SUPERVISORY_STATUS_META,
  type ActorOperationalView,
  type ActorPlanView,
  type BusinessRollupView,
  type DecisionSummary,
  type DeliveryAuditSummary,
  type InboxDisposition,
  type InterruptCardSummary,
  type NextReminderSummary,
  type OutboxDisposition,
  type SupervisoryStateView,
  type SupervisoryStatus,
} from './view-model.js';
import {
  businessTaskWaitingCategorySchema,
  closureOutcomeLabel,
  declaredStatusLabel,
  externalWatchRefInputSchema,
  matchesProjectIssue,
  presentTaskSource,
  resolveProjectNodePool,
  waitingCategoryLabel,
  type BusinessTask,
  type BusinessTaskClosureOutcome,
  type BusinessTaskDeclaredStatus,
  type BusinessTaskDerivedSubStatus,
  type BusinessTaskWaitingCategory,
  type Deliverable,
  type ExternalWatchView,
  type PendingRequest,
  type ProjectConfig,
  type ProjectDecision,
  type ProjectRecord,
  type ProjectState,
  type Source,
  type Task,
  type TaskCompletionLedger,
  type WatchRemoteState,
  type WatchSyncStatus,
  type WatchTargetKind,
  type WatchdogStallState,
  type WatchdogStatusSource,
  type WorkerAssignmentStatus,
  type WorkerCompletionOutcome,
  type WorkerSignalSnapshot,
  type WorkerSlotPoolSnapshot,
  type WorkerSlotQueuedInfo,
  type WorkerSlotStatusSource,
} from '../domain.js';
import { extractHostToolMirrorName } from '../tools.js';
import {
  allowedReasoningEfforts,
  boundWorkerNode,
  normalizeExecutionNode,
  type ExecutionProfile,
  type ReasoningEffort,
  type WorkerQueuePriority,
} from '../execution.js';
import { parseStoredExecutionPlan, type VisibleExecution } from '../execution-events.js';
import {
  WORKBENCH_APPROVAL_CHAT_ID,
  type ActorDeliveryAlertCounts,
  type ControlPlaneStore,
  type DashboardProjectMeta,
  type DiagnosticEntry,
  type Inbox,
  type NextActorReminder,
  type Outbox,
  type ProjectIssueRef,
} from '../storage/index.js';

export const visibleTextLimit = 32_768;

export function boundedDashboardText(value: string): string {
  return value.length <= visibleTextLimit ? value : value.slice(0, visibleTextLimit) + '\n…';
}

export interface DashboardExecutionEvent {
  key: string;
  seq: number;
  taskId: string;
  threadId: string;
  turnId: string | null;
  itemId: string | null;
  kind: Exclude<VisibleExecution['kind'], 'tool_output'>;
  type: DashboardEventType;
  label: string;
  text: string;
  createdAt: number | null;
}

export const dashboardEventTypes = ['INPUT', 'PHASE', 'NARRATIVE', 'TOOL_CALL', 'WAITING', 'BLOCKER', 'OUTPUT', 'EVIDENCE', 'RETRY'] as const;
export type DashboardEventType = typeof dashboardEventTypes[number];

export interface DashboardTimelineEntry {
  id: string;
  seq: number;
  taskId: string;
  threadId: string | null;
  turnId: string | null;
  itemId: string | null;
  type: DashboardEventType;
  label: string;
  text: string;
  createdAt: number | null;
  phase: string | null;
}

export type DashboardWorkSummary =
  | { kind: 'event'; event: DashboardExecutionEvent }
  | { kind: 'waiting'; text: string; createdAt: null }
  | { kind: 'no-record' };

export interface PendingRequestSummary {
  id: string;
  kind: PendingRequest['kind'];
  prompt: string;
  threadId: string;
  turnId: string;
  connectionEpoch: string;
  isBlocking: boolean;
}

export type DashboardMessageKind = 'user_input' | 'agent_message' | 'source_event' | 'group_output';
export type DashboardMessageChannel = 'dashboard' | 'feishu' | 'agent' | 'source';

export interface DashboardMessageAttachment {
  name: string;
  kind: 'image' | 'file';
}

export interface DashboardMessageItem {
  id: string;
  seq: number;
  direction: 'in' | 'out';
  kind: DashboardMessageKind;
  outboxKind?: Outbox['kind'];
  channel: DashboardMessageChannel;
  disposition: InboxDisposition | OutboxDisposition;
  fromActorId: string | null;
  fromActorTitle: string | null;
  toActorId: string | null;
  toActorTitle: string | null;
  status: string;
  error: string | null;
  createdAt: number;
  text: string;
  attachments?: DashboardMessageAttachment[];
}

export interface DashboardHistoryPageInfo {
  hasMore: boolean;
  nextCursor: string | null;
  limit: number;
  returnedCount: number;
}

export interface DashboardTaskHistoryPage {
  messages: DashboardMessageItem[];
  timeline: DashboardTimelineEntry[];
  pageInfo: DashboardHistoryPageInfo;
}

export interface DashboardBusinessHistoryPage {
  timeline: BusinessTimelineEntry[];
  pageInfo: DashboardHistoryPageInfo;
}

export type BusinessTimelineKind = 'lifecycle' | 'agent_message' | 'user_input' | 'execution' | 'gate';

export interface BusinessTimelineEntry {
  id: string;
  kind: BusinessTimelineKind;
  actorId: string;
  actorTitle: string;
  actorRole: 'coordinator' | 'worker' | null;
  type: DashboardEventType;
  eventKind: string;
  label: string;
  text: string;
  turnId: string | null;
  createdAt: number | null;
  seq: number;
  meta?: {
    fromActorId?: string | null;
    fromActorTitle?: string | null;
    toActorId?: string | null;
    toActorTitle?: string | null;
    status?: string;
    disposition?: string;
    requestId?: string;
    requestKind?: string;
    connectionEpoch?: string;
    threadId?: string | null;
    channel?: DashboardMessageChannel;
  };
}

export interface SupervisoryMilestone {
  id: string;
  kind: 'lifecycle' | 'decision' | 'delivery';
  badge: string;
  tone: 'calm' | 'warn' | 'err' | 'info' | 'ok';
  actorId: string | null;
  actorTitle: string | null;
  text: string;
  deliverables?: Deliverable[];
  createdAt: number;
}

export type SupervisoryInlineAction =
  | {
    kind: 'decision';
    decisionId: string;
    projectId: string;
    businessTaskId: string | null;
    coordinatorTaskId: string;
    title: string;
    summary: string;
    options: ProjectDecision['options'];
    createdAt: number;
    feishuBound: boolean;
  }
  | {
    kind: 'native_approval';
    actorId: string;
    actorTitle: string;
    requestId: string;
    requestKind: PendingRequest['kind'];
    prompt: string;
    threadId: string;
    turnId: string;
    connectionEpoch: string;
    expiresAt: number | null;
    channelMode: 'workbench' | 'feishu_card';
    chatId: string | null;
    observedAt: number;
  }
  | {
    kind: 'native_question';
    actorId: string;
    actorTitle: string;
    requestId: string;
    prompt: string;
    threadId: string;
    turnId: string;
    connectionEpoch: string;
    observedAt: number;
  }
  | {
    kind: 'incident';
    subKind: 'uncertain_barrier' | 'failed' | 'paused' | 'watchdog_interrupted' | 'watchdog_hard_stall' | 'watchdog_warn_stall';
    actorId: string;
    actorTitle: string;
    coordinatorTaskId: string | null;
    projectId: string | null;
    businessTaskId: string | null;
    status: Task['status'];
    executionStatus: Task['executionStatus'];
    barrierCount: number;
    recoveryAttempts: number;
    detail: string;
    stuckTool: WatchdogStallState['stuckTool'];
    currentStepTitle: string | null;
    sinceAt: number;
  };

export interface DashboardWatchSummary {
  ref: string;
  shortLabel: string;
  repository: string;
  number: number;
  kind: WatchTargetKind;
  syncStatus: WatchSyncStatus;
  remoteState: WatchRemoteState | null;
  stateLabel: string;
  tone: 'info' | 'ok' | 'warn' | 'err' | 'calm';
  url: string;
  title: string;
  lastSyncedAt: number | null;
  lastError: string | null;
}

const WATCH_REMOTE_STATE_DISPLAY: Readonly<Record<WatchRemoteState, { stateLabel: string; tone: DashboardWatchSummary['tone'] }>> = {
  merged: { stateLabel: '已合并', tone: 'ok' },
  closed: { stateLabel: '已关闭', tone: 'ok' },
  draft: { stateLabel: '草稿', tone: 'calm' },
  open: { stateLabel: '开启', tone: 'info' },
};

const WATCH_ERROR_DISPLAY: Readonly<{ stateLabel: string; tone: DashboardWatchSummary['tone'] }> = {
  stateLabel: '同步异常',
  tone: 'err',
};

const WATCH_PENDING_DISPLAY: Readonly<{ stateLabel: string; tone: DashboardWatchSummary['tone'] }> = {
  stateLabel: '待同步',
  tone: 'warn',
};

export function summarizeExternalWatch(watch: ExternalWatchView): DashboardWatchSummary {
  const repoShort = watch.repository.split('/').pop() || watch.repository;
  const display = watch.syncStatus === 'error'
    ? WATCH_ERROR_DISPLAY
    : (watch.remoteState ? WATCH_REMOTE_STATE_DISPLAY[watch.remoteState] : WATCH_PENDING_DISPLAY);
  return {
    ref: watch.ref,
    shortLabel: `${repoShort}#${watch.number}`,
    repository: watch.repository,
    number: watch.number,
    kind: watch.kind,
    syncStatus: watch.syncStatus,
    remoteState: watch.remoteState,
    stateLabel: display.stateLabel,
    tone: display.tone,
    url: watch.url,
    title: watch.title,
    lastSyncedAt: watch.lastSyncedAt,
    lastError: watch.lastError,
  };
}

export interface SupervisoryWorkItem {
  id: string;
  kind: 'business_task' | 'standalone_worker' | 'coordinator_item';
  projectId: string | null;
  projectName: string | null;
  businessTaskId: string | null;
  actorId: string;
  coordinatorTaskId: string | null;
  title: string;
  sourceLabel: string;
  sourceUrl: string | null;
  version: number | null;
  supervisory: SupervisoryStateView;
  decisionSummary: DecisionSummary;
  node: string | null;
  backend: string | null;
  model: string | null;
  placementStatus?: 'bound' | 'unbound';
  candidateNodes?: string[];
  queuePriority?: WorkerQueuePriority;
  planProgress: { completed: number; total: number; currentStepTitle: string | null; stalled: boolean } | null;
  workersCount: number;
  activeWorkerCount: number;
  idleActiveWorkerCount: number;
  declaredStatus: BusinessTaskDeclaredStatus | null;
  derivedSubStatus: BusinessTaskDerivedSubStatus | null;
  waitingCategory: BusinessTaskWaitingCategory | null;
  waitingSummary: string | null;
  waitingReason: string | null;
  unsatisfiedDependencyCount: number;
  activeDependencyTitles: string[];
  watches: DashboardWatchSummary[];
  openDecisionCount: number;
  updatedAt: number;
  inlineAction: SupervisoryInlineAction | null;
}

export interface CoordinatorHealthSummary {
  projectId: string;
  projectName: string;
  coordinatorTaskId: string;
  title: string;
  chatId: string | null;
  feishuBound: boolean;
  sessionGeneration: number;
  sessionTurnCount: number;
  supervisory: SupervisoryStateView;
  decisionSummary: DecisionSummary;
  openDecisionCount: number;
  pendingApprovalCount: number;
  triageIssueCount: number;
  activeRuleCount: number;
  activeNoteCount: number;
  updatedAt: number;
}

export interface WorkbenchReceiptItem {
  id: string;
  kind: 'decision' | 'approval' | 'lifecycle' | 'message';
  actorId: string;
  actorTitle: string | null;
  title: string;
  stageStatus: string;
  stageLabel: string;
  tone: 'pending' | 'confirmed' | 'error';
  error: string | null;
  mirrorStatus: string | null;
  mirrorLabel: string | null;
  mirrorError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface SupervisoryOverview {
  counts: Record<SupervisoryStatus, number>;
  items: SupervisoryWorkItem[];
  coordinators: CoordinatorHealthSummary[];
  workerSlots: WorkerSlotPoolSnapshot;
  recentReceipts: WorkbenchReceiptItem[];
}

export interface DirectChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number | null;
  channel?: 'dashboard' | 'feishu' | 'other';
  status?: string;
}

export interface DashboardBusinessTaskDetail {
  businessTask: BusinessTaskCard;
  coordinator: ProjectTaskCard | null;
  workers: ProjectTaskCard[];
  decisions: ProjectDecision[];
  milestones: SupervisoryMilestone[];
  directChats: Record<string, DirectChatMessage[]>;
  cursor: string;
  deliveryAudit: DeliveryAuditSummary;
  timeline: BusinessTimelineEntry[];
  pageInfo?: DashboardHistoryPageInfo;
}

export interface ProjectTaskCard {
  id: string;
  projectId: string | null;
  role: 'coordinator' | 'worker' | null;
  title: string;
  displayTitle: string;
  sourceLabel: string;
  sourceKind: Task['source']['kind'];
  sourceUrl: string | null;
  repository: string | null;
  issueId: string | null;
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  reason: string | null;
  lifecycle: TaskCompletionLedger['lifecycle'];
  workSummary: DashboardWorkSummary;
  threadId: string | null;
  threadBackend: string | null;
  threadNode: string | null;
  turnId: string | null;
  chatId: string | null;
  currentTurn: string | null;
  latestActivity: DashboardExecutionEvent | null;
  waitingReason: string | null;
  requests: { kind: string; prompt: string }[];
  pendingRequests: PendingRequestSummary[];
  uncertainBarrierCount: number;
  failedInputCount: number;
  filteredOutboxCount: number;
  recovery: Task['recovery'];
  createdAt: number;
  updatedAt: number;
  completion: TaskCompletionLedger['lifecycle'];
  completionHistory: TaskCompletionLedger['completionHistory'];
  execution: DashboardExecutionIdentity | null;
  interruptCards: InterruptCardSummary[];
  openDecisions: ProjectDecision[];
  nextReminder: NextReminderSummary | null;
  watchdog: WatchdogStallState | null;
  currentPlan: ActorPlanView | null;
  operational: ActorOperationalView;
  supervisory: SupervisoryStateView;
  decisionSummary: DecisionSummary;
}

export interface DashboardExecutionIdentity {
  backend: string;
  node: string | null;
  model: string;
  reasoningEffort: string;
  allowedEfforts: ReasoningEffort[];
  placementStatus?: 'bound' | 'unbound';
  candidateNodes?: string[];
  queuePriority?: WorkerQueuePriority;
}

export interface ProjectDashboard {
  id: string;
  name: string;
  directory: string;
  coordinatorTaskId: string;
  triageIssueCount: number;
  activeRuleCount: number;
  activeNoteCount: number;
  members: ProjectState['members'];
  tasks: ProjectTaskCard[];
}

export interface DashboardProjectRules {
  projectId: string;
  projectName: string;
  rules: ProjectRecord[];
  counts: {
    activeRules: number;
    activeNotes: number;
    archived: number;
  };
}

export interface DashboardProjectTriageIssues {
  projectId: string;
  projectName: string;
  issues: Source[];
}

export interface BusinessWorkerRow {
  id: string;
  title: string;
  displayTitle: string;
  role: 'worker';
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  formalCompletion: WorkerAssignmentStatus;
  supersededByTaskId?: string | null;
  summary: { kind: DashboardWorkSummary['kind']; source: string; text: string; at: number | null };
  updatedAt: number;
  threadNode?: string | null;
  execution: DashboardExecutionIdentity | null;
  watchdog: WatchdogStallState | null;
  currentPlan: ActorPlanView | null;
  operational: ActorOperationalView;
  supervisory: SupervisoryStateView;
  decisionSummary: DecisionSummary;
}

export interface BusinessTaskDependencyView {
  taskId: BusinessTask['id'];
  title: string;
  declaredStatus: BusinessTaskDeclaredStatus;
  satisfiedAt: number | null;
}

export interface BusinessTaskCard {
  id: BusinessTask['id'];
  projectId: string;
  title: string;
  goal: string;
  source: BusinessTask['source'];
  declaredStatus: BusinessTaskDeclaredStatus;
  derivedSubStatus: BusinessTaskDerivedSubStatus | null;
  waitingCategory: BusinessTaskWaitingCategory | null;
  waitingSummary: string;
  statusNote: string;
  closureOutcome: BusinessTaskClosureOutcome | null;
  summary: string;
  deliverables: Deliverable[];
  issueIds: string[];
  watches: ExternalWatchView[];
  dependencies: BusinessTaskDependencyView[];
  dependents: BusinessTaskDependencyView[];
  idleActiveWorkerCount: number;
  statusUpdatedAt: number;
  statusAuthorTaskId: string;
  version: number;
  owner: { taskId: string; title: string };
  project: Pick<ProjectDashboard, 'id' | 'name' | 'directory'>;
  workers: BusinessWorkerRow[];
  openDecisions: ProjectDecision[];
  counts: {
    taskStatus: Record<Task['status'], number>;
    executionStatus: Record<Task['executionStatus'], number>;
    formalCompletion: Record<WorkerAssignmentStatus, number>;
  };
  rollup: BusinessRollupView;
  supervisory: SupervisoryStateView;
  decisionSummary: DecisionSummary;
  updatedAt: number;
}

export interface DashboardOverview {
  tasks: ProjectTaskCard[];
  projects: ProjectDashboard[];
  businessTasks: BusinessTaskCard[];
  unassociatedWorkers: ProjectTaskCard[];
  decisions: ProjectDecision[];
  supervisory: SupervisoryOverview;
}

const compactText = (value: string) => value.length > 240 ? value.slice(0, 240) + '…' : value;
function businessWorker(task: ProjectTaskCard, supersededByTaskId: string | null = null): BusinessWorkerRow {
  const work = task.workSummary;
  const summary: BusinessWorkerRow['summary'] = work.kind === 'event'
    ? { kind: work.kind, source: '最近可见事件 · ' + work.event.label, text: compactText(work.event.text), at: work.event.createdAt }
    : work.kind === 'waiting'
      ? { kind: work.kind, source: '等待或阻塞原因', text: compactText(work.text), at: null }
      : { kind: work.kind, source: '无可用记录', text: '', at: null };
  const formalCompletion: WorkerAssignmentStatus = task.lifecycle.kind === 'completed'
    ? task.lifecycle.outcome
    : 'active';
  const resolvedSupersededBy = task.lifecycle.kind === 'completed'
    ? (task.lifecycle.supersededByTaskId ?? supersededByTaskId)
    : supersededByTaskId;
  return {
    id: task.id, title: compactText(task.title), displayTitle: task.displayTitle, role: 'worker', status: task.status, executionStatus: task.executionStatus,
    formalCompletion,
    ...(resolvedSupersededBy ? { supersededByTaskId: resolvedSupersededBy } : {}),
    summary, updatedAt: task.updatedAt,
    threadNode: task.threadNode, execution: task.execution, watchdog: task.watchdog, currentPlan: task.currentPlan, operational: task.operational,
    supervisory: task.supervisory, decisionSummary: task.decisionSummary,
  };
}

export interface DashboardTaskDetail {
  threadId: string | null;
  task: ProjectTaskCard | null;
  projectId: string | null;
  inputs: Inbox[];
  outputs: Outbox[];
  messages: DashboardMessageItem[];
  directChat: DirectChatMessage[];
  decisions: ProjectDecision[];
  milestones: SupervisoryMilestone[];
  deliveryAudit: DeliveryAuditSummary;
  cursor: string;
  history: ExecutionObservation['history'];
  events: DashboardExecutionEvent[];
  timeline: DashboardTimelineEntry[];
  diagnostics: DiagnosticEntry[];
  pageInfo?: DashboardHistoryPageInfo;
}

export interface TaskDetailPageOptions {
  limit?: number;
  compact?: boolean;
}

export interface HistoryPageOptions {
  before: string;
  limit?: number;
}

const BUSINESS_TIMELINE_LIMIT = 400;
const DIRECT_CHAT_LIMIT = 40;
const DEFAULT_HISTORY_PAGE_LIMIT = 80;
const MAX_HISTORY_PAGE_LIMIT = 200;
const EXHAUSTED_SOURCE_CURSOR = 0;

function assignDescendingExecutionTimestamps(
  eventsDesc: ReadonlyArray<{ entry: DashboardTimelineEntry }>,
): number[] {
  const timestamps = new Array<number>(eventsDesc.length);
  let inheritedTimestamp = Number.MAX_SAFE_INTEGER;
  for (let i = 0; i < eventsDesc.length; i++) {
    const createdAt = eventsDesc[i]!.entry.createdAt;
    if (createdAt !== null && createdAt !== undefined) inheritedTimestamp = createdAt;
    timestamps[i] = createdAt ?? inheritedTimestamp;
  }
  return timestamps;
}

function finalizeWindowSourceCursor(
  currentCursor: number | null,
  consumedCount: number,
  windowLength: number,
  rawFetchedCount: number,
  fetchCount: number,
): number | null {
  return consumedCount >= windowLength && rawFetchedCount < fetchCount
    ? EXHAUSTED_SOURCE_CURSOR
    : currentCursor;
}

interface ActorHistoryCursor {
  v: 1;
  inSeq?: number | null;
  outSeq?: number | null;
  outboxSeq?: number | null;
  execSeq?: number | null;
  canonicalIndex?: number | null;
}

interface BusinessHistoryCursor {
  v: 1;
  beforeAt: number | null;
  beforeSeq: number;
  beforeId: string;
}

function clampPageLimit(limit: number | undefined, fallback = DEFAULT_HISTORY_PAGE_LIMIT): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.max(1, Math.min(MAX_HISTORY_PAGE_LIMIT, Math.floor(limit)));
}

function encodeCursor(payload: ActorHistoryCursor | BusinessHistoryCursor): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeActorHistoryCursor(raw: string): ActorHistoryCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<ActorHistoryCursor>;
    if (!parsed || parsed.v !== 1) return null;
    const validOptNum = (v: unknown) => v === undefined || v === null || (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0);
    if (!validOptNum(parsed.inSeq) || !validOptNum(parsed.outSeq) || !validOptNum(parsed.outboxSeq) || !validOptNum(parsed.execSeq) || !validOptNum(parsed.canonicalIndex)) {
      return null;
    }
    return {
      v: 1,
      inSeq: parsed.inSeq ?? null,
      outSeq: parsed.outSeq ?? null,
      outboxSeq: parsed.outboxSeq ?? null,
      execSeq: parsed.execSeq ?? null,
      canonicalIndex: parsed.canonicalIndex ?? null,
    };
  } catch {
    return null;
  }
}

export function decodeBusinessHistoryCursor(raw: string): BusinessHistoryCursor | null {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as Partial<BusinessHistoryCursor>;
    if (!parsed || parsed.v !== 1) return null;
    if (parsed.beforeAt !== null && (typeof parsed.beforeAt !== 'number' || !Number.isFinite(parsed.beforeAt))) return null;
    if (typeof parsed.beforeSeq !== 'number' || !Number.isFinite(parsed.beforeSeq)) return null;
    if (typeof parsed.beforeId !== 'string') return null;
    return { v: 1, beforeAt: parsed.beforeAt, beforeSeq: parsed.beforeSeq, beforeId: parsed.beforeId };
  } catch {
    return null;
  }
}

function compactLifecycle(lifecycle: TaskCompletionLedger['lifecycle']): TaskCompletionLedger['lifecycle'] {
  if (lifecycle.kind !== 'completed') return lifecycle;
  return { ...lifecycle, summary: '', deliveryReferences: [], pendingInputIds: [] };
}

function compactOperational(
  op: ActorOperationalView,
  keepGuidance: boolean,
): ActorOperationalView {
  if (!keepGuidance || !op.guidance) {
    return {
      status: op.status,
      subLabel: op.subLabel,
      rank: op.rank,
      guidance: null,
      ...(op.stall ? { stall: op.stall } : {}),
    };
  }
  return {
    status: op.status,
    subLabel: op.subLabel,
    rank: op.rank,
    guidance: {
      ...op.guidance,
      headline: compactText(op.guidance.headline),
      prompt: compactText(op.guidance.prompt),
    },
    ...(op.stall ? { stall: op.stall } : {}),
  };
}

export function toWorkbenchOverview(overview: DashboardOverview): DashboardOverview {
  const isActiveOrAttentionCard = (card: ProjectTaskCard): boolean =>
    card.supervisory.status !== 'archived'
    || card.lifecycle.kind !== 'completed'
    || card.status === 'running'
    || card.executionStatus === 'running'
    || card.pendingRequests.length > 0
    || card.openDecisions.length > 0
    || card.uncertainBarrierCount > 0
    || card.failedInputCount > 0;
  const compactCard = (card: ProjectTaskCard): ProjectTaskCard => {
    const lifecycle = compactLifecycle(card.lifecycle);
    const keepGuidance = card.operational.status === 'attention' || card.operational.status === 'failed';
    return {
      ...card,
      completion: lifecycle,
      lifecycle,
      completionHistory: [],
      workSummary: { kind: 'no-record' },
      latestActivity: null,
      waitingReason: card.waitingReason ? compactText(card.waitingReason) : null,
      reason: card.reason ? compactText(card.reason) : null,
      operational: compactOperational(card.operational, keepGuidance),
    };
  };
  const activeBusinessTasks = overview.businessTasks.filter(biz => biz.declaredStatus !== 'closed');
  const activeBusinessWorkerIds = new Set<string>();
  for (const biz of activeBusinessTasks) {
    for (const worker of biz.workers) activeBusinessWorkerIds.add(worker.id);
  }
  const compactTasks = overview.tasks
    .filter(card => card.role === 'coordinator' || activeBusinessWorkerIds.has(card.id) || isActiveOrAttentionCard(card))
    .map(compactCard);
  const compactById = new Map(compactTasks.map(card => [card.id, card]));
  const compactBusinessTasks = activeBusinessTasks.map(biz => ({
    ...biz,
    workers: biz.workers.map(worker => ({
      ...worker,
      operational: compactOperational(worker.operational, false),
      summary: { kind: 'no-record' as const, source: '', text: '', at: null },
    })),
  }));
  const compactSupervisoryItems = overview.supervisory.items.map(item =>
    item.supervisory.status === 'archived' && item.supervisory.detail && item.supervisory.detail.length > 240
      ? {
          ...item,
          supervisory: {
            ...item.supervisory,
            detail: compactText(item.supervisory.detail),
          },
        }
      : item,
  );
  return {
    tasks: compactTasks,
    projects: overview.projects.map(project => ({
      id: project.id,
      name: project.name,
      directory: project.directory,
      coordinatorTaskId: project.coordinatorTaskId,
      triageIssueCount: project.triageIssueCount,
      activeRuleCount: project.activeRuleCount,
      activeNoteCount: project.activeNoteCount,
      members: [],
      tasks: [],
    })),
    businessTasks: compactBusinessTasks,
    unassociatedWorkers: overview.unassociatedWorkers
      .filter(isActiveOrAttentionCard)
      .map(card => compactById.get(card.id) ?? compactCard(card)),
    decisions: overview.decisions,
    supervisory: {
      ...overview.supervisory,
      items: compactSupervisoryItems,
    },
  };
}

function eventType(event: Pick<VisibleExecution, 'kind' | 'label' | 'text'>): DashboardEventType {
  if (event.kind === 'agent_delta' || event.kind === 'agent_start') return 'NARRATIVE';
  if (event.kind === 'agent_message') return event.label === '最终回答' ? 'OUTPUT' : 'NARRATIVE';
  if (event.kind === 'tool_start' || event.kind === 'tool_end') return 'TOOL_CALL';
  if (event.kind === 'error') return event.label.includes('重试') ? 'RETRY' : 'BLOCKER';
  return 'PHASE';
}

const HOST_TOOL_LABELS: Readonly<Record<string, string>> = {
  project_board: '查阅项目盘面',
  'manage_business_task.create': '创建业务任务',
  'manage_business_task.update': '更新业务任务',
  'manage_business_task.close': '结单归档',
  'manage_business_task.reopen': '重开业务任务',
  'manage_worker.dispatch': '派发执行者',
  'manage_worker.finish': '收口执行者',
  'manage_worker.reopen': '重开执行者',
  'manage_decision.request': '发起待拍板',
  'manage_decision.resolve': '关闭待拍板',
  'manage_project_rule.upsert': '更新规则/备忘',
  'manage_project_rule.archive': '归档规则/备忘',
  send_agent_message: '发送协作消息',
  send_group_message: '发送群消息',
  'manage_reminder.schedule': '设定定时提醒',
  'manage_reminder.cancel': '取消定时提醒',
};

const BOARD_VIEW_LABELS: Readonly<Record<string, string>> = {
  active: '活跃盘面',
  triage_issues: '待分诊 Issue',
  task_detail: '任务详情',
  archived: '已归档任务',
  issues: 'Issue 列表',
  comments: 'Issue 评论',
  messages: '消息回执',
  rules: '规则与备忘',
  my_task: '我的任务',
};

const SOURCE_EVENT_CATEGORY_LABELS: Readonly<Record<string, string>> = {
  github_watch_update: '外部监听状态变更',
  github_watch_comment: '外部监听新评论',
};

function singleLineClip(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.length > maxLength ? `${clean.slice(0, maxLength - 1)}…` : clean;
}

function formatWatchRefArg(raw: unknown): string | null {
  const parsed = externalWatchRefInputSchema.safeParse(raw);
  if (parsed.success) {
    const repoShort = parsed.data.repository.split('/').pop() || parsed.data.repository;
    return `${repoShort}#${parsed.data.number}`;
  }
  const clipped = singleLineClip(raw, 40);
  return clipped || null;
}

function summarizeWatchRefList(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const labels = raw.map(formatWatchRefArg).filter((item): item is string => item !== null);
  if (labels.length === 0) return '';
  return labels.length > 3
    ? `${labels.slice(0, 3).join(', ')} +${labels.length - 3}`
    : labels.join(', ');
}

function appendWatchArgSummaries(parts: string[], source: Record<string, unknown> | null): void {
  if (!source) return;
  const replaceList = summarizeWatchRefList(source.watchRefs);
  if (replaceList !== null) {
    parts.push(replaceList ? `监听：${replaceList}` : '清空监听');
  }
  const addList = summarizeWatchRefList(source.addWatchRefs);
  if (addList) {
    parts.push(`+监听：${addList}`);
  }
  const removeList = summarizeWatchRefList(source.removeWatchRefs);
  if (removeList) {
    parts.push(`-监听：${removeList}`);
  }
}

function formatHostToolTraceEvent(event: VisibleExecution): { label: string; text: string } | null {
  if (!event.itemId?.startsWith('host-tool:')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(event.text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const trace = parsed as Record<string, unknown>;
  const tool = typeof trace.tool === 'string' ? trace.tool : '';
  if (!tool) return null;
  const action = typeof trace.action === 'string' ? trace.action : '';
  const ok = trace.ok !== false;
  const actionKey = action ? `${tool}.${action}` : tool;
  const baseLabel = HOST_TOOL_LABELS[actionKey] ?? HOST_TOOL_LABELS[tool] ?? actionKey;
  const label = `${baseLabel} · ${ok ? '成功' : '失败'}`;

  const args = trace.args && typeof trace.args === 'object' && !Array.isArray(trace.args)
    ? (trace.args as Record<string, unknown>)
    : null;
  const result = trace.result && typeof trace.result === 'object' && !Array.isArray(trace.result)
    ? (trace.result as Record<string, unknown>)
    : null;
  const parts: string[] = [];

  if (tool === 'project_board') {
    const view = typeof args?.view === 'string' ? args.view : (typeof result?.view === 'string' ? result.view : '');
    if (view) parts.push(`视图：${BOARD_VIEW_LABELS[view] ?? view}`);
    const query = singleLineClip(args?.query, 60);
    if (query) parts.push(`检索：${query}`);
    const bizId = singleLineClip(args?.businessTaskId, 48);
    if (bizId) parts.push(bizId);
  } else if (tool === 'manage_business_task') {
    const btObj = result?.businessTask && typeof result.businessTask === 'object' && !Array.isArray(result.businessTask)
      ? (result.businessTask as Record<string, unknown>)
      : null;
    const title = singleLineClip(args?.title ?? btObj?.title, 80);
    if (title) parts.push(`「${title}」`);
    const status = typeof args?.status === 'string' ? args.status : (typeof btObj?.declaredStatus === 'string' ? btObj.declaredStatus : '');
    const rawWaitCat = typeof args?.waitingCategory === 'string'
      ? args.waitingCategory
      : (typeof btObj?.waitingCategory === 'string' ? btObj.waitingCategory : '');
    const parsedWaitCat = businessTaskWaitingCategorySchema.safeParse(rawWaitCat);
    if (action === 'close' && typeof args?.outcome === 'string') {
      const outcomeLabel = args.outcome === 'delivered' || args.outcome === 'handed_off' || args.outcome === 'not_needed' || args.outcome === 'abandoned'
        ? closureOutcomeLabel(args.outcome)
        : args.outcome;
      parts.push(`结果：${outcomeLabel}`);
    } else if (status === 'waiting' && parsedWaitCat.success) {
      parts.push(`状态：${waitingCategoryLabel(parsedWaitCat.data)}`);
    } else if (status && (status === 'open' || status === 'waiting' || status === 'blocked' || status === 'closed')) {
      parts.push(`状态：${declaredStatusLabel(status)}`);
    }
    const note = singleLineClip(args?.waitingSummary ?? args?.statusNote ?? args?.summary, 120);
    if (note) parts.push(note);
    appendWatchArgSummaries(parts, args);
  } else if (tool === 'manage_worker') {
    const title = singleLineClip(args?.title, 80);
    if (title) parts.push(`「${title}」`);
    if (typeof args?.outcome === 'string') {
      parts.push(args.outcome === 'delivered' ? '已交付' : args.outcome === 'terminated' ? '已终止' : args.outcome);
    }
    const summary = singleLineClip(args?.summary ?? args?.reason, 120);
    if (summary) parts.push(summary);
    const taskUpdate = args?.taskUpdate && typeof args.taskUpdate === 'object' && !Array.isArray(args.taskUpdate)
      ? (args.taskUpdate as Record<string, unknown>)
      : null;
    const newTask = args?.newTask && typeof args.newTask === 'object' && !Array.isArray(args.newTask)
      ? (args.newTask as Record<string, unknown>)
      : null;
    appendWatchArgSummaries(parts, taskUpdate ?? newTask);
  } else if (tool === 'manage_decision') {
    const title = singleLineClip(args?.title, 80);
    if (title) parts.push(`「${title}」`);
    if (typeof args?.outcome === 'string') {
      parts.push(args.outcome === 'resolved' ? '已定案' : '已忽略');
    }
    const note = singleLineClip(args?.note, 100);
    if (note) parts.push(note);
  } else if (tool === 'manage_project_rule') {
    const key = singleLineClip(args?.key, 80);
    if (key) parts.push(key);
    if (typeof args?.kind === 'string') parts.push(args.kind === 'rule' ? '热规则' : '备忘');
    const reason = singleLineClip(args?.reason, 100);
    if (reason) parts.push(reason);
  } else if (tool === 'send_agent_message' || tool === 'send_group_message') {
    const body = singleLineClip(args?.text, 140);
    if (body) parts.push(body);
  } else if (tool === 'manage_reminder') {
    const body = singleLineClip(args?.text ?? args?.reminderId, 100);
    if (body) parts.push(body);
  }

  if (!ok) {
    const err = singleLineClip(trace.error, 140);
    if (err) parts.push(`错误：${err}`);
  } else if (parts.length === 0 && trace.truncated === true) {
    parts.push('已完成');
  }

  return { label, text: parts.join(' · ') || baseLabel };
}

export function dashboardEvent(event: VisibleExecution): DashboardExecutionEvent | null {
  if (event.kind === 'tool_output') return null;
  if (
    !event.itemId?.startsWith('host-tool:')
    && (event.kind === 'tool_start' || event.kind === 'tool_end')
    && extractHostToolMirrorName(event.text) !== null
  ) {
    return null;
  }
  if (event.kind === 'plan_update') {
    return { ...event, type: 'PHASE', text: boundedDashboardText(event.text) } as DashboardExecutionEvent;
  }
  if (event.kind === 'tool_end' && event.itemId?.startsWith('host-tool:')) {
    const formatted = formatHostToolTraceEvent(event);
    if (formatted) {
      return {
        ...event,
        label: formatted.label,
        type: 'TOOL_CALL',
        text: boundedDashboardText(formatted.text),
      } as DashboardExecutionEvent;
    }
  }
  let text = event.text;
  if (event.kind === 'tool_start' || event.kind === 'tool_end') {
    if (event.label.startsWith('命令 · ') || event.label.startsWith('文件变更 · ')) {
      text = text.split(/\r?\n/, 1)[0] ?? '';
    } else {
      text = (text.split(/\r?\n/, 1)[0] ?? '').trim();
    }
  }
  return { ...event, type: eventType(event), text: boundedDashboardText(text) } as DashboardExecutionEvent;
}

function planEventFreshness(event: VisibleExecution): number {
  const parsed = parseStoredExecutionPlan(event.text);
  if (parsed && Number.isFinite(parsed.updatedAt)) return parsed.updatedAt;
  return event.createdAt ?? 0;
}

function selectLatestPlanEvent(
  live: VisibleExecution | null,
  persisted: VisibleExecution | null,
): VisibleExecution | null {
  if (!live) return persisted;
  if (!persisted) return live;
  return planEventFreshness(live) >= planEventFreshness(persisted) ? live : persisted;
}

type DashboardOwnership = { projectId: string; role: 'coordinator' | 'worker'; issueId?: string };
interface DashboardContext {
  tasks: Task[];
  projects: Map<string, DashboardProjectMeta>;
  issueRefs: Map<string, ProjectIssueRef>;
  ownership: Map<string, DashboardOwnership>;
  coordinatorChatIds: Map<string, string | null>;
  deliveryAlerts: Map<string, ActorDeliveryAlertCounts>;
  oldestUncertainBarrierAt: Map<string, number>;
  pendingRequestObservedAt: Map<string, Map<string, number>>;
  filteredOutboxCounts: Map<string, number>;
  openDecisionsByActor: Map<string, ProjectDecision[]>;
  openDecisionsByBusinessTask: Map<string, ProjectDecision[]>;
  completions: Map<string, TaskCompletionLedger>;
  latestEvents: Map<string, VisibleExecution>;
  liveLatestByActorThread: Map<string, VisibleExecution>;
  latestPlans: Map<string, VisibleExecution>;
  livePlansByActorThread: Map<string, VisibleExecution>;
  coordinatorSessions: Map<string, { sessionGeneration: number; sessionTurnCount: number }>;
  coordinatorReasoningEfforts: Map<string, ReasoningEffort>;
  interruptCards: Map<string, InterruptCardSummary[]>;
  nextReminders: Map<string, NextActorReminder>;
  taskTitles: Map<string, string>;
  watchdogStates: ReadonlyMap<string, WatchdogStallState>;
  workerSlotSnapshot: WorkerSlotPoolSnapshot;
  slotQueuedByActor: Map<string, WorkerSlotQueuedInfo>;
}

interface TitleLookup {
  resolve(actorId: string | null): string | null;
  prefetch(actorIds: Iterable<string | null | undefined>): void;
}

const RECEIPT_WINDOW_MS = 15 * 60_000;
const RECEIPT_LIMIT = 10;
const MILESTONE_LIMIT = 80;

const BLOCKED_SUBSTATUS_ORDER: Readonly<Record<string, number>> = {
  uncertain_barrier: 7,
  failed: 6,
  watchdog_interrupted: 5,
  watchdog_hard_stall: 4,
  paused: 3,
  watchdog_warn_stall: 2,
  declared_blocked: 1,
};

function receiptMailboxStage(status: Inbox['status']): { label: string; tone: WorkbenchReceiptItem['tone'] } {
  if (status === 'delivered') return { label: '已投递给执行体', tone: 'confirmed' };
  if (status === 'pending') return { label: '排队投递中', tone: 'pending' };
  if (status === 'delivering') return { label: '正在投递', tone: 'pending' };
  if (status === 'held') return { label: '已暂存等待屏障解除', tone: 'error' };
  if (status === 'uncertain') return { label: '投递状态未确认（屏障阻塞）', tone: 'error' };
  if (status === 'failed') return { label: '投递失败', tone: 'error' };
  return { label: '已释放', tone: 'confirmed' };
}

function receiptOutboxMirror(status: Outbox['status']): { label: string; tone: WorkbenchReceiptItem['tone'] } {
  if (status === 'sent') return { label: '已同步飞书群', tone: 'confirmed' };
  if (status === 'pending' || status === 'sending') return { label: '同步飞书群中', tone: 'pending' };
  if (status === 'uncertain') return { label: '飞书同步状态未知', tone: 'error' };
  return { label: '飞书镜像已跳过', tone: 'confirmed' };
}

function isInternalDecisionPacket(text: string): boolean {
  const trimmed = text.trimStart();
  return trimmed.startsWith('[工作台拍板]') || trimmed.startsWith('[工作台拍板 · ');
}

function formatDecisionActorLabel(actor: string | undefined): string {
  if (!actor) return '负责人';
  if (actor === 'dashboard:operator' || actor.startsWith('dashboard:operator:')) return '工作台负责人';
  return actor;
}

function receiptApprovalStage(status: 'pending' | 'processing' | 'confirmed' | 'rejected' | 'uncertain'): { label: string; tone: WorkbenchReceiptItem['tone'] } {
  if (status === 'confirmed') return { label: '审批已生效', tone: 'confirmed' };
  if (status === 'pending') return { label: '等待内核处理', tone: 'pending' };
  if (status === 'processing') return { label: '正在提交运行时', tone: 'pending' };
  if (status === 'rejected') return { label: '已被拒绝或请求已失效', tone: 'error' };
  return { label: '审批回执状态未知', tone: 'error' };
}

function normalizeProjectedEvent(event: VisibleExecution): VisibleExecution {
  return event.kind === 'agent_start' ? { ...event, kind: 'agent_delta' } : event;
}

function projectDirectChat(
  inputs: readonly Inbox[],
  outputs: readonly Outbox[],
  events: readonly VisibleExecution[],
  limit = DIRECT_CHAT_LIMIT,
): DirectChatMessage[] {
  interface DirectChatSortItem {
    message: DirectChatMessage;
    sortRole: number;
    sortSeq: number;
  }
  const items: DirectChatSortItem[] = [];
  const seenInputIds = new Set<string>();
  const explicitGroupTexts = new Set<string>();

  for (const input of inputs) {
    if (input.provenance.kind !== 'user' || seenInputIds.has(input.id)) continue;
    const trimmed = input.message.text.trim();
    if (!trimmed) continue;
    seenInputIds.add(input.id);
    const channel: DirectChatMessage['channel'] = input.id.startsWith('dashboard:')
      ? 'dashboard'
      : input.message.chatId
        ? 'feishu'
        : 'other';
    items.push({
      message: {
        id: `chat:in:${input.id}`,
        role: 'user',
        text: boundedDashboardText(input.message.text),
        createdAt: input.message.createdAt,
        channel,
        status: input.status,
      },
      sortRole: 0,
      sortSeq: input.seq,
    });
  }

  for (const out of outputs) {
    if (out.kind !== 'explicit_group') continue;
    if (classifyOutboxDelivery(out) === 'filtered_no_group') continue;
    const trimmed = out.text.trim();
    if (!trimmed) continue;
    explicitGroupTexts.add(trimmed);
    items.push({
      message: {
        id: `chat:out:${out.id}`,
        role: 'assistant',
        text: boundedDashboardText(out.text),
        createdAt: out.created_at,
        channel: 'feishu',
        status: out.status,
      },
      sortRole: 1,
      sortSeq: out.seq,
    });
  }

  const seenEventKeys = new Set<string>();
  for (const event of events) {
    if (event.kind !== 'agent_message') continue;
    const trimmed = event.text.trim();
    if (!trimmed) continue;
    if (explicitGroupTexts.has(trimmed)) continue;
    const dedupeKey = `${event.threadId}:${event.key}`;
    if (seenEventKeys.has(dedupeKey)) continue;
    seenEventKeys.add(dedupeKey);
    items.push({
      message: {
        id: `chat:exec:${event.threadId}:${event.key}`,
        role: 'assistant',
        text: boundedDashboardText(event.text),
        createdAt: event.createdAt,
      },
      sortRole: 1,
      sortSeq: event.seq,
    });
  }

  items.sort((a, b) =>
    (a.message.createdAt ?? Infinity) - (b.message.createdAt ?? Infinity)
    || a.sortRole - b.sortRole
    || a.sortSeq - b.sortSeq
    || a.message.id.localeCompare(b.message.id));

  return items.slice(-limit).map(item => item.message);
}

function compareBusinessEntries(a: BusinessTimelineEntry, b: BusinessTimelineEntry): number {
  return (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.seq - b.seq || a.id.localeCompare(b.id);
}

function isBeforeBusinessCursor(entry: BusinessTimelineEntry, cursor: BusinessHistoryCursor): boolean {
  const entryAt = entry.createdAt ?? Infinity;
  const cursorAt = cursor.beforeAt ?? Infinity;
  if (entryAt !== cursorAt) return entryAt < cursorAt;
  if (entry.seq !== cursor.beforeSeq) return entry.seq < cursor.beforeSeq;
  return entry.id.localeCompare(cursor.beforeId) < 0;
}

export class ProjectDashboardReader {
  private readonly projectConfigById: Map<string, ProjectConfig>;

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly execution = new LiveExecution(),
    private readonly watchdog?: WatchdogStatusSource,
    private readonly workerSlots?: WorkerSlotStatusSource,
    private readonly coordinatorExecution?: ExecutionProfile,
    projectConfigs?: readonly ProjectConfig[],
  ) {
    this.projectConfigById = new Map((projectConfigs ?? []).map(project => [project.id, project]));
  }

  private filteredTriageIssues(projectId: string): Source[] {
    const raw = this.store.projects.triageIssues(projectId);
    const config = this.projectConfigById.get(projectId);
    if (!config) return raw;
    return raw.filter(issue => matchesProjectIssue(issue, config));
  }

  private projectRuleStats(projectId: string): { activeRules: number; activeNotes: number } {
    const records = this.store.projects.listCurrentNotes(projectId, { status: 'active' });
    let activeRules = 0;
    let activeNotes = 0;
    for (const record of records) {
      if (record.scope.kind !== 'project' && record.scope.kind !== 'coordinator') continue;
      if (record.kind === 'rule') activeRules++;
      else activeNotes++;
    }
    return { activeRules, activeNotes };
  }

  projectRules(projectId: string): DashboardProjectRules | null {
    const project = this.store.projects.dashboardProject(projectId);
    if (!project) return null;
    const all = this.store.projects.listCurrentNotes(projectId)
      .filter(record => record.scope.kind === 'project' || record.scope.kind === 'coordinator');
    let activeRules = 0;
    let activeNotes = 0;
    let archived = 0;
    for (const record of all) {
      if (record.status === 'archived') archived++;
      else if (record.kind === 'rule') activeRules++;
      else activeNotes++;
    }
    return {
      projectId: project.id,
      projectName: project.name,
      rules: all,
      counts: { activeRules, activeNotes, archived },
    };
  }

  projectTriageIssues(projectId: string): DashboardProjectTriageIssues | null {
    const project = this.store.projects.dashboardProject(projectId);
    if (!project) return null;
    return {
      projectId: project.id,
      projectName: project.name,
      issues: this.filteredTriageIssues(project.id),
    };
  }

  private createTitleLookup(initial?: Map<string, string>): TitleLookup {
    const cache = new Map<string, string>(initial);
    const prefetch = (actorIds: Iterable<string | null | undefined>) => {
      const missing: string[] = [];
      for (const id of actorIds) {
        if (id && !cache.has(id)) missing.push(id);
      }
      if (!missing.length) return;
      const sources = this.store.actors.actorPromptSources(missing);
      for (const id of missing) {
        const src = sources.get(id);
        if (!src) {
          cache.set(id, id);
          continue;
        }
        cache.set(id, resolveStructuredActorTitle({
          id,
          role: src.role,
          explicitTitle: src.displayTitle,
        }));
      }
    };
    const resolve = (actorId: string | null): string | null => {
      if (!actorId) return null;
      const cached = cache.get(actorId);
      if (cached !== undefined) return cached;
      prefetch([actorId]);
      return cache.get(actorId) ?? actorId;
    };
    return { resolve, prefetch };
  }

  private loadDirectChatForActor(task: Task, prefetched?: { inputs?: readonly Inbox[]; outputs?: readonly Outbox[]; events?: readonly VisibleExecution[] }): DirectChatMessage[] {
    const inputs = prefetched?.inputs ?? this.store.mailbox.inputs(task.id);
    const outputs = prefetched?.outputs ?? this.store.outbox.outputs(task.id);
    let events: readonly VisibleExecution[];
    if (prefetched?.events) {
      events = prefetched.events;
    } else {
      const persisted = this.store.actors.readExecutionEvents(task.id).map(normalizeProjectedEvent);
      const merged = new Map<string, VisibleExecution>(
        persisted.map(event => [`${event.threadId}:${event.key}`, event]),
      );
      for (const live of this.execution.current(task.id)) {
        merged.set(`${live.threadId}:${live.key}`, live);
      }
      events = [...merged.values()];
    }
    return projectDirectChat(inputs, outputs, events);
  }

  private overviewContext(tasks: Task[], light = false): DashboardContext {
    const projects = this.store.projects.dashboardProjects();
    const issueRefs = this.store.projects.actorLinkedIssueRefs();
    const ownership = this.store.actors.allMemberships();
    const byId = new Map(tasks.map(task => [task.id, task]));
    const coordinatorChatIds = new Map<string, string | null>();
    for (const [projectId, project] of projects) {
      const coordinator = byId.get(project.coordinatorTaskId) ?? this.store.actors.findTask(project.coordinatorTaskId);
      coordinatorChatIds.set(projectId, coordinator?.chatId ?? null);
    }
    const deliveryAlerts = this.store.mailbox.actorDeliveryAlertCounts();
    const oldestUncertainBarrierAt = new Map<string, number>();
    for (const [actorId, alert] of deliveryAlerts) {
      if (typeof alert.oldestUncertainBarrierAt === 'number') {
        oldestUncertainBarrierAt.set(actorId, alert.oldestUncertainBarrierAt);
      }
    }
    const pendingRequestObservedAt = this.store.actors.pendingRequestObservedAtByActor();
    const filteredOutboxCounts = light ? new Map<string, number>() : this.store.outbox.filteredNoGroupCountsByActor();
    const openDecisionsByActor = this.store.projects.openDecisionsByActor();
    const openDecisionsByBusinessTask = this.store.projects.openDecisionsByBusinessTask();
    const completions = this.store.actors.allCompletions();
    const latestEvents = light ? new Map<string, VisibleExecution>() : this.store.actors.latestExecutionEventsByActor();
    const liveLatestByActorThread = light ? new Map<string, VisibleExecution>() : this.execution.latestLiveByActorThread();
    const latestPlans = this.store.actors.latestPlanEventsByActor();
    const livePlansByActorThread = this.execution.latestLivePlansByActorThread();
    const coordinatorSessions = this.store.actors.coordinatorSessionStates();
    const coordinatorReasoningEfforts = this.store.actors.allCoordinatorReasoningEfforts();
    const rawInterruptCards = this.store.outbox.allOpenInterruptCardsByActor();
    const interruptCards = new Map<string, InterruptCardSummary[]>();
    for (const [actorId, cards] of rawInterruptCards) {
      interruptCards.set(actorId, cards.map(card => ({
        id: card.id,
        requestId: card.requestId,
        chatId: card.chatId,
        cardId: card.cardId,
        status: card.status,
        expiresAt: card.expiresAt,
      })));
    }
    const nextReminders = this.store.mailbox.nextScheduledRemindersByActor();
    const taskTitles = new Map<string, string>();
    for (const task of tasks) {
      const member = ownership.get(task.id);
      const explicitTitle = task.source.kind === 'dispatch' ? task.source.title : undefined;
      taskTitles.set(task.id, resolveStructuredActorTitle({
        id: task.id,
        role: member?.role ?? (task.source.kind === 'coordinator' ? 'coordinator' : 'worker'),
        explicitTitle,
      }));
    }
    const watchdogStates = this.watchdog?.snapshot() ?? new Map<string, WatchdogStallState>();
    const workerSlotSnapshot: WorkerSlotPoolSnapshot = this.workerSlots?.snapshot() ?? { nodes: [], sharedQueue: [] };
    const slotQueuedByActor = new Map<string, WorkerSlotQueuedInfo>();
    for (const node of workerSlotSnapshot.nodes) {
      for (const entry of node.queued) {
        slotQueuedByActor.set(entry.taskId, entry);
      }
    }
    for (const entry of workerSlotSnapshot.sharedQueue) {
      slotQueuedByActor.set(entry.taskId, entry);
    }
    return {
      tasks, projects, issueRefs, ownership, coordinatorChatIds, deliveryAlerts,
      oldestUncertainBarrierAt, pendingRequestObservedAt, filteredOutboxCounts,
      openDecisionsByActor, openDecisionsByBusinessTask, completions, latestEvents, liveLatestByActorThread,
      latestPlans, livePlansByActorThread, coordinatorSessions, coordinatorReasoningEfforts, interruptCards, nextReminders, taskTitles,
      watchdogStates, workerSlotSnapshot, slotQueuedByActor,
    };
  }

  private buildSingleActorCard(task: Task): { card: ProjectTaskCard; ownership: DashboardOwnership | null } {
    const ownership = this.store.actors.membership(task.id);
    const projectId = ownership?.projectId ?? null;
    const role = ownership?.role ?? null;
    const issueId = ownership?.issueId ?? null;
    const issue = projectId && issueId ? this.store.projects.issueRef(projectId, issueId) : null;
    let coordinatorChatId: string | null = null;
    if (projectId) {
      const coordId = this.store.actors.coordinatorIdForProject(projectId);
      if (coordId) {
        coordinatorChatId = coordId === task.id ? task.chatId : (this.store.actors.findTask(coordId)?.chatId ?? null);
      }
    }
    const latestActivity = this.execution.latestPublished(task.id, task.threadId, this.store);
    const livePlan = this.execution.latestLivePlan(task.id, task.threadId);
    const persistedPlan = this.store.actors.latestPlanEvent(task.id, task.threadId);
    const planEvent = selectLatestPlanEvent(livePlan, persistedPlan);
    const completion = this.store.actors.readCompletion(task.id);
    const interruptCards: InterruptCardSummary[] = this.store.outbox.openInterruptCardsForActor(task.id).map(card => ({
      id: card.id,
      requestId: card.requestId,
      chatId: card.chatId,
      cardId: card.cardId,
      status: card.status,
      expiresAt: card.expiresAt,
    }));
    const scheduledReminder = projectId
      ? this.store.mailbox.reminders({ projectId, taskId: task.id, offset: 0, limit: 20 }).reminders.find(item => item.status === 'scheduled') ?? null
      : null;
    const nextReminder: NextReminderSummary | null = scheduledReminder
      ? { dueAt: scheduledReminder.dueAt, text: boundedDashboardText(scheduledReminder.text) }
      : null;
    const uncertainBarrierCount = this.store.mailbox.uncertainBarrierCount(task.id);
    const oldestUncertainBarrierAt = uncertainBarrierCount > 0 ? this.store.mailbox.oldestUncertainBarrierAt(task.id) : null;
    const requestObservedAt = task.requests.length > 0 ? this.store.actors.pendingRequestObservedAtForActor(task.id) : null;
    const failedInputCount = this.store.mailbox.failedInputCount(task.id);
    const filteredOutboxCount = this.store.outbox.filteredNoGroupCount(task.id);
    const openDecisions = projectId && role === 'coordinator'
      ? this.store.projects.listDecisions(projectId, { statuses: ['open'] })
      : [];
    const watchdog = this.watchdog?.get(task.id) ?? null;
    const slotQueued = this.workerSlots?.queuedFor(task.id) ?? null;
    const coordinatorReasoningEffort = role === 'coordinator' ? this.store.actors.coordinatorReasoningEffort(task.id) : null;
    const card = this.assembleCard(task, {
      projectId,
      role,
      issueId,
      issue,
      coordinatorChatId,
      coordinatorReasoningEffort,
      latestActivity,
      completion,
      interruptCards,
      nextReminder,
      uncertainBarrierCount,
      oldestUncertainBarrierAt,
      requestObservedAt,
      failedInputCount,
      filteredOutboxCount,
      openDecisions,
      watchdog,
      slotQueued,
      planEvent,
    });
    return { card, ownership };
  }

  private mapInputToMessage(taskId: string, selfTitle: string | null, input: Inbox, titles: TitleLookup): DashboardMessageItem {
    const disposition = classifyInboxDelivery(input);
    let kind: DashboardMessageKind;
    let channel: DashboardMessageChannel;
    let fromActorId: string | null = null;
    let toActorId: string | null = taskId;

    if (input.provenance.kind === 'user') {
      kind = 'user_input';
      channel = input.id.startsWith('dashboard:') ? 'dashboard' : 'feishu';
    } else if (input.provenance.kind === 'agent_message') {
      kind = 'agent_message';
      channel = 'agent';
      fromActorId = input.provenance.fromTaskId;
      toActorId = input.provenance.toTaskId;
    } else if (input.provenance.kind === 'agent') {
      kind = 'source_event';
      channel = 'source';
      fromActorId = input.provenance.taskId;
    } else {
      kind = 'source_event';
      channel = 'source';
    }

    const attachments = input.message.attachments.length > 0
      ? input.message.attachments.map(a => ({ name: a.name, kind: a.kind }))
      : undefined;

    return {
      id: input.id,
      seq: input.seq,
      direction: 'in',
      kind,
      channel,
      disposition,
      fromActorId,
      fromActorTitle: titles.resolve(fromActorId),
      toActorId,
      toActorTitle: toActorId === taskId ? selfTitle : titles.resolve(toActorId),
      status: input.status,
      error: input.error ? boundedDashboardText(input.error) : null,
      createdAt: input.message.createdAt,
      text: boundedDashboardText(input.message.text),
      ...(attachments ? { attachments } : {}),
    };
  }

  private mapSentToMessage(taskId: string, selfTitle: string | null, item: Inbox, titles: TitleLookup): DashboardMessageItem {
    const isAgentMessage = item.provenance.kind === 'agent_message';
    const attachments = item.message.attachments.length > 0
      ? item.message.attachments.map(a => ({ name: a.name, kind: a.kind }))
      : undefined;
    return {
      id: item.id,
      seq: item.seq,
      direction: 'out',
      kind: isAgentMessage ? 'agent_message' : 'source_event',
      channel: isAgentMessage ? 'agent' : 'source',
      disposition: classifyInboxDelivery(item),
      fromActorId: taskId,
      fromActorTitle: selfTitle,
      toActorId: item.task_id,
      toActorTitle: titles.resolve(item.task_id),
      status: item.status,
      error: item.error ? boundedDashboardText(item.error) : null,
      createdAt: item.message.createdAt,
      text: boundedDashboardText(item.message.text),
      ...(attachments ? { attachments } : {}),
    };
  }

  private mapOutboxToMessage(taskId: string, selfTitle: string | null, output: Outbox): DashboardMessageItem | null {
    if (output.kind !== 'explicit_group' && output.kind !== 'system_notice' && output.kind !== 'approval_card') {
      return null;
    }
    const disposition = classifyOutboxDelivery(output);
    if (disposition === 'filtered_no_group') return null;
    return {
      id: output.id,
      seq: output.seq,
      direction: 'out',
      kind: 'group_output',
      outboxKind: output.kind,
      channel: 'feishu',
      disposition,
      fromActorId: taskId,
      fromActorTitle: selfTitle,
      toActorId: null,
      toActorTitle: null,
      status: output.status,
      error: output.error ? boundedDashboardText(output.error) : null,
      createdAt: output.created_at,
      text: boundedDashboardText(output.text),
    };
  }

  private buildTaskMessages(
    taskId: string,
    inputs: readonly Inbox[],
    sent: readonly Inbox[],
    outputs: readonly Outbox[],
    titles: TitleLookup,
  ): DashboardMessageItem[] {
    const referencedActorIds = new Set<string>([taskId]);
    for (const input of inputs) {
      if (input.provenance.kind === 'agent_message') {
        referencedActorIds.add(input.provenance.fromTaskId);
        referencedActorIds.add(input.provenance.toTaskId);
      } else if (input.provenance.kind === 'agent') {
        referencedActorIds.add(input.provenance.taskId);
      }
    }
    for (const item of sent) referencedActorIds.add(item.task_id);
    titles.prefetch(referencedActorIds);

    const messages: DashboardMessageItem[] = [];
    const seenMailboxIds = new Set<string>();
    const selfTitle = titles.resolve(taskId);

    for (const input of inputs) {
      seenMailboxIds.add(input.id);
      messages.push(this.mapInputToMessage(taskId, selfTitle, input, titles));
    }

    for (const item of sent) {
      if (seenMailboxIds.has(item.id)) continue;
      seenMailboxIds.add(item.id);
      messages.push(this.mapSentToMessage(taskId, selfTitle, item, titles));
    }

    for (const output of outputs) {
      const mapped = this.mapOutboxToMessage(taskId, selfTitle, output);
      if (mapped) messages.push(mapped);
    }

    messages.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq || a.id.localeCompare(b.id));
    return messages;
  }

  private buildBusinessTaskCard(
    business: BusinessTask,
    project: Pick<ProjectDashboard, 'id' | 'name' | 'directory' | 'coordinatorTaskId'>,
    byTask: Map<string, ProjectTaskCard>,
    openDecisions: ProjectDecision[],
    extras?: {
      completions?: ReadonlyMap<string, TaskCompletionLedger>;
      businessById?: ReadonlyMap<string, BusinessTask>;
      dependentsByTarget?: ReadonlyMap<string, BusinessTaskDependencyView[]>;
      oldestUncertainBarrierAt?: ReadonlyMap<string, number>;
      pendingRequestObservedAt?: ReadonlyMap<string, ReadonlyMap<string, number>>;
      slotQueuedByActor?: ReadonlyMap<string, WorkerSlotQueuedInfo>;
    },
  ): BusinessTaskCard {
    const workerCards: ProjectTaskCard[] = [];
    const workers = business.workerTaskIds.map(id => {
      const task = byTask.get(id);
      if (!task || task.projectId !== project.id || task.role !== 'worker') {
        throw new Error('Inconsistent business task Worker assignment');
      }
      workerCards.push(task);
      const supersededByTaskId = extras?.completions?.get(id)?.supersededByTaskId ?? null;
      return businessWorker(task, supersededByTaskId);
    });
    const counts: BusinessTaskCard['counts'] = {
      taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
      executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
      formalCompletion: { active: 0, delivered: 0, superseded: 0, terminated: 0 },
    };
    for (const worker of workers) {
      counts.taskStatus[worker.status]++;
      counts.executionStatus[worker.executionStatus]++;
      counts.formalCompletion[worker.formalCompletion]++;
    }
    const rollup = deriveBusinessRollup(
      {
        declaredStatus: business.declaredStatus,
        closureOutcome: business.closureOutcome,
        statusNote: business.statusNote,
        summary: business.summary,
      },
      workers.map(worker => worker.operational),
      openDecisions.length,
    );

    const dependencies: BusinessTaskDependencyView[] = business.dependencies.map(dep => {
      const target = extras?.businessById?.get(dep.dependsOnTaskId)
        ?? this.store.projects.findBusinessTask(dep.dependsOnTaskId);
      return {
        taskId: dep.dependsOnTaskId,
        title: target?.title ?? dep.dependsOnTaskId,
        declaredStatus: target?.declaredStatus ?? 'open',
        satisfiedAt: dep.satisfiedAt,
      };
    });
    const dependents: BusinessTaskDependencyView[] = extras?.dependentsByTarget
      ? [...(extras.dependentsByTarget.get(business.id) ?? [])]
      : this.store.projects.listBusinessTasks(business.projectId, { statuses: ['open', 'waiting', 'blocked'] })
          .filter(candidate => candidate.id !== business.id && candidate.dependencies.some(dep => dep.dependsOnTaskId === business.id && dep.satisfiedAt === null))
          .map(candidate => ({
            taskId: candidate.id,
            title: candidate.title,
            declaredStatus: candidate.declaredStatus,
            satisfiedAt: null,
          }));
    const idleActiveWorkerCount = workerCards.filter(
      w => w.lifecycle.kind !== 'completed' && w.status !== 'running' && w.executionStatus !== 'running',
    ).length;
    const activeDependencies = dependencies
      .filter(dep => dep.satisfiedAt === null)
      .map(dep => ({ taskId: dep.taskId, title: dep.title }));

    let latestWorkerCompletedAt: number | null = null;
    let latestCompletionSummary: string | null = null;
    let latestCompletionRefCount = 0;
    const workerSnapshots: WorkerSignalSnapshot[] = workerCards.map(w => {
      const comp = extras?.completions?.get(w.id)?.lifecycle ?? w.lifecycle;
      const assignmentStatus: WorkerAssignmentStatus = comp.kind === 'completed' ? comp.outcome : 'active';
      const completedAt = comp.kind === 'completed' ? comp.at : null;
      if (comp.kind === 'completed' && comp.outcome !== 'superseded') {
        latestCompletionRefCount += comp.deliveryReferences.length;
        if (latestWorkerCompletedAt === null || comp.at >= latestWorkerCompletedAt) {
          latestWorkerCompletedAt = comp.at;
          if (comp.summary.trim()) latestCompletionSummary = comp.summary;
        }
      }
      const req = w.pendingRequests[0] ?? null;
      const observedMap = extras?.pendingRequestObservedAt?.get(w.id) ?? null;
      const observedAt = req
        ? (observedMap?.get(`${req.connectionEpoch}:${req.id}`) ?? w.supervisory.agingSinceAt ?? w.updatedAt)
        : null;
      const oldestBarrier = extras?.oldestUncertainBarrierAt?.get(w.id)
        ?? (w.uncertainBarrierCount > 0 ? w.supervisory.agingSinceAt : null);
      const slotQueued = extras?.slotQueuedByActor?.get(w.id) ?? this.workerSlots?.queuedFor(w.id) ?? null;
      return {
        taskId: w.id,
        assignmentStatus,
        runtimeStatus: w.status,
        executionStatus: w.executionStatus,
        pendingRequest: req ? { kind: req.kind, prompt: req.prompt, observedAt: observedAt ?? w.updatedAt } : null,
        uncertainBarrierCount: w.uncertainBarrierCount,
        oldestUncertainBarrierAt: oldestBarrier,
        watchdog: w.watchdog,
        slotQueued,
        nextReminder: w.nextReminder,
        reason: w.reason,
        recoveryAttempts: w.recovery.attempts,
        recoveryLastError: w.recovery.lastError,
        updatedAt: w.updatedAt,
        completedAt,
      };
    });

    const { derived, supervisory } = deriveBusinessSupervisoryState({
      declaredStatus: business.declaredStatus,
      waitingCategory: business.waitingCategory,
      waitingSummary: business.waitingSummary,
      statusNote: business.statusNote,
      closureOutcome: business.closureOutcome,
      summary: business.summary,
      statusUpdatedAt: business.statusUpdatedAt,
      createdAt: business.createdAt,
      updatedAt: business.updatedAt,
      activeDependencies,
      workers: workerSnapshots,
      openDecisions,
    });

    const activeWorkerCards = workerCards.filter(w => w.lifecycle.kind !== 'completed');
    const sortedOpenDecisions = openDecisions.slice().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const oldestDecision = sortedOpenDecisions[0] ?? null;
    const activeReqWorker = activeWorkerCards.find(w => w.pendingRequests.length > 0) ?? null;
    const firstReq = activeReqWorker?.pendingRequests[0] ?? null;

    let bestPlan: ActorPlanView | null = null;
    const planPool = activeWorkerCards.length > 0 ? activeWorkerCards : workerCards.filter(w => !(w.lifecycle.kind === 'completed' && w.lifecycle.outcome === 'superseded'));
    for (const w of planPool) {
      if (!w.currentPlan) continue;
      if (!bestPlan || w.currentPlan.updatedAt > bestPlan.updatedAt) bestPlan = w.currentPlan;
    }

    const decisionSummary = deriveDecisionSummary({
      supervisory,
      declaredStatus: business.declaredStatus,
      waitingCategory: business.waitingCategory,
      waitingSummary: business.waitingSummary,
      closureOutcome: business.closureOutcome,
      statusNote: business.statusNote,
      businessSummary: business.summary,
      statusUpdatedAt: business.statusUpdatedAt,
      activeDependencyTitles: activeDependencies.map(dep => dep.title),
      openDecisionTitle: oldestDecision?.title ?? null,
      openDecisionAt: oldestDecision?.createdAt ?? null,
      nativeRequestKind: firstReq?.kind ?? null,
      nativeRequestPrompt: firstReq?.prompt ?? null,
      nativeRequestAt: activeReqWorker?.supervisory.agingSinceAt ?? null,
      archiveSummary: business.declaredStatus === 'closed' ? business.summary : null,
      archiveAt: business.declaredStatus === 'closed' ? business.statusUpdatedAt : null,
      latestCompletionSummary,
      latestCompletionRefCount,
      latestCompletionAt: latestWorkerCompletedAt,
      idleActiveWorkerCount,
      currentPlan: bestPlan,
    });

    const updatedAt = Math.max(business.updatedAt, ...workers.map(worker => worker.updatedAt));
    return {
      id: business.id,
      projectId: project.id,
      title: business.title,
      goal: business.goal,
      source: business.source,
      declaredStatus: business.declaredStatus,
      derivedSubStatus: derived.derivedSubStatus,
      waitingCategory: business.waitingCategory,
      waitingSummary: business.waitingSummary,
      statusNote: business.statusNote,
      closureOutcome: business.closureOutcome,
      summary: business.summary,
      deliverables: [...business.deliverables],
      issueIds: [...business.issueIds],
      watches: [...business.watches],
      dependencies,
      dependents,
      idleActiveWorkerCount,
      statusUpdatedAt: business.statusUpdatedAt,
      statusAuthorTaskId: business.statusAuthorTaskId,
      version: business.version,
      owner: {
        taskId: project.coordinatorTaskId,
        title: byTask.get(project.coordinatorTaskId)?.title ?? project.coordinatorTaskId,
      },
      project: { id: project.id, name: project.name, directory: project.directory },
      workers,
      openDecisions,
      counts,
      rollup,
      supervisory,
      decisionSummary,
      updatedAt,
    };
  }

  private assembleCard(
    task: Task,
    params: {
      projectId: string | null;
      role: 'coordinator' | 'worker' | null;
      issueId: string | null;
      issue: ProjectIssueRef | null;
      coordinatorChatId: string | null;
      coordinatorReasoningEffort: ReasoningEffort | null;
      latestActivity: VisibleExecution | null;
      completion: TaskCompletionLedger;
      interruptCards: InterruptCardSummary[];
      nextReminder: NextReminderSummary | null;
      uncertainBarrierCount: number;
      oldestUncertainBarrierAt: number | null;
      requestObservedAt: ReadonlyMap<string, number> | null;
      failedInputCount: number;
      filteredOutboxCount: number;
      openDecisions: ProjectDecision[];
      watchdog: WatchdogStallState | null;
      slotQueued: WorkerSlotQueuedInfo | null;
      planEvent: VisibleExecution | null;
    },
  ): ProjectTaskCard {
    const visibleActivity = params.latestActivity ? dashboardEvent(params.latestActivity) : null;
    const waiting = task.requests.map(request => `${request.kind}: ${boundedDashboardText(request.prompt)}`);
    const waitingReason = waiting[0] ?? (task.reason ? boundedDashboardText(task.reason) : null) ?? (task.recovery.lastError ? boundedDashboardText(task.recovery.lastError) : null);
    const workSummary: DashboardWorkSummary = visibleActivity ? { kind: 'event', event: visibleActivity }
      : waitingReason ? { kind: 'waiting', text: waitingReason, createdAt: null } : { kind: 'no-record' };
    const source = presentTaskSource(task.source, 200);
    const explicitTitle = task.source.kind === 'dispatch' ? task.source.title : undefined;
    const displayTitle = resolveStructuredActorTitle({
      id: task.id,
      role: params.role ?? (task.source.kind === 'coordinator' ? 'coordinator' : 'worker'),
      explicitTitle,
    });
    const workerExec = task.workerExecution ?? null;
    let execution: DashboardExecutionIdentity | null = null;
    if (workerExec) {
      const resolvedBoundNode = boundWorkerNode(workerExec) ?? task.threadNode;
      const allowed = [...allowedReasoningEfforts(workerExec.capability.backend, workerExec.capability.model)];
      if (resolvedBoundNode !== null) {
        execution = {
          backend: workerExec.capability.backend,
          node: normalizeExecutionNode(resolvedBoundNode),
          model: workerExec.capability.model,
          reasoningEffort: workerExec.capability.reasoningEffort,
          allowedEfforts: allowed,
          placementStatus: 'bound',
          queuePriority: workerExec.queuePriority,
        };
      } else {
        const projectConfig = params.projectId ? this.projectConfigById.get(params.projectId) : undefined;
        const effectiveCandidates = workerExec.placement.kind === 'unbound' && workerExec.placement.candidateNodes !== null
          ? [...workerExec.placement.candidateNodes]
          : projectConfig
            ? [...resolveProjectNodePool(projectConfig)]
            : params.slotQueued && params.slotQueued.candidateNodes.length > 0
              ? [...params.slotQueued.candidateNodes]
              : [...resolveProjectNodePool({})];
        execution = {
          backend: workerExec.capability.backend,
          node: null,
          model: workerExec.capability.model,
          reasoningEffort: workerExec.capability.reasoningEffort,
          allowedEfforts: allowed,
          placementStatus: 'unbound',
          candidateNodes: effectiveCandidates,
          queuePriority: workerExec.queuePriority,
        };
      }
    } else if (params.role === 'coordinator' && this.coordinatorExecution) {
      const allowed = allowedReasoningEfforts(this.coordinatorExecution.backend, this.coordinatorExecution.model);
      const override = params.coordinatorReasoningEffort;
      const effectiveEffort = override && allowed.includes(override) ? override : this.coordinatorExecution.reasoningEffort;
      execution = {
        backend: this.coordinatorExecution.backend,
        node: normalizeExecutionNode(this.coordinatorExecution.node),
        model: this.coordinatorExecution.model,
        reasoningEffort: effectiveEffort,
        allowedEfforts: [...allowed],
      };
    }
    const reason = task.reason ? boundedDashboardText(task.reason) : null;
    const requests = task.requests.map(request => ({ kind: request.kind, prompt: boundedDashboardText(request.prompt) }));
    const pendingRequests: PendingRequestSummary[] = task.requests.map(request => ({
      id: request.id,
      kind: request.kind,
      prompt: boundedDashboardText(request.prompt),
      threadId: request.threadId,
      turnId: request.turnId,
      connectionEpoch: request.connectionEpoch,
      isBlocking: request.isBlocking,
    }));
    const sourceUrl = params.issue?.url ?? source.url;
    const formalCompletion: WorkerAssignmentStatus = params.completion.lifecycle.kind === 'completed'
      ? params.completion.lifecycle.outcome
      : 'active';
    const completedAt = params.completion.lifecycle.kind === 'completed' ? params.completion.lifecycle.at : null;
    const operational = deriveActorOperational({
      role: params.role,
      status: task.status,
      executionStatus: task.executionStatus,
      formalCompletion,
      reason,
      requests,
      recovery: task.recovery,
      chatId: task.chatId,
      coordinatorChatId: params.coordinatorChatId,
      sourceUrl,
      interruptCards: params.interruptCards,
      nextReminder: params.nextReminder,
      uncertainBarrierCount: params.uncertainBarrierCount,
      openDecisionCount: params.openDecisions.length,
      firstOpenDecisionTitle: params.openDecisions[0]?.title ?? null,
      watchdog: params.watchdog,
      slotQueued: params.slotQueued,
    });
    const currentPlan = deriveActorPlanView(params.planEvent, operational, task.turnId);
    const supervisory = deriveActorSupervisory({
      status: task.status,
      executionStatus: task.executionStatus,
      formalCompletion,
      reason,
      requests: pendingRequests,
      requestObservedAt: params.requestObservedAt,
      recovery: task.recovery,
      nextReminder: params.nextReminder,
      uncertainBarrierCount: params.uncertainBarrierCount,
      oldestUncertainBarrierAt: params.oldestUncertainBarrierAt,
      openDecisions: params.openDecisions,
      watchdog: params.watchdog,
      slotQueued: params.slotQueued,
      updatedAt: task.updatedAt,
      completedAt,
    });
    const firstOpenDecision = params.openDecisions.length > 0
      ? params.openDecisions.reduce((best, cur) => (cur.createdAt < best.createdAt ? cur : best), params.openDecisions[0]!)
      : null;
    const firstReq = pendingRequests[0] ?? null;
    const decisionSummary = deriveDecisionSummary({
      supervisory,
      openDecisionTitle: firstOpenDecision?.title ?? null,
      openDecisionAt: firstOpenDecision?.createdAt ?? null,
      nativeRequestKind: firstReq?.kind ?? null,
      nativeRequestPrompt: firstReq?.prompt ?? null,
      nativeRequestAt: supervisory.agingSinceAt,
      archiveSummary: params.completion.lifecycle.kind === 'completed' ? params.completion.lifecycle.summary : null,
      archiveAt: completedAt,
      latestCompletionSummary: params.completion.lifecycle.kind === 'completed' ? params.completion.lifecycle.summary : null,
      latestCompletionRefCount: params.completion.lifecycle.kind === 'completed' ? params.completion.lifecycle.deliveryReferences.length : 0,
      latestCompletionAt: completedAt,
      currentPlan,
    });
    return {
      completion: params.completion.lifecycle,
      completionHistory: params.completion.completionHistory,
      id: task.id,
      projectId: params.projectId,
      role: params.role,
      title: displayTitle,
      displayTitle,
      sourceLabel: params.issue ? 'GitHub' : source.label,
      sourceKind: task.source.kind,
      sourceUrl,
      repository: params.issue?.repository ?? null,
      issueId: params.issueId,
      status: task.status,
      executionStatus: task.executionStatus,
      currentTurn: task.turnId,
      reason,
      lifecycle: params.completion.lifecycle,
      workSummary,
      threadId: task.threadId,
      threadBackend: task.threadBackend ?? null,
      threadNode: task.threadNode ?? null,
      turnId: task.turnId,
      chatId: task.chatId,
      latestActivity: visibleActivity,
      waitingReason,
      requests,
      pendingRequests,
      uncertainBarrierCount: params.uncertainBarrierCount,
      failedInputCount: params.failedInputCount,
      filteredOutboxCount: params.filteredOutboxCount,
      recovery: task.recovery,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      execution,
      interruptCards: params.interruptCards,
      openDecisions: params.openDecisions,
      nextReminder: params.nextReminder,
      watchdog: params.watchdog,
      currentPlan,
      operational,
      supervisory,
      decisionSummary,
    };
  }

  private card(task: Task, context: DashboardContext, issueId: string | null = null): ProjectTaskCard {
    const ownership = context.ownership.get(task.id);
    const projectId = ownership?.projectId ?? null;
    const role = ownership?.role ?? null;
    const issue = projectId && issueId ? (context.issueRefs.get(`${projectId}:${issueId}`) ?? null) : null;
    const liveEvent = task.threadId !== null ? (context.liveLatestByActorThread.get(`${task.id}\0${task.threadId}`) ?? null) : null;
    const persistedRaw = !liveEvent && task.threadId !== null ? (context.latestEvents.get(task.id) ?? null) : null;
    const persistedEvent = persistedRaw && persistedRaw.threadId === task.threadId ? normalizeProjectedEvent(persistedRaw) : null;
    const latestActivity = liveEvent ?? persistedEvent;
    const livePlan = task.threadId !== null ? (context.livePlansByActorThread.get(`${task.id}\0${task.threadId}`) ?? null) : null;
    const persistedPlanRaw = task.threadId !== null ? (context.latestPlans.get(task.id) ?? null) : null;
    const persistedPlan = persistedPlanRaw && persistedPlanRaw.threadId === task.threadId ? persistedPlanRaw : null;
    const planEvent = selectLatestPlanEvent(livePlan, persistedPlan);
    const completion: TaskCompletionLedger = context.completions.get(task.id) ?? {
      taskId: task.id,
      projectId: null,
      lifecycle: { kind: 'active' as const },
      completionHistory: [],
      predecessorTaskId: null,
      supersededByTaskId: null,
    };
    const interruptCards = context.interruptCards.get(task.id) ?? [];
    const scheduledReminder = context.nextReminders.get(task.id) ?? null;
    const nextReminder: NextReminderSummary | null = scheduledReminder
      ? { dueAt: scheduledReminder.dueAt, text: boundedDashboardText(scheduledReminder.text) }
      : null;
    const alerts = context.deliveryAlerts.get(task.id);
    return this.assembleCard(task, {
      projectId,
      role,
      issueId,
      issue,
      coordinatorChatId: projectId ? (context.coordinatorChatIds.get(projectId) ?? null) : null,
      coordinatorReasoningEffort: role === 'coordinator' ? (context.coordinatorReasoningEfforts.get(task.id) ?? null) : null,
      latestActivity,
      completion,
      interruptCards,
      nextReminder,
      uncertainBarrierCount: alerts?.uncertainBarrierCount ?? 0,
      oldestUncertainBarrierAt: context.oldestUncertainBarrierAt.get(task.id) ?? null,
      requestObservedAt: context.pendingRequestObservedAt.get(task.id) ?? null,
      failedInputCount: alerts?.failedInputCount ?? 0,
      filteredOutboxCount: context.filteredOutboxCounts.get(task.id) ?? 0,
      openDecisions: context.openDecisionsByActor.get(task.id) ?? [],
      watchdog: context.watchdogStates.get(task.id) ?? null,
      slotQueued: context.slotQueuedByActor.get(task.id) ?? null,
      planEvent,
    });
  }

  private buildNativeRequestAction(
    card: ProjectTaskCard,
    request: PendingRequestSummary,
    observedAtMap: ReadonlyMap<string, number> | null | undefined,
  ): SupervisoryInlineAction {
    const observedAt = observedAtMap?.get(`${request.connectionEpoch}:${request.id}`) ?? card.updatedAt;
    if (request.kind === 'question') {
      return {
        kind: 'native_question',
        actorId: card.id,
        actorTitle: card.title,
        requestId: request.id,
        prompt: request.prompt,
        threadId: request.threadId,
        turnId: request.turnId,
        connectionEpoch: request.connectionEpoch,
        observedAt,
      };
    }
    const matchingCard = card.interruptCards.find(item => item.requestId === request.id) ?? card.interruptCards[0] ?? null;
    const channelMode = matchingCard && matchingCard.chatId !== WORKBENCH_APPROVAL_CHAT_ID ? 'feishu_card' : 'workbench';
    return {
      kind: 'native_approval',
      actorId: card.id,
      actorTitle: card.title,
      requestId: request.id,
      requestKind: request.kind,
      prompt: request.prompt,
      threadId: request.threadId,
      turnId: request.turnId,
      connectionEpoch: request.connectionEpoch,
      expiresAt: matchingCard?.expiresAt ?? null,
      channelMode,
      chatId: channelMode === 'feishu_card' ? (matchingCard?.chatId ?? null) : null,
      observedAt,
    };
  }

  private buildIncidentAction(
    card: ProjectTaskCard,
    coordinatorTaskId: string | null,
    businessTaskId: string | null,
  ): SupervisoryInlineAction {
    const sub = card.supervisory.subStatus;
    const subKind: Extract<SupervisoryInlineAction, { kind: 'incident' }>['subKind'] =
      sub === 'uncertain_barrier'
        || sub === 'failed'
        || sub === 'paused'
        || sub === 'watchdog_interrupted'
        || sub === 'watchdog_hard_stall'
        || sub === 'watchdog_warn_stall'
        ? sub
        : 'failed';
    return {
      kind: 'incident',
      subKind,
      actorId: card.id,
      actorTitle: card.title,
      coordinatorTaskId,
      projectId: card.projectId,
      businessTaskId,
      status: card.status,
      executionStatus: card.executionStatus,
      barrierCount: card.uncertainBarrierCount,
      recoveryAttempts: card.recovery.attempts,
      detail: card.supervisory.detail ?? card.decisionSummary.text,
      stuckTool: card.watchdog?.stuckTool ?? null,
      currentStepTitle: card.currentPlan?.currentStepTitle ?? null,
      sinceAt: card.supervisory.agingSinceAt ?? card.updatedAt,
    };
  }

  private buildRecentReceipts(context: DashboardContext): WorkbenchReceiptItem[] {
    const sinceMs = Date.now() - RECEIPT_WINDOW_MS;
    const recentInputs = this.store.mailbox.recentWorkbenchInputs(sinceMs, 24);
    const recentOutputs = this.store.outbox.recentWorkbenchOutputs(sinceMs, 24);
    const recentApprovals = this.store.outbox.recentWorkbenchApprovals(sinceMs, 24);

    const decisionMirrors = new Map<string, (typeof recentOutputs)[number]>();
    const msgMirrors = new Map<string, (typeof recentOutputs)[number]>();
    const lifecycleOutputs: Array<(typeof recentOutputs)[number]> = [];

    for (const out of recentOutputs) {
      if (out.id.startsWith('dashboard-decision-mirror:')) {
        decisionMirrors.set(out.id.slice('dashboard-decision-mirror:'.length), out);
      } else if (out.id.startsWith('dashboard-mirror:')) {
        msgMirrors.set(out.id.slice('dashboard-mirror:'.length), out);
      } else if (out.id.startsWith('dashboard-lifecycle:')) {
        lifecycleOutputs.push(out);
      }
    }

    const receipts: WorkbenchReceiptItem[] = [];

    for (const input of recentInputs) {
      let kind: WorkbenchReceiptItem['kind'] = 'message';
      let mirror: (typeof recentOutputs)[number] | undefined;
      if (input.id.startsWith('dashboard:decision:')) {
        kind = 'decision';
        mirror = decisionMirrors.get(input.id.slice('dashboard:decision:'.length));
      } else if (input.id.startsWith('dashboard:')) {
        kind = 'message';
        mirror = msgMirrors.get(input.id.slice('dashboard:'.length));
      }
      const stage = receiptMailboxStage(input.status);
      const mirrorInfo = mirror ? receiptOutboxMirror(mirror.status) : null;
      const tone: WorkbenchReceiptItem['tone'] =
        stage.tone === 'error' || mirrorInfo?.tone === 'error'
          ? 'error'
          : stage.tone === 'pending' || mirrorInfo?.tone === 'pending'
            ? 'pending'
            : 'confirmed';
      const titlePrefix = kind === 'decision' ? '拍板回执' : '工作台指令';
      const headline = cleanSummarySentence(input.text, 90);
      receipts.push({
        id: input.id,
        kind,
        actorId: input.actorId,
        actorTitle: context.taskTitles.get(input.actorId) ?? null,
        title: headline ? `${titlePrefix} · ${headline}` : titlePrefix,
        stageStatus: input.status,
        stageLabel: stage.label,
        tone,
        error: input.error ? boundedDashboardText(input.error) : null,
        mirrorStatus: mirror?.status ?? null,
        mirrorLabel: mirrorInfo?.label ?? null,
        mirrorError: mirror?.error ? boundedDashboardText(mirror.error) : null,
        createdAt: input.createdAt,
        updatedAt: Math.max(input.updatedAt, mirror?.updatedAt ?? 0),
      });
    }

    for (const out of lifecycleOutputs) {
      const mirrorInfo = receiptOutboxMirror(out.status);
      const headline = cleanSummarySentence(out.text, 90);
      receipts.push({
        id: out.id,
        kind: 'lifecycle',
        actorId: out.actorId,
        actorTitle: context.taskTitles.get(out.actorId) ?? null,
        title: headline ? `归档同步 · ${headline}` : '业务任务状态变更',
        stageStatus: 'confirmed',
        stageLabel: '账本状态已更新',
        tone: mirrorInfo.tone,
        error: null,
        mirrorStatus: out.status,
        mirrorLabel: mirrorInfo.label,
        mirrorError: out.error ? boundedDashboardText(out.error) : null,
        createdAt: out.createdAt,
        updatedAt: out.updatedAt,
      });
    }

    for (const approval of recentApprovals) {
      const stage = receiptApprovalStage(approval.status);
      const decisionLabel = approval.decision === 'approve' ? '允许执行' : '拒绝执行';
      const actorTitle = context.taskTitles.get(approval.actorId) ?? null;
      receipts.push({
        id: approval.id,
        kind: 'approval',
        actorId: approval.actorId,
        actorTitle,
        title: `原生审批（${decisionLabel}）${actorTitle ? ` · ${cleanSummarySentence(actorTitle, 60)}` : ''}`,
        stageStatus: approval.status,
        stageLabel: stage.label,
        tone: stage.tone,
        error: approval.error ? boundedDashboardText(approval.error) : null,
        mirrorStatus: null,
        mirrorLabel: null,
        mirrorError: null,
        createdAt: approval.createdAt,
        updatedAt: approval.updatedAt,
      });
    }

    receipts.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return receipts.slice(0, RECEIPT_LIMIT);
  }

  private buildSupervisoryOverview(
    context: DashboardContext,
    projects: readonly ProjectDashboard[],
    businessTasks: readonly BusinessTaskCard[],
    unassociatedWorkers: readonly ProjectTaskCard[],
    byTask: Map<string, ProjectTaskCard>,
  ): SupervisoryOverview {
    const items: SupervisoryWorkItem[] = [];
    const projectNameById = new Map(projects.map(project => [project.id, project.name]));
    const coordinatorByProject = new Map<string, ProjectTaskCard>();
    for (const project of projects) {
      const coord = byTask.get(project.coordinatorTaskId);
      if (coord) coordinatorByProject.set(project.id, coord);
    }

    const planSummaryOf = (plan: ActorPlanView | null) => plan && plan.totalCount > 0
      ? {
        completed: plan.completedCount,
        total: plan.totalCount,
        currentStepTitle: plan.currentStepTitle,
        stalled: plan.stalled,
      }
      : null;

    // 1. All formal business tasks
    for (const biz of businessTasks) {
      const workerCards = biz.workers
        .map(row => byTask.get(row.id))
        .filter((card): card is ProjectTaskCard => card !== undefined);
      const activeWorkerCards = workerCards.filter(w => w.lifecycle.kind !== 'completed');
      const coord = coordinatorByProject.get(biz.projectId) ?? null;
      const feishuBound = Boolean(coord?.chatId);
      const sortedDecisions = biz.openDecisions.slice().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));

      let inlineAction: SupervisoryInlineAction | null = null;
      let primaryWorker: ProjectTaskCard | null = null;

      if (biz.supervisory.status === 'needs_decision') {
        const reqWorkers = activeWorkerCards
          .filter(w => w.pendingRequests.length > 0)
          .sort((a, b) => (a.supervisory.agingSinceAt ?? Infinity) - (b.supervisory.agingSinceAt ?? Infinity));
        const oldestReqWorker = reqWorkers[0] ?? null;
        const oldestDecision = sortedDecisions[0] ?? null;
        const useDecision = Boolean(
          oldestDecision
          && (!oldestReqWorker || oldestDecision.createdAt <= (oldestReqWorker.supervisory.agingSinceAt ?? Infinity)),
        );
        if (useDecision && oldestDecision) {
          inlineAction = {
            kind: 'decision',
            decisionId: oldestDecision.id,
            projectId: biz.projectId,
            businessTaskId: biz.id,
            coordinatorTaskId: biz.owner.taskId,
            title: oldestDecision.title,
            summary: oldestDecision.summary,
            options: oldestDecision.options,
            createdAt: oldestDecision.createdAt,
            feishuBound,
          };
        } else if (oldestReqWorker && oldestReqWorker.pendingRequests[0]) {
          primaryWorker = oldestReqWorker;
          inlineAction = this.buildNativeRequestAction(
            oldestReqWorker,
            oldestReqWorker.pendingRequests[0],
            context.pendingRequestObservedAt.get(oldestReqWorker.id),
          );
        }
      } else if (biz.supervisory.status === 'blocked') {
        const blockedWorkers = activeWorkerCards
          .filter(w => w.supervisory.status === 'blocked')
          .sort((a, b) =>
            ((BLOCKED_SUBSTATUS_ORDER[b.supervisory.subStatus] ?? 0) - (BLOCKED_SUBSTATUS_ORDER[a.supervisory.subStatus] ?? 0))
            || ((a.supervisory.agingSinceAt ?? Infinity) - (b.supervisory.agingSinceAt ?? Infinity)),
          );
        const topBlocked = blockedWorkers[0] ?? null;
        if (topBlocked) {
          primaryWorker = topBlocked;
          inlineAction = this.buildIncidentAction(topBlocked, biz.owner.taskId, biz.id);
        }
      }

      if (!primaryWorker) {
        const preferredPool = activeWorkerCards.length > 0
          ? activeWorkerCards
          : workerCards.filter(w => !(w.lifecycle.kind === 'completed' && w.lifecycle.outcome === 'superseded'));
        const pool = preferredPool.length > 0 ? preferredPool : workerCards;
        primaryWorker = pool
          .slice()
          .sort((a, b) => b.supervisory.rank - a.supervisory.rank || b.updatedAt - a.updatedAt)[0] ?? null;
      }

      const activeWorkerCount = activeWorkerCards.filter(w => w.supervisory.status === 'in_progress').length;
      const activeDependencyTitles = biz.dependencies
        .filter(dep => dep.satisfiedAt === null)
        .map(dep => dep.title);
      const unsatisfiedDependencyCount = activeDependencyTitles.length;
      const sourceLabel = biz.source.kind === 'issue'
        ? `GitHub #${biz.source.number}`
        : biz.source.kind === 'user_input'
          ? '用户输入'
          : biz.source.kind === 'worker_report'
            ? '执行者回报'
            : '手动建档';
      const sourceUrl = biz.source.kind === 'issue' ? biz.source.url : null;
      const structuredWaitingSummary = biz.waitingSummary.trim() || null;

      items.push({
        id: `biz:${biz.id}`,
        kind: 'business_task',
        projectId: biz.projectId,
        projectName: biz.project.name,
        businessTaskId: biz.id,
        actorId: primaryWorker?.id ?? biz.owner.taskId,
        coordinatorTaskId: biz.owner.taskId,
        title: biz.title,
        sourceLabel,
        sourceUrl,
        version: biz.version,
        supervisory: biz.supervisory,
        decisionSummary: biz.decisionSummary,
        node: primaryWorker?.execution ? primaryWorker.execution.node : (primaryWorker?.threadNode ?? null),
        backend: primaryWorker?.execution?.backend ?? primaryWorker?.threadBackend ?? null,
        model: primaryWorker?.execution?.model ?? null,
        ...(primaryWorker?.execution?.placementStatus ? { placementStatus: primaryWorker.execution.placementStatus } : {}),
        ...(primaryWorker?.execution?.candidateNodes ? { candidateNodes: primaryWorker.execution.candidateNodes } : {}),
        ...(primaryWorker?.execution?.queuePriority ? { queuePriority: primaryWorker.execution.queuePriority } : {}),
        planProgress: planSummaryOf(primaryWorker?.currentPlan ?? null),
        workersCount: workerCards.length,
        activeWorkerCount,
        idleActiveWorkerCount: biz.idleActiveWorkerCount,
        declaredStatus: biz.declaredStatus,
        derivedSubStatus: biz.derivedSubStatus,
        waitingCategory: biz.waitingCategory,
        waitingSummary: structuredWaitingSummary,
        waitingReason: structuredWaitingSummary ?? (biz.statusNote.trim() ? compactText(biz.statusNote.trim()) : null),
        unsatisfiedDependencyCount,
        activeDependencyTitles,
        watches: biz.watches.map(summarizeExternalWatch),
        openDecisionCount: biz.openDecisions.length,
        updatedAt: biz.updatedAt,
        inlineAction,
      });
    }

    // 2. All unassociated standalone workers
    for (const worker of unassociatedWorkers) {
      const coord = worker.projectId ? (coordinatorByProject.get(worker.projectId) ?? null) : null;
      let inlineAction: SupervisoryInlineAction | null = null;
      if (worker.supervisory.status === 'needs_decision' && worker.pendingRequests[0]) {
        inlineAction = this.buildNativeRequestAction(
          worker,
          worker.pendingRequests[0],
          context.pendingRequestObservedAt.get(worker.id),
        );
      } else if (worker.supervisory.status === 'blocked') {
        inlineAction = this.buildIncidentAction(worker, coord?.id ?? null, null);
      }
      items.push({
        id: `worker:${worker.id}`,
        kind: 'standalone_worker',
        projectId: worker.projectId,
        projectName: worker.projectId ? (projectNameById.get(worker.projectId) ?? null) : null,
        businessTaskId: null,
        actorId: worker.id,
        coordinatorTaskId: coord?.id ?? null,
        title: worker.title,
        sourceLabel: worker.sourceLabel,
        sourceUrl: worker.sourceUrl,
        version: null,
        supervisory: worker.supervisory,
        decisionSummary: worker.decisionSummary,
        node: worker.execution ? worker.execution.node : (worker.threadNode ?? null),
        backend: worker.execution?.backend ?? worker.threadBackend ?? null,
        model: worker.execution?.model ?? null,
        ...(worker.execution?.placementStatus ? { placementStatus: worker.execution.placementStatus } : {}),
        ...(worker.execution?.candidateNodes ? { candidateNodes: worker.execution.candidateNodes } : {}),
        ...(worker.execution?.queuePriority ? { queuePriority: worker.execution.queuePriority } : {}),
        planProgress: planSummaryOf(worker.currentPlan),
        workersCount: 1,
        activeWorkerCount: worker.supervisory.status === 'in_progress' ? 1 : 0,
        idleActiveWorkerCount: worker.lifecycle.kind !== 'completed' && worker.status !== 'running' && worker.executionStatus !== 'running' ? 1 : 0,
        declaredStatus: null,
        derivedSubStatus: null,
        waitingCategory: null,
        waitingSummary: null,
        waitingReason: worker.waitingReason,
        unsatisfiedDependencyCount: 0,
        activeDependencyTitles: [],
        watches: [],
        openDecisionCount: 0,
        updatedAt: worker.updatedAt,
        inlineAction,
      });
    }

    // 3. Actionable project-level coordinator items (unassociated project decisions, coordinator native requests, or coordinator incidents)
    const coordinators: CoordinatorHealthSummary[] = [];
    for (const project of projects) {
      const coord = coordinatorByProject.get(project.id);
      if (!coord) continue;
      const feishuBound = Boolean(coord.chatId);
      const sess = context.coordinatorSessions.get(coord.id);
      coordinators.push({
        projectId: project.id,
        projectName: project.name,
        coordinatorTaskId: coord.id,
        title: coord.title,
        chatId: coord.chatId,
        feishuBound,
        sessionGeneration: sess?.sessionGeneration ?? 1,
        sessionTurnCount: sess?.sessionTurnCount ?? 0,
        supervisory: coord.supervisory,
        decisionSummary: coord.decisionSummary,
        openDecisionCount: coord.openDecisions.length,
        pendingApprovalCount: coord.pendingRequests.length,
        triageIssueCount: project.triageIssueCount,
        activeRuleCount: project.activeRuleCount,
        activeNoteCount: project.activeNoteCount,
        updatedAt: coord.updatedAt,
      });

      const projectLevelDecisions = coord.openDecisions
        .filter(decision => decision.businessTaskId === null)
        .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      for (const decision of projectLevelDecisions) {
        const sup: SupervisoryStateView = {
          status: 'needs_decision',
          subStatus: 'decision',
          subLabel: '项目待拍板',
          rank: SUPERVISORY_STATUS_META.needs_decision.rank,
          tone: 'warn',
          requiresTriage: true,
          agingSinceAt: decision.createdAt,
          detail: decision.title,
        };
        items.push({
          id: `coord:decision:${decision.id}`,
          kind: 'coordinator_item',
          projectId: project.id,
          projectName: project.name,
          businessTaskId: null,
          actorId: coord.id,
          coordinatorTaskId: coord.id,
          title: decision.title,
          sourceLabel: '项目协调者',
          sourceUrl: null,
          version: null,
          supervisory: sup,
          decisionSummary: deriveDecisionSummary({
            supervisory: sup,
            openDecisionTitle: decision.summary || decision.title,
            openDecisionAt: decision.createdAt,
          }),
          node: coord.threadNode ?? null,
          backend: coord.threadBackend ?? null,
          model: null,
          planProgress: null,
          workersCount: 0,
          activeWorkerCount: 0,
          idleActiveWorkerCount: 0,
          declaredStatus: null,
          derivedSubStatus: null,
          waitingCategory: null,
          waitingSummary: null,
          waitingReason: null,
          unsatisfiedDependencyCount: 0,
          activeDependencyTitles: [],
          watches: [],
          openDecisionCount: 1,
          updatedAt: decision.updatedAt,
          inlineAction: {
            kind: 'decision',
            decisionId: decision.id,
            projectId: project.id,
            businessTaskId: null,
            coordinatorTaskId: coord.id,
            title: decision.title,
            summary: decision.summary,
            options: decision.options,
            createdAt: decision.createdAt,
            feishuBound,
          },
        });
      }

      for (const req of coord.pendingRequests) {
        const observedAt = context.pendingRequestObservedAt.get(coord.id)?.get(`${req.connectionEpoch}:${req.id}`) ?? coord.updatedAt;
        const subStatus = req.kind === 'approval'
          ? 'approval'
          : req.kind === 'permissions'
            ? 'permissions'
            : req.kind === 'question'
              ? 'question'
              : 'native_request';
        const subLabel = subStatus === 'approval'
          ? '协调者审批'
          : subStatus === 'permissions'
            ? '协调者权限'
            : subStatus === 'question'
              ? '协调者提问'
              : '协调者请求';
        const sup: SupervisoryStateView = {
          status: 'needs_decision',
          subStatus,
          subLabel,
          rank: SUPERVISORY_STATUS_META.needs_decision.rank,
          tone: 'warn',
          requiresTriage: true,
          agingSinceAt: observedAt,
          detail: req.prompt,
        };
        items.push({
          id: `coord:req:${coord.id}:${req.id}`,
          kind: 'coordinator_item',
          projectId: project.id,
          projectName: project.name,
          businessTaskId: null,
          actorId: coord.id,
          coordinatorTaskId: coord.id,
          title: `${project.name} · 协调者${subLabel}`,
          sourceLabel: '项目协调者',
          sourceUrl: null,
          version: null,
          supervisory: sup,
          decisionSummary: deriveDecisionSummary({
            supervisory: sup,
            nativeRequestKind: req.kind,
            nativeRequestPrompt: req.prompt,
            nativeRequestAt: observedAt,
          }),
          node: coord.threadNode ?? null,
          backend: coord.threadBackend ?? null,
          model: null,
          planProgress: null,
          workersCount: 0,
          activeWorkerCount: 0,
          idleActiveWorkerCount: 0,
          declaredStatus: null,
          derivedSubStatus: null,
          waitingCategory: null,
          waitingSummary: null,
          waitingReason: null,
          unsatisfiedDependencyCount: 0,
          activeDependencyTitles: [],
          watches: [],
          openDecisionCount: 0,
          updatedAt: coord.updatedAt,
          inlineAction: this.buildNativeRequestAction(coord, req, context.pendingRequestObservedAt.get(coord.id)),
        });
      }

      if (coord.supervisory.status === 'blocked') {
        items.push({
          id: `coord:incident:${coord.id}`,
          kind: 'coordinator_item',
          projectId: project.id,
          projectName: project.name,
          businessTaskId: null,
          actorId: coord.id,
          coordinatorTaskId: coord.id,
          title: `${project.name} · 协调者异常`,
          sourceLabel: '项目协调者',
          sourceUrl: null,
          version: null,
          supervisory: coord.supervisory,
          decisionSummary: coord.decisionSummary,
          node: coord.threadNode ?? null,
          backend: coord.threadBackend ?? null,
          model: null,
          planProgress: planSummaryOf(coord.currentPlan),
          workersCount: 0,
          activeWorkerCount: 0,
          idleActiveWorkerCount: 0,
          declaredStatus: null,
          derivedSubStatus: null,
          waitingCategory: null,
          waitingSummary: null,
          waitingReason: null,
          unsatisfiedDependencyCount: 0,
          activeDependencyTitles: [],
          watches: [],
          openDecisionCount: 0,
          updatedAt: coord.updatedAt,
          inlineAction: this.buildIncidentAction(coord, coord.id, null),
        });
      }
    }

    const counts: Record<SupervisoryStatus, number> = {
      needs_decision: 0,
      blocked: 0,
      in_progress: 0,
      queued_waiting: 0,
      archived: 0,
    };
    for (const item of items) {
      counts[item.supervisory.status]++;
    }

    items.sort((a, b) => {
      if (a.supervisory.rank !== b.supervisory.rank) return b.supervisory.rank - a.supervisory.rank;
      if (a.supervisory.requiresTriage || b.supervisory.requiresTriage) {
        const aAge = a.supervisory.agingSinceAt ?? Infinity;
        const bAge = b.supervisory.agingSinceAt ?? Infinity;
        if (aAge !== bAge) return aAge - bAge;
      }
      if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt;
      return a.id.localeCompare(b.id);
    });

    return {
      counts,
      items,
      coordinators,
      workerSlots: {
        nodes: [...context.workerSlotSnapshot.nodes],
        sharedQueue: [...context.workerSlotSnapshot.sharedQueue],
      },
      recentReceipts: this.buildRecentReceipts(context),
    };
  }

  private buildOverview(tasks: Task[], light: boolean): DashboardOverview {
    const context = this.overviewContext(tasks, light);
    const projected = tasks.map(task => {
      const ownership = context.ownership.get(task.id);
      return this.card(task, context, ownership?.issueId ?? null);
    });
    const tasksByProject = new Map<string, ProjectTaskCard[]>();
    if (!light) {
      for (const card of projected) {
        if (!card.projectId) continue;
        const list = tasksByProject.get(card.projectId);
        if (list) list.push(card);
        else tasksByProject.set(card.projectId, [card]);
      }
    }
    const projects = [...context.projects.values()].sort((a, b) => a.name.localeCompare(b.name)).map(state => {
      const ruleStats = this.projectRuleStats(state.id);
      return {
        id: state.id,
        name: state.name,
        directory: state.directory,
        coordinatorTaskId: state.coordinatorTaskId,
        triageIssueCount: this.filteredTriageIssues(state.id).length,
        activeRuleCount: ruleStats.activeRules,
        activeNoteCount: ruleStats.activeNotes,
        members: light ? [] : state.members,
        tasks: light
          ? []
          : (tasksByProject.get(state.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
      };
    });
    const byTask = new Map(projected.map(task => [task.id, task]));
    const businessByProject = this.store.projects.listAllBusinessTasksByProject();
    const businessById = new Map<string, BusinessTask>();
    const dependentsByTarget = new Map<string, BusinessTaskDependencyView[]>();
    for (const list of businessByProject.values()) {
      for (const task of list) {
        businessById.set(task.id, task);
        if (task.declaredStatus !== 'closed') {
          for (const dep of task.dependencies) {
            if (dep.satisfiedAt !== null) continue;
            const depList = dependentsByTarget.get(dep.dependsOnTaskId);
            const item: BusinessTaskDependencyView = {
              taskId: task.id,
              title: task.title,
              declaredStatus: task.declaredStatus,
              satisfiedAt: null,
            };
            if (depList) depList.push(item);
            else dependentsByTarget.set(dep.dependsOnTaskId, [item]);
          }
        }
      }
    }
    const businessTasks = projects.flatMap(project =>
      (businessByProject.get(project.id) ?? []).map(business =>
        this.buildBusinessTaskCard(
          business,
          project,
          byTask,
          context.openDecisionsByBusinessTask.get(business.id) ?? [],
          {
            completions: context.completions,
            businessById,
            dependentsByTarget,
            oldestUncertainBarrierAt: context.oldestUncertainBarrierAt,
            pendingRequestObservedAt: context.pendingRequestObservedAt,
            slotQueuedByActor: context.slotQueuedByActor,
          },
        ),
      ),
    );
    const decisions = [...context.openDecisionsByActor.values()]
      .flat()
      .filter(decision => context.projects.has(decision.projectId))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const assigned = new Set(businessTasks.flatMap(task => task.workers.map(worker => worker.id)));
    const unassociatedWorkers = projected.filter(task => task.role === 'worker' && !assigned.has(task.id));
    const supervisory = this.buildSupervisoryOverview(context, projects, businessTasks, unassociatedWorkers, byTask);
    const full: DashboardOverview = { tasks: projected, projects, businessTasks, unassociatedWorkers, decisions, supervisory };
    return light ? toWorkbenchOverview(full) : full;
  }

  overview(tasks = this.store.actors.tasks()): DashboardOverview {
    return this.buildOverview(tasks, false);
  }

  workbenchOverview(tasks = this.store.actors.tasks()): DashboardOverview {
    return this.buildOverview(tasks, true);
  }

  projects(tasks = this.store.actors.tasks()): ProjectDashboard[] { return this.overview(tasks).projects; }
  project(projectId: string): ProjectDashboard | null { return this.projects().find(project => project.id === projectId) ?? null; }

  timeline(taskId: string, events: VisibleExecution[] = [], limit = 500, prefetchedInputs?: readonly Inbox[], prefetchedTask?: Task | null): DashboardTimelineEntry[] {
    const task = prefetchedTask !== undefined ? prefetchedTask : this.store.actors.findTask(taskId);
    if (!task) return [];
    const detailEvents: DashboardTimelineEntry[] = events.flatMap(raw => {
      if (raw.kind === 'plan_update') return [];
      const event = dashboardEvent(raw);
      return event ? [{ ...event, id: 'event:' + event.key, phase: null }] : [];
    });
    const rawInputs = prefetchedInputs ?? this.store.mailbox.inputs(taskId);
    const inputs = rawInputs.map((input, index): DashboardTimelineEntry => {
      const categoryLabel = input.provenance.kind === 'agent'
        ? SOURCE_EVENT_CATEGORY_LABELS[input.provenance.category]
        : undefined;
      return {
        id: 'input:' + input.id, seq: -(index + 1), taskId, threadId: null, turnId: null, itemId: null,
        type: 'INPUT', label: input.origin === 'user' ? '用户输入' : (categoryLabel ?? '任务输入'), text: boundedDashboardText(input.message.text), createdAt: input.message.createdAt, phase: null,
      };
    });
    const waiting = task.requests.map((request, index): DashboardTimelineEntry => ({
      id: 'waiting:' + taskId + ':' + index, seq: -(inputs.length + index + 1), taskId, threadId: null, turnId: task.turnId, itemId: null,
      type: request.kind === 'question' ? 'WAITING' : 'BLOCKER', label: request.kind === 'question' ? '等待回答' : '等待审批', text: boundedDashboardText(request.prompt), createdAt: task.updatedAt, phase: null,
    }));
    return [...inputs, ...waiting, ...detailEvents]
      .sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.seq - b.seq)
      .slice(-limit);
  }

  private async readPagedExecutionSource(
    task: Task,
    cursor: ActorHistoryCursor | null,
    fetchCount: number,
  ): Promise<{
    cursor: string;
    history: ExecutionObservation['history'];
    eventsDesc: Array<{ entry: DashboardTimelineEntry; rawSeq: number | null; canonicalIndex: number | null }>;
    hasCanonicalRemainder: boolean;
  }> {
    const taskId = task.id;
    const threadId = task.threadId;
    const ownsCanonical = this.execution.ownsCanonicalHistory(task.threadBackend ?? undefined);
    const useProjection = Boolean(
      threadId === null
      || this.store.actors.hasExecutionEvents(taskId, threadId)
      || !ownsCanonical
      || (cursor !== null && cursor.canonicalIndex === null),
    );

    if (useProjection) {
      const persistedDesc = this.store.actors.readExecutionEventsWindow(taskId, {
        beforeSeq: cursor?.execSeq ?? null,
        limit: fetchCount,
        excludeKinds: ['plan_update'],
      });
      const eventsDesc: Array<{ entry: DashboardTimelineEntry; rawSeq: number | null; canonicalIndex: number | null }> = [];
      const seenKeys = new Set<string>();
      const liveByKey = new Map<string, VisibleExecution>();
      if (cursor === null && threadId !== null) {
        for (const live of this.execution.current(taskId, threadId)) {
          if (live.kind === 'plan_update') continue;
          liveByKey.set(live.key, live);
        }
      }
      for (const raw of persistedDesc) {
        const normalized = normalizeProjectedEvent(raw);
        let chosen: VisibleExecution = normalized;
        if (cursor === null && raw.threadId === threadId) {
          const live = liveByKey.get(raw.key);
          if (live) {
            if (normalized.kind === 'agent_delta' && (live.kind === 'agent_message' || (live.kind === 'agent_delta' && live.text.startsWith(normalized.text)))) {
              chosen = { ...live, seq: normalized.seq };
            }
            liveByKey.delete(raw.key);
          }
        }
        seenKeys.add(`${chosen.threadId}:${chosen.key}`);
        const visible = dashboardEvent(chosen);
        if (!visible) continue;
        eventsDesc.push({
          entry: { ...visible, id: 'event:' + visible.key, phase: null },
          rawSeq: raw.seq,
          canonicalIndex: null,
        });
      }
      if (cursor === null && liveByKey.size > 0) {
        const extraLive = [...liveByKey.values()]
          .sort((a, b) => (b.createdAt ?? Infinity) - (a.createdAt ?? Infinity) || b.seq - a.seq);
        const liveEntries: Array<{ entry: DashboardTimelineEntry; rawSeq: number | null; canonicalIndex: number | null }> = [];
        for (const live of extraLive) {
          if (seenKeys.has(`${live.threadId}:${live.key}`)) continue;
          const visible = dashboardEvent(live);
          if (!visible) continue;
          liveEntries.push({
            entry: { ...visible, id: 'event:' + visible.key, phase: null },
            rawSeq: null,
            canonicalIndex: null,
          });
        }
        if (liveEntries.length) eventsDesc.unshift(...liveEntries);
      }
      return {
        cursor: this.execution.cursor,
        history: { kind: 'available' },
        eventsDesc,
        hasCanonicalRemainder: false,
      };
    }

    const threadBackend = task.threadBackend ?? null;
    const threadNode = task.threadNode ?? null;
    const observation: ExecutionObservation = threadId
      ? await this.execution.read(taskId, threadId, { backend: threadBackend ?? undefined, node: threadNode ?? undefined, store: this.store })
      : { cursor: this.execution.cursor, canonicalTurnIds: [], history: { kind: 'available' }, entries: [] };
    const archived = this.store.actors.readExecutionEvents(taskId)
      .filter(event => event.threadId !== threadId)
      .map(normalizeProjectedEvent);
    const combined = (archived.length ? [...archived, ...observation.entries] : observation.entries)
      .filter(event => event.kind !== 'plan_update')
      .map((event, index) => ({ ...event, seq: index + 1 }));
    const endIdx = cursor?.canonicalIndex !== undefined && cursor.canonicalIndex !== null
      ? Math.min(cursor.canonicalIndex, combined.length)
      : combined.length;
    const startIdx = Math.max(0, endIdx - fetchCount);
    const eventsDesc: Array<{ entry: DashboardTimelineEntry; rawSeq: number | null; canonicalIndex: number | null }> = [];
    for (let idx = endIdx - 1; idx >= startIdx; idx--) {
      const visible = dashboardEvent(combined[idx]!);
      if (!visible) continue;
      eventsDesc.push({
        entry: { ...visible, id: 'event:' + visible.key, phase: null },
        rawSeq: null,
        canonicalIndex: idx,
      });
    }
    return {
      cursor: observation.cursor,
      history: observation.history,
      eventsDesc,
      hasCanonicalRemainder: startIdx > 0,
    };
  }

  private mergeActorHistoryWindow(
    task: Task,
    cursor: ActorHistoryCursor | null,
    limit: number,
    execSource: {
      eventsDesc: Array<{ entry: DashboardTimelineEntry; rawSeq: number | null; canonicalIndex: number | null }>;
      hasCanonicalRemainder: boolean;
    },
  ): {
    messages: DashboardMessageItem[];
    timeline: DashboardTimelineEntry[];
    pageInfo: DashboardHistoryPageInfo;
    fallbackInputs: Inbox[];
    fallbackOutputs: Outbox[];
  } {
    const taskId = task.id;
    const fetchCount = limit + 1;
    const inDesc = this.store.mailbox.inputsWindow(taskId, { beforeSeq: cursor?.inSeq ?? null, limit: fetchCount });
    const outDescRaw = this.store.mailbox.sentByActorWindow(taskId, { beforeSeq: cursor?.outSeq ?? null, limit: fetchCount });
    const outboxDesc = this.store.outbox.visibleOutputsWindow(taskId, { beforeSeq: cursor?.outboxSeq ?? null, limit: fetchCount });

    const inIds = new Set(inDesc.map(item => item.id));
    const outDesc = outDescRaw.filter(item => !inIds.has(item.id));
    const execDesc = execSource.eventsDesc;

    const execTimes = assignDescendingExecutionTimestamps(execDesc);

    let pIn = 0;
    let pOut = 0;
    let pOutbox = 0;
    let pExec = 0;

    const chosenIn: Inbox[] = [];
    const chosenOut: Inbox[] = [];
    const chosenOutbox: Outbox[] = [];
    const chosenExec: DashboardTimelineEntry[] = [];

    let nextInSeq = cursor?.inSeq ?? null;
    let nextOutSeq = cursor?.outSeq ?? null;
    let nextOutboxSeq = cursor?.outboxSeq ?? null;
    let nextExecSeq = cursor?.execSeq ?? null;
    let nextCanonicalIndex = cursor?.canonicalIndex ?? null;

    let popped = 0;
    while (popped < limit) {
      let bestSource = -1;
      let bestTime = -Infinity;
      let bestSeq = -Infinity;

      if (pIn < inDesc.length) {
        const t = inDesc[pIn]!.message.createdAt;
        const s = inDesc[pIn]!.seq;
        if (t > bestTime || (t === bestTime && s > bestSeq)) {
          bestSource = 0; bestTime = t; bestSeq = s;
        }
      }
      if (pOut < outDesc.length) {
        const t = outDesc[pOut]!.message.createdAt;
        const s = outDesc[pOut]!.seq;
        if (t > bestTime || (t === bestTime && s > bestSeq)) {
          bestSource = 1; bestTime = t; bestSeq = s;
        }
      }
      if (pOutbox < outboxDesc.length) {
        const t = outboxDesc[pOutbox]!.created_at;
        const s = outboxDesc[pOutbox]!.seq;
        if (t > bestTime || (t === bestTime && s > bestSeq)) {
          bestSource = 2; bestTime = t; bestSeq = s;
        }
      }
      if (pExec < execDesc.length) {
        const t = execTimes[pExec]!;
        const s = execDesc[pExec]!.entry.seq;
        if (t > bestTime || (t === bestTime && s >= bestSeq)) {
          bestSource = 3; bestTime = t; bestSeq = s;
        }
      }

      if (bestSource === -1) break;
      if (bestSource === 0) {
        const row = inDesc[pIn++]!;
        chosenIn.push(row);
        nextInSeq = row.seq;
      } else if (bestSource === 1) {
        const row = outDesc[pOut++]!;
        chosenOut.push(row);
        nextOutSeq = row.seq;
      } else if (bestSource === 2) {
        const row = outboxDesc[pOutbox++]!;
        chosenOutbox.push(row);
        nextOutboxSeq = row.seq;
      } else {
        const row = execDesc[pExec++]!;
        chosenExec.push(row.entry);
        if (row.rawSeq !== null) nextExecSeq = row.rawSeq;
        if (row.canonicalIndex !== null) nextCanonicalIndex = row.canonicalIndex;
      }
      popped++;
    }

    nextInSeq = finalizeWindowSourceCursor(nextInSeq, pIn, inDesc.length, inDesc.length, fetchCount);
    nextOutSeq = finalizeWindowSourceCursor(nextOutSeq, pOut, outDesc.length, outDescRaw.length, fetchCount);
    nextOutboxSeq = finalizeWindowSourceCursor(nextOutboxSeq, pOutbox, outboxDesc.length, outboxDesc.length, fetchCount);
    if (pExec >= execDesc.length && execDesc.length < fetchCount && !execSource.hasCanonicalRemainder) {
      if (nextCanonicalIndex !== null) nextCanonicalIndex = EXHAUSTED_SOURCE_CURSOR;
      else nextExecSeq = EXHAUSTED_SOURCE_CURSOR;
    }

    const hasMore =
      pIn < inDesc.length
      || pOut < outDesc.length
      || pOutbox < outboxDesc.length
      || pExec < execDesc.length
      || execSource.hasCanonicalRemainder;

    const titles = this.createTitleLookup(new Map([[taskId, resolveStructuredActorTitle({
      id: taskId,
      role: task.source.kind === 'coordinator' ? 'coordinator' : 'worker',
      explicitTitle: task.source.kind === 'dispatch' ? task.source.title : undefined,
    })]]));
    const messages = this.buildTaskMessages(
      taskId,
      chosenIn.slice().reverse(),
      chosenOut.slice().reverse(),
      chosenOutbox.slice().reverse(),
      titles,
    );

    const timeline = chosenExec.slice().reverse();
    if (cursor === null && task.requests.length > 0) {
      const waiting = task.requests.map((request, index): DashboardTimelineEntry => ({
        id: 'waiting:' + taskId + ':' + index,
        seq: -(index + 1),
        taskId,
        threadId: null,
        turnId: task.turnId,
        itemId: null,
        type: request.kind === 'question' ? 'WAITING' : 'BLOCKER',
        label: request.kind === 'question' ? '等待回答' : '等待审批',
        text: boundedDashboardText(request.prompt),
        createdAt: task.updatedAt,
        phase: null,
      }));
      timeline.push(...waiting);
    }

    const nextCursor = hasMore
      ? encodeCursor({
        v: 1,
        inSeq: nextInSeq,
        outSeq: nextOutSeq,
        outboxSeq: nextOutboxSeq,
        execSeq: nextExecSeq,
        canonicalIndex: nextCanonicalIndex,
      })
      : null;

    return {
      messages,
      timeline,
      pageInfo: {
        hasMore,
        nextCursor,
        limit,
        returnedCount: messages.length + timeline.length,
      },
      fallbackInputs: messages.length === 0 ? chosenIn.slice().reverse() : [],
      fallbackOutputs: messages.length === 0 ? chosenOutbox.slice().reverse() : [],
    };
  }

  private appendDecisionMilestones(target: SupervisoryMilestone[], decisions: readonly ProjectDecision[]): void {
    for (const d of decisions) {
      if (d.status === 'open') {
        target.push({
          id: `ms:decision:open:${d.id}`,
          kind: 'decision',
          badge: '待拍板',
          tone: 'warn',
          actorId: d.coordinatorTaskId,
          actorTitle: '项目协调者',
          text: d.summary ? `${d.title} — ${cleanSummarySentence(d.summary, 240)}` : d.title,
          createdAt: d.createdAt,
        });
      } else {
        const res = d.resolution;
        const statusText = d.status === 'dismissed' ? '已忽略' : '已拍板';
        let detailParts: Array<string | null> = [d.title];
        if (res?.kind === 'resolved') {
          const optLabel = res.selectedOptionLabel
            ?? (res.selectedOptionId ? d.options.find(opt => opt.id === res.selectedOptionId)?.label : undefined);
          detailParts = [
            d.title,
            optLabel ? `方案：${optLabel}` : null,
            res.note ? `备注：${cleanSummarySentence(res.note, 200)}` : null,
          ];
        } else if (res?.kind === 'dismissed') {
          detailParts = [
            d.title,
            res.reason ? `原因：${cleanSummarySentence(res.reason, 200)}` : null,
          ];
        }
        target.push({
          id: `ms:decision:closed:${d.id}`,
          kind: 'decision',
          badge: statusText,
          tone: d.status === 'dismissed' ? 'calm' : 'ok',
          actorId: d.coordinatorTaskId,
          actorTitle: formatDecisionActorLabel(res?.actor),
          text: detailParts.filter(Boolean).join(' · '),
          createdAt: res?.at ?? d.updatedAt,
        });
      }
    }
  }

  private appendCompletionMilestones(target: SupervisoryMilestone[], card: ProjectTaskCard): void {
    const seen = new Set<string>();
    const pushCompleted = (
      id: string,
      outcome: WorkerCompletionOutcome,
      summary: string,
      deliverables: Deliverable[],
      completedAt: number,
    ) => {
      const dedupeKey = JSON.stringify([completedAt, outcome, summary]);
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      const badge = outcome === 'delivered'
        ? '执行者完工'
        : outcome === 'superseded'
          ? '执行者已被替代'
          : '执行者终止';
      const fallbackText = outcome === 'delivered'
        ? '已正式完工交付'
        : outcome === 'superseded'
          ? '已被后续执行者替代'
          : '已终止执行';
      target.push({
        id,
        kind: 'delivery',
        badge,
        tone: outcome === 'delivered' ? 'info' : 'calm',
        actorId: card.id,
        actorTitle: card.displayTitle,
        text: boundedDashboardText(summary || fallbackText),
        ...(deliverables.length > 0 ? { deliverables } : {}),
        createdAt: completedAt,
      });
    };
    if (card.completion.kind === 'completed') {
      pushCompleted(
        `ms:comp:cur:${card.id}:${card.completion.at}`,
        card.completion.outcome,
        card.completion.summary,
        card.completion.deliveryReferences,
        card.completion.at,
      );
    }
    for (const item of card.completionHistory) {
      pushCompleted(
        `ms:comp:hist:${card.id}:${item.at}:${item.operationId}`,
        item.outcome,
        item.summary,
        item.deliveryReferences,
        item.at,
      );
    }
  }

  private buildActorMilestones(
    card: ProjectTaskCard,
    decisions: readonly ProjectDecision[],
  ): SupervisoryMilestone[] {
    const items: SupervisoryMilestone[] = [];
    this.appendDecisionMilestones(items, decisions);
    this.appendCompletionMilestones(items, card);
    items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return items.slice(0, MILESTONE_LIMIT);
  }

  private buildBusinessMilestones(
    business: BusinessTask,
    workers: readonly ProjectTaskCard[],
    decisions: readonly ProjectDecision[],
    titles: TitleLookup,
  ): SupervisoryMilestone[] {
    const items: SupervisoryMilestone[] = [];
    for (const change of business.history) {
      const authorTitle = titles.resolve(change.authorTaskId) ?? change.authorTaskId;
      if (change.kind === 'created') {
        items.push({
          id: `ms:biz:${business.id}:v${change.version}`,
          kind: 'lifecycle',
          badge: '任务建档',
          tone: 'calm',
          actorId: change.authorTaskId,
          actorTitle: authorTitle,
          text: business.title,
          createdAt: change.at,
        });
      } else if (change.kind === 'assigned') {
        const workerId = change.workerTaskId ?? '';
        const workerTitle = workerId ? (titles.resolve(workerId) ?? workerId) : '未知执行者';
        items.push({
          id: `ms:biz:${business.id}:v${change.version}`,
          kind: 'lifecycle',
          badge: '委派执行者',
          tone: 'calm',
          actorId: change.authorTaskId,
          actorTitle: authorTitle,
          text: `指派执行者：${workerTitle}`,
          createdAt: change.at,
        });
      } else if (change.kind === 'closed') {
        const outcome = change.closureOutcome ?? 'delivered';
        const outcomeLabel = closureOutcomeLabel(outcome);
        items.push({
          id: `ms:biz:${business.id}:v${change.version}`,
          kind: 'lifecycle',
          badge: outcomeLabel,
          tone: outcome === 'delivered' ? 'ok' : 'calm',
          actorId: change.authorTaskId,
          actorTitle: authorTitle,
          text: boundedDashboardText(change.summary || outcomeLabel),
          createdAt: change.at,
        });
      } else if (change.kind === 'reopened') {
        items.push({
          id: `ms:biz:${business.id}:v${change.version}`,
          kind: 'lifecycle',
          badge: '重新打开',
          tone: 'info',
          actorId: change.authorTaskId,
          actorTitle: authorTitle,
          text: boundedDashboardText(change.summary || '任务已重新打开'),
          createdAt: change.at,
        });
      } else if (change.kind === 'dependency_resolved') {
        items.push({
          id: `ms:biz:${business.id}:v${change.version}`,
          kind: 'lifecycle',
          badge: '前置依赖就绪',
          tone: 'info',
          actorId: change.authorTaskId,
          actorTitle: authorTitle,
          text: boundedDashboardText(change.summary || '前置依赖任务均已关闭，自动恢复为开放状态'),
          createdAt: change.at,
        });
      } else {
        const statusText = change.declaredStatus ? declaredStatusLabel(change.declaredStatus) : '状态更新';
        const tone: SupervisoryMilestone['tone'] = change.declaredStatus === 'blocked' ? 'err' : 'calm';
        items.push({
          id: `ms:biz:${business.id}:v${change.version}`,
          kind: 'lifecycle',
          badge: change.declaredStatus ? `状态：${statusText}` : '任务更新',
          tone,
          actorId: change.authorTaskId,
          actorTitle: authorTitle,
          text: boundedDashboardText(change.summary || statusText),
          createdAt: change.at,
        });
      }
    }

    this.appendDecisionMilestones(items, decisions);
    for (const w of workers) this.appendCompletionMilestones(items, w);

    items.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
    return items.slice(0, MILESTONE_LIMIT);
  }

  async taskDetailPage(taskId: string, options: TaskDetailPageOptions = {}): Promise<DashboardTaskDetail | null> {
    const task = this.store.actors.findTask(taskId);
    if (!task) return null;
    const limit = clampPageLimit(options.limit, DEFAULT_HISTORY_PAGE_LIMIT);
    const threadBackend = task.threadBackend ?? null;
    const threadNode = task.threadNode ?? null;
    const execSource = await this.readPagedExecutionSource(task, null, limit + 1);
    const current = this.store.actors.findTask(taskId);
    if (!current) return null;
    if (current.threadId !== task.threadId || (current.threadBackend ?? null) !== threadBackend || (current.threadNode ?? null) !== threadNode) {
      return this.taskDetailPage(taskId, options);
    }

    const { card, ownership } = this.buildSingleActorCard(current);
    const page = this.mergeActorHistoryWindow(current, null, limit, execSource);
    const decisions = ownership?.role === 'coordinator'
      ? this.store.projects.listDecisions(ownership.projectId).slice(-100)
      : [];
    const deliveryAudit = buildDeliveryAuditFromData(
      this.store.mailbox.auditData(taskId),
      this.store.outbox.auditData(taskId, RETIRED_BINDING_ERROR_LIST),
    );
    const milestones = this.buildActorMilestones(card, decisions);
    const directChat = this.loadDirectChatForActor(current);
    const diagnostics = this.store.diagnostics().filter(row => row.scope === taskId || row.scope.endsWith(':' + taskId));

    return {
      task: card,
      threadId: current.threadId,
      projectId: ownership?.projectId ?? null,
      inputs: options.compact ? page.fallbackInputs : page.fallbackInputs,
      outputs: options.compact ? page.fallbackOutputs : page.fallbackOutputs,
      messages: page.messages,
      directChat,
      decisions,
      milestones,
      deliveryAudit,
      cursor: execSource.cursor,
      history: execSource.history,
      events: [],
      timeline: page.timeline,
      diagnostics,
      pageInfo: page.pageInfo,
    };
  }

  async taskHistoryPage(taskId: string, options: HistoryPageOptions): Promise<DashboardTaskHistoryPage | null> {
    const task = this.store.actors.findTask(taskId);
    if (!task) return null;
    const decoded = decodeActorHistoryCursor(options.before);
    if (!decoded) throw new Error('无效的历史游标');
    const limit = clampPageLimit(options.limit, DEFAULT_HISTORY_PAGE_LIMIT);
    const execSource = await this.readPagedExecutionSource(task, decoded, limit + 1);
    const page = this.mergeActorHistoryWindow(task, decoded, limit, execSource);
    return {
      messages: page.messages,
      timeline: page.timeline,
      pageInfo: page.pageInfo,
    };
  }

  async taskDetail(taskId: string, tasks?: Task[]): Promise<DashboardTaskDetail | null> {
    const task = tasks ? tasks.find(candidate => candidate.id === taskId) ?? null : this.store.actors.findTask(taskId);
    if (!task) return null;
    const threadBackend = task.threadBackend ?? null;
    const threadNode = task.threadNode ?? null;
    const observation: ExecutionObservation = task.threadId
      ? await this.execution.read(taskId, task.threadId, { backend: threadBackend ?? undefined, node: threadNode ?? undefined, store: this.store })
      : { cursor: this.execution.cursor, canonicalTurnIds: [], history: { kind: 'available' }, entries: [] };
    const current = this.store.actors.findTask(taskId);
    if (!current) return null;
    if (current.threadId !== task.threadId || (current.threadBackend ?? null) !== threadBackend || (current.threadNode ?? null) !== threadNode) {
      return this.taskDetail(taskId);
    }
    const archived = this.store.actors.readExecutionEvents(taskId)
      .filter(event => event.threadId !== task.threadId)
      .map(normalizeProjectedEvent);
    const entries = archived.length
      ? [...archived, ...observation.entries].map((event, index) => ({ ...event, seq: index + 1 }))
      : observation.entries;
    const { card, ownership } = this.buildSingleActorCard(current);
    const inputs = this.store.mailbox.inputs(taskId);
    const sent = this.store.mailbox.sentByActor(taskId);
    const outputs = this.store.outbox.outputs(taskId);
    const decisions = ownership?.role === 'coordinator'
      ? this.store.projects.listDecisions(ownership.projectId).slice(-100)
      : [];
    const initialTitles = new Map<string, string>();
    if (tasks) {
      for (const item of tasks) {
        initialTitles.set(item.id, resolveStructuredActorTitle({
          id: item.id,
          role: item.source.kind === 'coordinator' ? 'coordinator' : 'worker',
          explicitTitle: item.source.kind === 'dispatch' ? item.source.title : undefined,
        }));
      }
    } else {
      initialTitles.set(taskId, card.displayTitle);
    }
    const titles = this.createTitleLookup(initialTitles);
    const messages = this.buildTaskMessages(taskId, inputs, sent, outputs, titles);
    const directChat = projectDirectChat(inputs, outputs, entries);
    const milestones = this.buildActorMilestones(card, decisions);
    return {
      task: card,
      threadId: current.threadId,
      projectId: ownership?.projectId ?? null,
      inputs,
      outputs,
      messages,
      directChat,
      decisions,
      milestones,
      deliveryAudit: buildDeliveryAudit(inputs, outputs),
      cursor: observation.cursor,
      history: observation.history,
      events: entries.flatMap(event => { const visible = dashboardEvent(event); return visible ? [visible] : []; }),
      timeline: this.timeline(taskId, entries, 500, inputs, current),
      diagnostics: this.store.diagnostics().filter(row => row.scope === taskId || row.scope.endsWith(':' + taskId)),
    };
  }

  private async assembleBusinessTimeline(
    business: BusinessTask,
    rawById: Map<string, Task>,
    titles: TitleLookup,
    roleFor: (actorId: string) => 'coordinator' | 'worker' | null,
    collectAudit: boolean,
  ): Promise<{
    timeline: BusinessTimelineEntry[];
    coordinatorInputs: Inbox[];
    allWorkerInputs: Inbox[];
    allWorkerOutputs: Outbox[];
    workerDirectChats: Record<string, DirectChatMessage[]>;
  }> {
    const timeline: BusinessTimelineEntry[] = [];
    const refIds = new Set<string>([business.coordinatorTaskId, ...business.workerTaskIds]);
    for (const change of business.history) {
      refIds.add(change.authorTaskId);
      if (change.kind === 'assigned' && change.workerTaskId) refIds.add(change.workerTaskId);
    }
    titles.prefetch(refIds);

    for (const change of business.history) {
      const authorTitle = titles.resolve(change.authorTaskId) ?? change.authorTaskId;
      let label: string;
      let text: string;
      if (change.kind === 'created') {
        label = '创建业务任务';
        text = business.title;
      } else if (change.kind === 'assigned') {
        const workerId = change.workerTaskId ?? '';
        const workerTitle = workerId ? (titles.resolve(workerId) ?? workerId) : '未知执行者';
        label = '指派 Worker';
        text = workerId ? `${workerTitle} (${workerId})` : workerTitle;
      } else if (change.kind === 'closed') {
        const outcomeLabel = closureOutcomeLabel(change.closureOutcome ?? 'delivered');
        label = '任务结单';
        text = change.summary ? `${outcomeLabel} · ${change.summary}` : outcomeLabel;
      } else if (change.kind === 'reopened') {
        label = '重新打开';
        text = change.summary || '任务已重新打开';
      } else if (change.kind === 'dependency_resolved') {
        label = '前置依赖就绪';
        text = change.summary || '前置依赖任务均已关闭，自动恢复为开放状态';
      } else {
        const statusText = change.declaredStatus ? declaredStatusLabel(change.declaredStatus) : '更新';
        label = '任务更新';
        text = change.summary ? `${statusText} · ${change.summary}` : statusText;
      }
      timeline.push({
        id: `biz:${business.id}:v${change.version}`,
        kind: 'lifecycle',
        actorId: change.authorTaskId,
        actorTitle: authorTitle,
        actorRole: roleFor(change.authorTaskId),
        type: 'PHASE',
        eventKind: change.kind,
        label,
        text: boundedDashboardText(text),
        turnId: null,
        createdAt: change.at,
        seq: change.version,
      });
    }

    const allWorkerInputs: Inbox[] = [];
    const allWorkerOutputs: Outbox[] = [];
    const workerDirectChats: Record<string, DirectChatMessage[]> = {};
    const seenAgentMessages = new Set<string>();
    const seenUserInputs = new Set<string>();

    const pushAgentMessage = (item: Inbox) => {
      if (item.provenance.kind !== 'agent_message' || seenAgentMessages.has(item.id)) return;
      seenAgentMessages.add(item.id);
      const fromActorId = item.provenance.fromTaskId;
      const toActorId = item.provenance.toTaskId;
      const fromActorTitle = titles.resolve(fromActorId) ?? fromActorId;
      const toActorTitle = titles.resolve(toActorId) ?? toActorId;
      timeline.push({
        id: `msg:${item.id}`,
        kind: 'agent_message',
        actorId: fromActorId,
        actorTitle: fromActorTitle,
        actorRole: roleFor(fromActorId),
        type: 'INPUT',
        eventKind: 'agent_message',
        label: '协作消息',
        text: boundedDashboardText(item.message.text),
        turnId: null,
        createdAt: item.message.createdAt,
        seq: item.seq,
        meta: {
          fromActorId,
          fromActorTitle,
          toActorId,
          toActorTitle,
          status: item.status,
          disposition: classifyInboxDelivery(item),
          channel: 'agent',
        },
      });
    };

    const pushUserInput = (item: Inbox) => {
      if (item.provenance.kind !== 'user' || seenUserInputs.has(item.id)) return;
      seenUserInputs.add(item.id);
      const channel: DashboardMessageChannel = item.id.startsWith('dashboard:') ? 'dashboard' : 'feishu';
      const actorTitle = titles.resolve(item.task_id) ?? item.task_id;
      timeline.push({
        id: `input:${item.id}`,
        kind: 'user_input',
        actorId: item.task_id,
        actorTitle,
        actorRole: roleFor(item.task_id),
        type: 'INPUT',
        eventKind: 'user',
        label: channel === 'dashboard' ? '工作台输入' : '用户输入',
        text: boundedDashboardText(item.message.text),
        turnId: null,
        createdAt: item.message.createdAt,
        seq: item.seq,
        meta: {
          channel,
          status: item.status,
          disposition: classifyInboxDelivery(item),
        },
      });
    };

    const userInputMessageId = business.source.kind === 'user_input' ? business.source.messageId : null;
    const workerReportInputId = business.source.kind === 'worker_report' ? business.source.inputId : null;
    const coordinatorInputs = this.store.mailbox.coordinatorBusinessUserInputs(
      business.coordinatorTaskId,
      business.id,
      userInputMessageId,
      workerReportInputId,
    );
    for (const item of coordinatorInputs) pushUserInput(item);

    for (const workerId of business.workerTaskIds) {
      const workerTask = rawById.get(workerId);
      if (!workerTask) continue;
      const workerTitle = titles.resolve(workerId) ?? workerId;
      const inputs = this.store.mailbox.inputs(workerId);
      const sent = this.store.mailbox.sentByActor(workerId);
      const outputs = collectAudit ? this.store.outbox.outputs(workerId) : [];
      if (collectAudit) {
        allWorkerInputs.push(...inputs);
        allWorkerOutputs.push(...outputs);
      }

      for (const item of inputs) {
        if (item.provenance.kind === 'agent_message') pushAgentMessage(item);
        else if (item.provenance.kind === 'user') pushUserInput(item);
        if (classifyInboxDelivery(item) === 'uncertain_barrier') {
          timeline.push({
            id: `gate:barrier:${workerId}:${item.id}`,
            kind: 'gate',
            actorId: workerId,
            actorTitle: workerTitle,
            actorRole: 'worker',
            type: 'BLOCKER',
            eventKind: 'uncertain_barrier',
            label: '未确认投递屏障',
            text: boundedDashboardText(item.error ? `${item.error} · ${item.message.text}` : item.message.text),
            turnId: workerTask.turnId,
            createdAt: item.message.createdAt,
            seq: item.seq,
            meta: {
              status: item.status,
              disposition: 'uncertain_barrier',
            },
          });
        }
      }

      for (const item of sent) {
        if (item.provenance.kind === 'agent_message') pushAgentMessage(item);
      }

      const isActiveWorker = workerTask.status === 'running' || workerTask.executionStatus === 'running';
      const hasExecutedTurn = workerTask.turnId !== null
        || workerTask.lastHandledTurnId !== null
        || workerTask.executionStatus === 'completed'
        || workerTask.executionStatus === 'interrupted';
      const ownsCanonical = this.execution.ownsCanonicalHistory(workerTask.threadBackend ?? undefined);
      const latestTurnId = workerTask.lastHandledTurnId ?? workerTask.turnId;
      const liveForThread = workerTask.threadId ? this.execution.current(workerId, workerTask.threadId) : [];
      const hasLiveLatestTurn = latestTurnId !== null && liveForThread.some(event => event.turnId === latestTurnId);
      const needsCanonicalRead = Boolean(
        workerTask.threadId
        && (
          isActiveWorker
          || (
            business.declaredStatus !== 'closed'
            && workerTask.status !== 'paused'
            && workerTask.status !== 'failed'
            && hasExecutedTurn
            && !this.store.actors.isCompleted(workerId)
            && !hasLiveLatestTurn
            && !this.store.actors.hasExecutionEvents(workerId, workerTask.threadId)
            && ownsCanonical
          )
        ),
      );
      let visibleEntries: VisibleExecution[];
      if (needsCanonicalRead && workerTask.threadId) {
        const obs = await this.execution.read(workerId, workerTask.threadId, {
          backend: workerTask.threadBackend ?? undefined,
          node: workerTask.threadNode ?? undefined,
          store: this.store,
          includeArchived: true,
        });
        visibleEntries = obs.entries;
      } else {
        const persisted = this.store.actors.readExecutionEvents(workerId).map(normalizeProjectedEvent);
        const merged = new Map<string, VisibleExecution>(
          persisted.map(event => [`${event.threadId}:${event.key}`, event]),
        );
        for (const live of this.execution.current(workerId)) {
          merged.set(`${live.threadId}:${live.key}`, live);
        }
        visibleEntries = [...merged.values()];
      }

      if (collectAudit) {
        workerDirectChats[workerId] = projectDirectChat(inputs, outputs, visibleEntries);
      }

      for (const raw of visibleEntries) {
        if (raw.kind === 'plan_update') continue;
        const event = dashboardEvent(raw);
        if (!event) continue;
        timeline.push({
          id: `exec:${workerId}:${event.threadId}:${event.key}`,
          kind: 'execution',
          actorId: workerId,
          actorTitle: workerTitle,
          actorRole: 'worker',
          type: event.type,
          eventKind: event.kind,
          label: event.label,
          text: event.text,
          turnId: event.turnId,
          createdAt: event.createdAt,
          seq: event.seq,
          meta: { threadId: event.threadId },
        });
      }

      workerTask.requests.forEach((request, index) => {
        timeline.push({
          id: `gate:req:${workerId}:${request.id}`,
          kind: 'gate',
          actorId: workerId,
          actorTitle: workerTitle,
          actorRole: 'worker',
          type: request.kind === 'question' ? 'WAITING' : 'BLOCKER',
          eventKind: request.kind,
          label: request.kind === 'question' ? '等待回答' : '等待审批',
          text: boundedDashboardText(request.prompt),
          turnId: request.turnId || workerTask.turnId,
          createdAt: workerTask.updatedAt,
          seq: index + 1,
          meta: {
            requestId: request.id,
            requestKind: request.kind,
            connectionEpoch: request.connectionEpoch,
            threadId: request.threadId,
          },
        });
      });
    }

    timeline.sort(compareBusinessEntries);
    return { timeline, coordinatorInputs, allWorkerInputs, allWorkerOutputs, workerDirectChats };
  }

  async businessTaskDetail(
    businessTaskId: string,
    tasks?: Task[],
    options?: { limit?: number },
  ): Promise<DashboardBusinessTaskDetail | null> {
    const business = this.store.projects.findBusinessTask(businessTaskId);
    if (!business) return null;
    const cursor = this.execution.cursor;
    const projectState = this.store.projects.dashboardProject(business.projectId);
    if (!projectState) return null;

    const relevantIds = [business.coordinatorTaskId, ...business.workerTaskIds];
    const rawById = tasks
      ? new Map(tasks.map(task => [task.id, task]))
      : this.store.actors.tasksByIds(relevantIds);
    const cardsById = new Map<string, ProjectTaskCard>();
    const rolesById = new Map<string, 'coordinator' | 'worker'>();
    const initialTitles = new Map<string, string>();
    for (const id of relevantIds) {
      const task = rawById.get(id);
      if (!task) continue;
      const { card, ownership } = this.buildSingleActorCard(task);
      cardsById.set(id, card);
      if (ownership) rolesById.set(id, ownership.role);
      initialTitles.set(id, card.displayTitle);
    }

    const decisions = this.store.projects.listDecisions(business.projectId, { businessTaskId: business.id }).slice(-100);
    const openBizDecisions = decisions.filter(decision => decision.status === 'open');
    const businessTask = this.buildBusinessTaskCard(
      business,
      projectState,
      cardsById,
      openBizDecisions,
    );
    const coordinator = cardsById.get(business.coordinatorTaskId) ?? null;
    const workers = business.workerTaskIds
      .map(id => cardsById.get(id))
      .filter((card): card is ProjectTaskCard => card !== undefined);

    const roleFor = (actorId: string): 'coordinator' | 'worker' | null =>
      rolesById.get(actorId) ?? (actorId === business.coordinatorTaskId ? 'coordinator' : null);

    const titles = this.createTitleLookup(initialTitles);
    const { timeline, allWorkerInputs, allWorkerOutputs, workerDirectChats } = await this.assembleBusinessTimeline(
      business,
      rawById,
      titles,
      roleFor,
      true,
    );

    const directChats: Record<string, DirectChatMessage[]> = { ...workerDirectChats };
    const coordinatorTask = rawById.get(business.coordinatorTaskId);
    if (coordinatorTask) {
      directChats[business.coordinatorTaskId] = this.loadDirectChatForActor(coordinatorTask);
    }

    const milestones = this.buildBusinessMilestones(
      business,
      workers,
      decisions,
      titles,
    );

    const pageLimit = options?.limit !== undefined ? clampPageLimit(options.limit, 120) : BUSINESS_TIMELINE_LIMIT;
    const hasMore = timeline.length > pageLimit;
    const boundedTimeline = hasMore ? timeline.slice(-pageLimit) : timeline;
    const oldest = boundedTimeline[0];
    const pageInfo: DashboardHistoryPageInfo | undefined = options?.limit !== undefined
      ? {
        hasMore,
        nextCursor: hasMore && oldest ? encodeCursor({ v: 1, beforeAt: oldest.createdAt, beforeSeq: oldest.seq, beforeId: oldest.id }) : null,
        limit: pageLimit,
        returnedCount: boundedTimeline.length,
      }
      : undefined;

    return {
      businessTask,
      coordinator,
      workers,
      decisions,
      milestones,
      directChats,
      cursor,
      deliveryAudit: buildDeliveryAudit(allWorkerInputs, allWorkerOutputs),
      timeline: boundedTimeline,
      ...(pageInfo ? { pageInfo } : {}),
    };
  }

  async businessTaskHistoryPage(businessTaskId: string, options: HistoryPageOptions): Promise<DashboardBusinessHistoryPage | null> {
    const business = this.store.projects.findBusinessTask(businessTaskId);
    if (!business) return null;
    const decoded = decodeBusinessHistoryCursor(options.before);
    if (!decoded) throw new Error('无效的历史游标');
    const limit = clampPageLimit(options.limit, 120);
    const relevantIds = [business.coordinatorTaskId, ...business.workerTaskIds];
    const rawById = this.store.actors.tasksByIds(relevantIds);
    const initialTitles = new Map<string, string>();
    for (const [id, task] of rawById) {
      initialTitles.set(id, resolveStructuredActorTitle({
        id,
        role: task.source.kind === 'coordinator' ? 'coordinator' : 'worker',
        explicitTitle: task.source.kind === 'dispatch' ? task.source.title : undefined,
      }));
    }
    const titles = this.createTitleLookup(initialTitles);
    const roleFor = (actorId: string): 'coordinator' | 'worker' | null =>
      actorId === business.coordinatorTaskId ? 'coordinator' : (rawById.has(actorId) ? 'worker' : null);
    const { timeline } = await this.assembleBusinessTimeline(business, rawById, titles, roleFor, false);
    const older = timeline.filter(entry => isBeforeBusinessCursor(entry, decoded));
    const hasMore = older.length > limit;
    const slice = hasMore ? older.slice(-limit) : older;
    const oldest = slice[0];
    return {
      timeline: slice,
      pageInfo: {
        hasMore,
        nextCursor: hasMore && oldest ? encodeCursor({ v: 1, beforeAt: oldest.createdAt, beforeSeq: oldest.seq, beforeId: oldest.id }) : null,
        limit,
        returnedCount: slice.length,
      },
    };
  }
}
