import { LiveExecution, type ExecutionObservation } from './live-execution.js';
import {
  buildDeliveryAudit,
  buildDeliveryAuditFromData,
  classifyInboxDelivery,
  classifyOutboxDelivery,
  deriveActorOperational,
  deriveActorPlanView,
  deriveBusinessRollup,
  RETIRED_BINDING_ERROR_LIST,
  type ActorOperationalView,
  type ActorPlanView,
  type BusinessRollupView,
  type DeliveryAuditSummary,
  type InboxDisposition,
  type InterruptCardSummary,
  type NextReminderSummary,
  type OutboxDisposition,
} from './view-model.js';
import {
  presentTaskSource,
  type BusinessTask,
  type PendingRequest,
  type ProjectDecision,
  type ProjectState,
  type Task,
  type TaskCompletionLedger,
  type WatchdogStallState,
  type WatchdogStatusSource,
} from '../domain.js';
import { normalizeExecutionNode } from '../execution.js';
import { parseStoredExecutionPlan, type VisibleExecution } from '../execution-events.js';
import type { ActorDeliveryAlertCounts, ControlPlaneStore, DashboardProjectMeta, DiagnosticEntry, Inbox, NextActorReminder, Outbox, ProjectIssueRef } from '../storage/index.js';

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

export interface DashboardBusinessTaskDetail {
  businessTask: BusinessTaskCard;
  coordinator: ProjectTaskCard | null;
  workers: ProjectTaskCard[];
  decisions: ProjectDecision[];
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
}

export interface DashboardExecutionIdentity {
  backend: string;
  node: string;
  model: string;
  reasoningEffort: string;
}

export interface ProjectDashboard {
  id: string;
  name: string;
  directory: string;
  coordinatorTaskId: string;
  members: ProjectState['members'];
  tasks: ProjectTaskCard[];
}

export interface BusinessWorkerRow {
  id: string;
  title: string;
  role: 'worker';
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  formalCompletion: 'open' | 'delivered' | 'terminated';
  summary: { kind: DashboardWorkSummary['kind']; source: string; text: string; at: number | null };
  updatedAt: number;
  threadNode?: string | null;
  execution: DashboardExecutionIdentity | null;
  watchdog: WatchdogStallState | null;
  currentPlan: ActorPlanView | null;
  operational: ActorOperationalView;
}

export interface BusinessTaskCard {
  id: BusinessTask['id'];
  projectId: string;
  title: string;
  source: BusinessTask['source'];
  lifecycle: BusinessTask['lifecycle'];
  version: number;
  owner: { taskId: string; title: string };
  project: Pick<ProjectDashboard, 'id' | 'name' | 'directory'>;
  workers: BusinessWorkerRow[];
  openDecisions: ProjectDecision[];
  counts: {
    taskStatus: Record<Task['status'], number>;
    executionStatus: Record<Task['executionStatus'], number>;
    formalCompletion: Record<BusinessWorkerRow['formalCompletion'], number>;
  };
  rollup: BusinessRollupView;
  updatedAt: number;
}

export interface DashboardOverview {
  tasks: ProjectTaskCard[];
  projects: ProjectDashboard[];
  businessTasks: BusinessTaskCard[];
  unassociatedWorkers: ProjectTaskCard[];
  decisions: ProjectDecision[];
}

const compactText = (value: string) => value.length > 240 ? value.slice(0, 240) + '…' : value;
function businessWorker(task: ProjectTaskCard): BusinessWorkerRow {
  const work = task.workSummary;
  const summary: BusinessWorkerRow['summary'] = work.kind === 'event'
    ? { kind: work.kind, source: '最近可见事件 · ' + work.event.label, text: compactText(work.event.text), at: work.event.createdAt }
    : work.kind === 'waiting'
      ? { kind: work.kind, source: '等待或阻塞原因', text: compactText(work.text), at: null }
      : { kind: work.kind, source: '无可用记录', text: '', at: null };
  return {
    id: task.id, title: compactText(task.title), role: 'worker', status: task.status, executionStatus: task.executionStatus,
    formalCompletion: task.lifecycle.kind === 'completed' ? task.lifecycle.outcome : 'open', summary, updatedAt: task.updatedAt,
    threadNode: task.threadNode, execution: task.execution, watchdog: task.watchdog, currentPlan: task.currentPlan, operational: task.operational,
  };
}

export interface DashboardTaskDetail {
  threadId: string | null;
  task: ProjectTaskCard | null;
  projectId: string | null;
  inputs: Inbox[];
  outputs: Outbox[];
  messages: DashboardMessageItem[];
  decisions: ProjectDecision[];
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
  const compactTasks = overview.tasks.map(compactCard);
  const compactById = new Map(compactTasks.map(card => [card.id, card]));
  const compactBusinessTasks = overview.businessTasks.map(biz => ({
    ...biz,
    workers: biz.workers.map(worker => ({
      ...worker,
      operational: compactOperational(worker.operational, false),
      summary: { kind: 'no-record' as const, source: '', text: '', at: null },
    })),
  }));
  return {
    tasks: compactTasks,
    projects: overview.projects.map(project => ({
      id: project.id,
      name: project.name,
      directory: project.directory,
      coordinatorTaskId: project.coordinatorTaskId,
      members: [],
      tasks: [],
    })),
    businessTasks: compactBusinessTasks,
    unassociatedWorkers: overview.unassociatedWorkers.map(card => compactById.get(card.id) ?? compactCard(card)),
    decisions: overview.decisions,
  };
}

function eventType(event: Pick<VisibleExecution, 'kind' | 'label' | 'text'>): DashboardEventType {
  if (event.kind === 'agent_delta' || event.kind === 'agent_start') return 'NARRATIVE';
  if (event.kind === 'agent_message') return event.label === '最终回答' ? 'OUTPUT' : 'NARRATIVE';
  if (event.kind === 'tool_start' || event.kind === 'tool_end') return 'TOOL_CALL';
  if (event.kind === 'error') return event.label.includes('重试') ? 'RETRY' : 'BLOCKER';
  if (event.kind === 'turn_status' && /wait|pending|idle|等待|阻塞/i.test(event.text)) return 'WAITING';
  return 'PHASE';
}

export function dashboardEvent(event: VisibleExecution): DashboardExecutionEvent | null {
  if (event.kind === 'tool_output') return null;
  if (event.kind === 'plan_update') {
    return { ...event, type: 'PHASE', text: boundedDashboardText(event.text) } as DashboardExecutionEvent;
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
  filteredOutboxCounts: Map<string, number>;
  openDecisionsByActor: Map<string, ProjectDecision[]>;
  openDecisionsByBusinessTask: Map<string, ProjectDecision[]>;
  completions: Map<string, TaskCompletionLedger>;
  latestEvents: Map<string, VisibleExecution>;
  liveLatestByActorThread: Map<string, VisibleExecution>;
  latestPlans: Map<string, VisibleExecution>;
  livePlansByActorThread: Map<string, VisibleExecution>;
  interruptCards: Map<string, InterruptCardSummary[]>;
  nextReminders: Map<string, NextActorReminder>;
  taskTitles: Map<string, string>;
  watchdogStates: ReadonlyMap<string, WatchdogStallState>;
}

interface TitleLookup {
  resolve(actorId: string | null): string | null;
  prefetch(actorIds: Iterable<string | null | undefined>): void;
}

function normalizeProjectedEvent(event: VisibleExecution): VisibleExecution {
  return event.kind === 'agent_start' ? { ...event, kind: 'agent_delta' } : event;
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
  constructor(
    private readonly store: ControlPlaneStore,
    private readonly execution = new LiveExecution(),
    private readonly watchdog?: WatchdogStatusSource,
  ) {}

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
        const taskSource: Task['source'] = src.role === 'coordinator'
          ? { kind: 'coordinator', projectId: src.projectId, prompt: src.prompt }
          : { kind: 'dispatch', projectId: src.projectId, prompt: src.prompt, dispatchedAt: src.dispatchedAt ?? 0 };
        cache.set(id, presentTaskSource(taskSource, 200).title);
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
    const filteredOutboxCounts = light ? new Map<string, number>() : this.store.outbox.filteredNoGroupCountsByActor();
    const openDecisionsByActor = this.store.projects.openDecisionsByActor();
    const openDecisionsByBusinessTask = this.store.projects.openDecisionsByBusinessTask();
    const completions = this.store.actors.allCompletions();
    const latestEvents = light ? new Map<string, VisibleExecution>() : this.store.actors.latestExecutionEventsByActor();
    const liveLatestByActorThread = light ? new Map<string, VisibleExecution>() : this.execution.latestLiveByActorThread();
    const latestPlans = this.store.actors.latestPlanEventsByActor();
    const livePlansByActorThread = this.execution.latestLivePlansByActorThread();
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
      taskTitles.set(task.id, presentTaskSource(task.source, 200).title);
    }
    const watchdogStates = this.watchdog?.snapshot() ?? new Map<string, WatchdogStallState>();
    return {
      tasks, projects, issueRefs, ownership, coordinatorChatIds, deliveryAlerts, filteredOutboxCounts,
      openDecisionsByActor, openDecisionsByBusinessTask, completions, latestEvents, liveLatestByActorThread,
      latestPlans, livePlansByActorThread, interruptCards, nextReminders, taskTitles, watchdogStates,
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
    const failedInputCount = this.store.mailbox.failedInputCount(task.id);
    const filteredOutboxCount = this.store.outbox.filteredNoGroupCount(task.id);
    const openDecisions = projectId && role === 'coordinator'
      ? this.store.projects.listDecisions(projectId, { statuses: ['open'] })
      : [];
    const watchdog = this.watchdog?.get(task.id) ?? null;
    const card = this.assembleCard(task, {
      projectId,
      role,
      issueId,
      issue,
      coordinatorChatId,
      latestActivity,
      completion,
      interruptCards,
      nextReminder,
      uncertainBarrierCount,
      failedInputCount,
      filteredOutboxCount,
      openDecisions,
      watchdog,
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
  ): BusinessTaskCard {
    const workers = business.workerTaskIds.map(id => {
      const task = byTask.get(id);
      if (!task || task.projectId !== project.id || task.role !== 'worker') {
        throw new Error('Inconsistent business task Worker assignment');
      }
      return businessWorker(task);
    });
    const counts: BusinessTaskCard['counts'] = {
      taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
      executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
      formalCompletion: { open: 0, delivered: 0, terminated: 0 },
    };
    for (const worker of workers) {
      counts.taskStatus[worker.status]++;
      counts.executionStatus[worker.executionStatus]++;
      counts.formalCompletion[worker.formalCompletion]++;
    }
    const rollup = deriveBusinessRollup(business.lifecycle, workers.map(worker => worker.operational), openDecisions.length);
    const updatedAt = Math.max(business.updatedAt, ...workers.map(worker => worker.updatedAt));
    return {
      id: business.id,
      projectId: project.id,
      title: business.title,
      source: business.source,
      lifecycle: business.lifecycle,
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
      latestActivity: VisibleExecution | null;
      completion: TaskCompletionLedger;
      interruptCards: InterruptCardSummary[];
      nextReminder: NextReminderSummary | null;
      uncertainBarrierCount: number;
      failedInputCount: number;
      filteredOutboxCount: number;
      openDecisions: ProjectDecision[];
      watchdog: WatchdogStallState | null;
      planEvent: VisibleExecution | null;
    },
  ): ProjectTaskCard {
    const visibleActivity = params.latestActivity ? dashboardEvent(params.latestActivity) : null;
    const waiting = task.requests.map(request => `${request.kind}: ${boundedDashboardText(request.prompt)}`);
    const waitingReason = waiting[0] ?? (task.reason ? boundedDashboardText(task.reason) : null) ?? (task.recovery.lastError ? boundedDashboardText(task.recovery.lastError) : null);
    const workSummary: DashboardWorkSummary = visibleActivity ? { kind: 'event', event: visibleActivity }
      : waitingReason ? { kind: 'waiting', text: waitingReason, createdAt: null } : { kind: 'no-record' };
    const source = presentTaskSource(task.source, 200);
    const profile = task.workerExecution?.profile ?? null;
    const execution = profile
      ? { backend: profile.backend, node: normalizeExecutionNode(profile.node), model: profile.model, reasoningEffort: profile.reasoningEffort }
      : null;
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
    const formalCompletion = params.completion.lifecycle.kind === 'completed' ? params.completion.lifecycle.outcome : 'open';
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
    });
    const currentPlan = deriveActorPlanView(params.planEvent, operational, task.turnId);
    return {
      completion: params.completion.lifecycle,
      completionHistory: params.completion.completionHistory,
      id: task.id,
      projectId: params.projectId,
      role: params.role,
      title: source.title,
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
    const completion = context.completions.get(task.id) ?? {
      taskId: task.id, projectId: null, lifecycle: { kind: 'open' as const }, completionHistory: [], predecessorTaskId: null,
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
      latestActivity,
      completion,
      interruptCards,
      nextReminder,
      uncertainBarrierCount: alerts?.uncertainBarrierCount ?? 0,
      failedInputCount: alerts?.failedInputCount ?? 0,
      filteredOutboxCount: context.filteredOutboxCounts.get(task.id) ?? 0,
      openDecisions: context.openDecisionsByActor.get(task.id) ?? [],
      watchdog: context.watchdogStates.get(task.id) ?? null,
      planEvent,
    });
  }

  private buildOverview(tasks: Task[], light: boolean): DashboardOverview {
    const context = this.overviewContext(tasks, light);
    const projected = tasks.map(task => {
      const ownership = context.ownership.get(task.id);
      return this.card(task, context, ownership?.issueId ?? null);
    });
    const tasksByProject = new Map<string, ProjectTaskCard[]>();
    for (const card of projected) {
      if (!card.projectId) continue;
      const list = tasksByProject.get(card.projectId);
      if (list) list.push(card);
      else tasksByProject.set(card.projectId, [card]);
    }
    const projects = [...context.projects.values()].sort((a, b) => a.name.localeCompare(b.name)).map(state => ({
      id: state.id, name: state.name, directory: state.directory, coordinatorTaskId: state.coordinatorTaskId,
      members: state.members,
      tasks: (tasksByProject.get(state.id) ?? []).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
    }));
    const byTask = new Map(projected.map(task => [task.id, task]));
    const businessByProject = this.store.projects.listAllBusinessTasksByProject();
    const businessTasks = projects.flatMap(project =>
      (businessByProject.get(project.id) ?? []).map(business =>
        this.buildBusinessTaskCard(business, project, byTask, context.openDecisionsByBusinessTask.get(business.id) ?? []),
      ),
    );
    const decisions = [...context.openDecisionsByActor.values()]
      .flat()
      .filter(decision => context.projects.has(decision.projectId))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const assigned = new Set(businessTasks.flatMap(task => task.workers.map(worker => worker.id)));
    const full: DashboardOverview = { tasks: projected, projects, businessTasks, unassociatedWorkers: projected.filter(task => task.role === 'worker' && !assigned.has(task.id)), decisions };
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
    const inputs = rawInputs.map((input, index): DashboardTimelineEntry => ({
      id: 'input:' + input.id, seq: -(index + 1), taskId, threadId: null, turnId: null, itemId: null,
      type: 'INPUT', label: input.origin === 'user' ? '用户输入' : '任务输入', text: boundedDashboardText(input.message.text), createdAt: input.message.createdAt, phase: null,
    }));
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

    const titles = this.createTitleLookup(new Map([[taskId, presentTaskSource(task.source, 200).title]]));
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
    const diagnostics = this.store.diagnostics().filter(row => row.scope === taskId || row.scope.endsWith(':' + taskId));

    return {
      task: card,
      threadId: current.threadId,
      projectId: ownership?.projectId ?? null,
      inputs: options.compact ? page.fallbackInputs : page.fallbackInputs,
      outputs: options.compact ? page.fallbackOutputs : page.fallbackOutputs,
      messages: page.messages,
      decisions,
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
      for (const item of tasks) initialTitles.set(item.id, presentTaskSource(item.source, 200).title);
    } else {
      initialTitles.set(taskId, presentTaskSource(current.source, 200).title);
    }
    const titles = this.createTitleLookup(initialTitles);
    return {
      task: card,
      threadId: current.threadId,
      projectId: ownership?.projectId ?? null,
      inputs,
      outputs,
      messages: this.buildTaskMessages(taskId, inputs, sent, outputs, titles),
      decisions,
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
    allWorkerInputs: Inbox[];
    allWorkerOutputs: Outbox[];
  }> {
    const timeline: BusinessTimelineEntry[] = [];
    const refIds = new Set<string>([business.coordinatorTaskId, ...business.workerTaskIds]);
    for (const change of business.history) {
      refIds.add(change.authorTaskId);
      if (change.kind === 'assigned') refIds.add(change.taskId);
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
        const workerTitle = titles.resolve(change.taskId) ?? change.taskId;
        label = '指派 Worker';
        text = `${workerTitle} (${change.taskId})`;
      } else {
        label = '状态变更';
        const stateText = change.lifecycle.kind === 'historical'
          ? (change.lifecycle.outcome === 'delivered' ? '已交付' : '已终止')
          : '激活';
        text = `${stateText} · ${change.lifecycle.summary}`;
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

    const manualSourceMessageId = business.source.kind === 'manual' ? business.source.messageId : null;
    const receivedGoalInputId = business.source.kind === 'received-goal' ? business.source.inputId : null;
    const coordinatorInputs = this.store.mailbox.coordinatorBusinessUserInputs(
      business.coordinatorTaskId,
      business.id,
      manualSourceMessageId,
      receivedGoalInputId,
    );
    for (const item of coordinatorInputs) pushUserInput(item);

    for (const workerId of business.workerTaskIds) {
      const workerTask = rawById.get(workerId);
      if (!workerTask) continue;
      const workerTitle = titles.resolve(workerId) ?? workerId;
      const inputs = this.store.mailbox.inputs(workerId);
      const sent = this.store.mailbox.sentByActor(workerId);
      if (collectAudit) {
        allWorkerInputs.push(...inputs);
        allWorkerOutputs.push(...this.store.outbox.outputs(workerId));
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
            business.lifecycle.kind === 'active'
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
    return { timeline, allWorkerInputs, allWorkerOutputs };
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
      initialTitles.set(id, card.title);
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
    const { timeline, allWorkerInputs, allWorkerOutputs } = await this.assembleBusinessTimeline(
      business,
      rawById,
      titles,
      roleFor,
      true,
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
    for (const [id, task] of rawById) initialTitles.set(id, presentTaskSource(task.source, 200).title);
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
