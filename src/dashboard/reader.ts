import { LiveExecution, type ExecutionObservation } from './live-execution.js';
import {
  deriveActorOperational,
  deriveActorPlanView,
  deriveBusinessRollup,
  deriveCleanActorTitle,
  type ActorOperationalView,
  type ActorPlanView,
  type BusinessRollupView,
  type InterruptCardSummary,
  type NextReminderSummary,
} from './view-model.js';
import {
  buildBusinessDisplayModel,
  buildIssueLookup,
  buildTaskDisplayModel,
  type BusinessDisplayModel,
  type IssueLookupEntry,
  type IssueLookupMap,
  type TaskDisplayModel,
} from './presentation.js';
import {
  currentCycleWorkerIds,
  presentTaskSource,
  type BusinessDeliveryState,
  type BusinessTask,
  type DecisionInterrupt,
  type DispatchContextManifest,
  type ProjectState,
  type Task,
  type TaskCompletionLedger,
  type TrustLevel,
  type TrustSource,
  type WatchdogStallState,
  type WatchdogStatusSource,
  type WorkerAccessMode,
} from '../domain.js';
import { projectDecisionForDashboard, type DecisionPresentation } from '../decision-content.js';
import {
  allowedReasoningEfforts,
  defaultExecutionCapabilities,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  type ExecutionProfile,
  type ReasoningEffort,
} from '../execution.js';
import {
  isSummaryExecutionEvent,
  parseStoredExecutionPlan,
  summaryExecutionEventKinds,
  type VisibleExecution,
} from '../execution-events.js';
import type { ControlPlaneStore, DiagnosticEntry, Inbox, Outbox } from '../storage/index.js';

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

export interface WorkerToolSpan {
  id: string;
  name: string;
  summary: string;
  status: 'running' | 'completed' | 'failed';
  startedAt: number | null;
  endedAt: number | null;
  durationMs: number | null;
}

export interface WorkerPredecessorHandoffView {
  taskId: string;
  shortCode: string | null;
  node: string | null;
  outcome: string;
  errorSummary: string | null;
  carriedArtifacts: string[];
}

export interface ProjectTaskCard {
  id: string;
  shortCode?: string | null;
  predecessorTaskId?: string | null;
  reassignedFromShortCode?: string | null;
  reassignedToTaskId?: string | null;
  reassignedToShortCode?: string | null;
  predecessorHandoff?: WorkerPredecessorHandoffView | null;
  toolSpans?: WorkerToolSpan[];
  projectId: string | null;
  role: 'coordinator' | 'worker' | null;
  title: string;
  displayTitle: string;
  rawPrompt?: string;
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
  requests: { kind: string; prompt: string; isBlocking?: boolean }[];
  recovery: Task['recovery'];
  createdAt: number;
  updatedAt: number;
  completion: TaskCompletionLedger['lifecycle'];
  completionHistory: TaskCompletionLedger['completionHistory'];
  execution: DashboardExecutionIdentity | null;
  accessMode?: WorkerAccessMode;
  dispatchContext?: DispatchContextManifest | null;
  interruptCards: InterruptCardSummary[];
  nextReminder: NextReminderSummary | null;
  watchdog: WatchdogStallState | null;
  currentPlan: ActorPlanView | null;
  operational: ActorOperationalView;
  display?: TaskDisplayModel;
}

export interface DashboardExecutionIdentity {
  backend: string;
  node: string;
  model: string;
  reasoningEffort: string;
  allowedEfforts: ReasoningEffort[];
  supportsMidTurnSteer?: boolean;
  defersSteerDuringNativeRequest?: boolean;
}

export interface DirectChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number | null;
  channel?: 'dashboard' | 'feishu' | 'other';
  status?: string;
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
  shortCode?: string | null;
  predecessorTaskId?: string | null;
  reassignedFromShortCode?: string | null;
  reassignedToTaskId?: string | null;
  reassignedToShortCode?: string | null;
  predecessorHandoff?: WorkerPredecessorHandoffView | null;
  toolSpans?: WorkerToolSpan[];
  title: string;
  displayTitle: string;
  role: 'worker';
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  formalCompletion: 'open' | 'delivered' | 'terminated';
  deliveryReady?: boolean;
  createdAt?: number;
  completedAt?: number | null;
  assignedInCurrentCycle?: boolean;
  summary: { kind: DashboardWorkSummary['kind']; source: string; text: string; at: number | null };
  updatedAt: number;
  threadNode?: string | null;
  execution: DashboardExecutionIdentity | null;
  accessMode?: WorkerAccessMode;
  dispatchContext?: DispatchContextManifest | null;
  watchdog: WatchdogStallState | null;
  currentPlan: ActorPlanView | null;
  operational: ActorOperationalView;
  completionSummary?: string | null;
  deliveryReferences?: readonly string[];
  display?: TaskDisplayModel;
}

export interface PendingNativeApprovalSummary {
  id: string;
  requestId: string;
  taskId: string;
  taskTitle: string;
  projectId: string | null;
  businessTaskId: BusinessTask['id'] | null;
  kind: 'approval' | 'permissions';
  prompt: string;
  method: string;
  epoch: string;
  threadId: string;
  turnId: string;
  chatId: string | null;
  cardId: string | null;
  expiresAt: number | null;
  updatedAt: number;
}

export type DashboardDecision = DecisionInterrupt & { presentation: DecisionPresentation };

function toDashboardDecision(decision: DecisionInterrupt): DashboardDecision {
  return {
    ...decision,
    presentation: projectDecisionForDashboard(decision),
  };
}

export interface BusinessTaskCard {
  id: BusinessTask['id'];
  projectId: string;
  title: string;
  source: BusinessTask['source'];
  lifecycle: BusinessTask['lifecycle'];
  version: number;
  deliveryState?: BusinessDeliveryState;
  deliveryStateAt?: number | null;
  trustLevel?: TrustLevel;
  trustSource?: TrustSource;
  openDecision?: DashboardDecision | null;
  recentDecisions?: DashboardDecision[];
  owner: { taskId: string; title: string };
  project: Pick<ProjectDashboard, 'id' | 'name' | 'directory'>;
  workers: BusinessWorkerRow[];
  counts: {
    taskStatus: Record<Task['status'], number>;
    executionStatus: Record<Task['executionStatus'], number>;
    formalCompletion: Record<BusinessWorkerRow['formalCompletion'], number>;
  };
  rollup: BusinessRollupView;
  updatedAt: number;
  display?: BusinessDisplayModel;
}

export interface DashboardOverview {
  tasks: ProjectTaskCard[];
  projects: ProjectDashboard[];
  businessTasks: BusinessTaskCard[];
  unassociatedWorkers: ProjectTaskCard[];
  openDecisions: DashboardDecision[];
  recentDecisions: DashboardDecision[];
  pendingNativeApprovals: PendingNativeApprovalSummary[];
}

export interface DashboardInbox {
  openDecisions: DashboardDecision[];
  recentDecisions: DashboardDecision[];
  pendingNativeApprovals: PendingNativeApprovalSummary[];
  businessTasks: BusinessTaskCard[];
}

const compactText = (value: string) => value.length > 240 ? value.slice(0, 240) + '…' : value;
const boundedReceiptText = (value: string) => value.length > 8_192 ? value.slice(0, 8_192) + '\n…' : value;
function sanitizeToolFirstLine(value: string): string {
  const firstLine = (value || '').split(/\r?\n/, 1)[0]?.trim() ?? '';
  return compactText(firstLine);
}

function extractToolSpans(events: readonly VisibleExecution[], fallbackEndAt: number | null): WorkerToolSpan[] {
  const byKey = new Map<string, WorkerToolSpan>();
  const ordered: WorkerToolSpan[] = [];
  for (const ev of events) {
    if (ev.kind !== 'tool_start' && ev.kind !== 'tool_end') continue;
    const spanId = ev.itemId || ev.key;
    const safeSummary = sanitizeToolFirstLine(ev.text || '');
    let span = byKey.get(spanId);
    if (!span) {
      const startedAt = ev.createdAt ?? null;
      const endedAt = ev.kind === 'tool_end' ? (ev.createdAt ?? fallbackEndAt) : null;
      span = {
        id: spanId,
        name: ev.label || '工具调用',
        summary: safeSummary,
        status: ev.kind === 'tool_end'
          ? (/fail|error|exit code [1-9]|exit [1-9]|失败|超时/i.test(ev.label + ' ' + safeSummary) ? 'failed' : 'completed')
          : 'running',
        startedAt,
        endedAt,
        durationMs: startedAt != null && endedAt != null ? Math.max(0, endedAt - startedAt) : null,
      };
      byKey.set(spanId, span);
      ordered.push(span);
    } else {
      if (ev.label) span.name = ev.label;
      if (safeSummary) span.summary = safeSummary;
      if (ev.kind === 'tool_end') {
        span.status = /fail|error|exit code [1-9]|exit [1-9]|失败|超时/i.test((ev.label || '') + ' ' + safeSummary) ? 'failed' : 'completed';
        span.endedAt = ev.createdAt ?? fallbackEndAt;
        if (span.startedAt != null && span.endedAt != null) {
          span.durationMs = Math.max(0, span.endedAt - span.startedAt);
        }
      }
    }
  }
  return ordered.slice(-24);
}

function businessWorker(task: ProjectTaskCard, assignedInCurrentCycle = true): BusinessWorkerRow {
  const work = task.workSummary;
  const summary: BusinessWorkerRow['summary'] = work.kind === 'event'
    ? { kind: work.kind, source: '最近可见事件 · ' + work.event.label, text: compactText(work.event.text), at: work.event.createdAt }
    : work.kind === 'waiting'
      ? { kind: work.kind, source: '等待或阻塞原因', text: compactText(work.text), at: null }
      : { kind: work.kind, source: '无可用记录', text: '', at: null };
  const completionSummary = task.lifecycle.kind === 'completed' ? task.lifecycle.summary : null;
  const deliveryReferences = task.lifecycle.kind === 'completed' ? task.lifecycle.deliveryReferences : [];
  const deliveryReady = task.lifecycle.kind === 'completed' ? task.lifecycle.deliveryReady : false;
  const completedAt = task.lifecycle.kind === 'completed' ? task.lifecycle.at : null;
  return {
    id: task.id,
    ...(task.shortCode ? { shortCode: task.shortCode } : {}),
    ...(task.predecessorTaskId ? { predecessorTaskId: task.predecessorTaskId } : {}),
    ...(task.reassignedFromShortCode ? { reassignedFromShortCode: task.reassignedFromShortCode } : {}),
    ...(task.reassignedToTaskId ? { reassignedToTaskId: task.reassignedToTaskId } : {}),
    ...(task.reassignedToShortCode ? { reassignedToShortCode: task.reassignedToShortCode } : {}),
    ...(task.predecessorHandoff ? { predecessorHandoff: task.predecessorHandoff } : {}),
    ...(task.toolSpans && task.toolSpans.length > 0 ? { toolSpans: task.toolSpans } : {}),
    title: compactText(task.title), displayTitle: task.displayTitle, role: 'worker', status: task.status, executionStatus: task.executionStatus,
    formalCompletion: task.lifecycle.kind === 'completed' ? task.lifecycle.outcome : 'open',
    deliveryReady,
    createdAt: task.createdAt,
    completedAt,
    assignedInCurrentCycle,
    summary, updatedAt: task.updatedAt,
    threadNode: task.threadNode,
    execution: task.execution,
    ...(task.accessMode ? { accessMode: task.accessMode } : {}),
    ...(task.dispatchContext !== undefined ? { dispatchContext: task.dispatchContext } : {}),
    watchdog: task.watchdog, currentPlan: task.currentPlan, operational: task.operational,
    completionSummary,
    deliveryReferences,
    display: task.display,
  };
}

export interface DashboardTaskDetail {
  threadId: string | null;
  task: ProjectTaskCard | null;
  projectId: string | null;
  inputs: Inbox[];
  outputs: Outbox[];
  directChat: DirectChatMessage[];
  currentPlan: ActorPlanView | null;
  cursor: string;
  history: ExecutionObservation['history'];
  events: DashboardExecutionEvent[];
  timeline: DashboardTimelineEntry[];
  diagnostics: DiagnosticEntry[];
}

const DIRECT_CHAT_LIMIT = 40;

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
    const channel: DirectChatMessage['channel'] = input.id.startsWith('web:') || input.id.startsWith('dashboard:')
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
    if (out.kind !== 'explicit_group' || out.status === 'dropped') continue;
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

type DashboardOwnership = { projectId: string; role: 'coordinator' | 'worker'; issueId?: string };
type DashboardIssueRef = IssueLookupEntry & { id: string };
interface DashboardProjectState {
  id: string;
  name: string;
  directory: string;
  coordinatorTaskId: string;
  members: ProjectState['members'];
  issues: DashboardIssueRef[];
}
interface DashboardContext {
  tasks: Task[];
  states: Map<string, DashboardProjectState>;
  ownership: Map<string, DashboardOwnership>;
  coordinatorChatIds: Map<string, string | null>;
  issueLookups: Map<string, IssueLookupMap>;
  issuesById: Map<string, Map<string, DashboardIssueRef>>;
}
interface OverviewAuxMaps {
  completionStats: Map<string, string>;
  openInterruptCards: Map<string, InterruptCardSummary[]>;
  nextReminders: Map<string, NextReminderSummary>;
  eeSeqByActor: Map<string, number>;
  latestPlans: Map<string, VisibleExecution>;
  livePlansByActorThread: Map<string, VisibleExecution>;
  coordinatorReasoningEfforts: Map<string, ReasoningEffort>;
  businessTasksSig: string;
  issuesSig: string;
  decisionsSig: string;
}
interface CachedTaskCard {
  key: string;
  activity: VisibleExecution | null;
  summary: VisibleExecution | null;
  card: ProjectTaskCard;
  summaryText: string | null;
}
interface CachedBusinessCard {
  key: string;
  workerCards: ProjectTaskCard[];
  card: BusinessTaskCard;
}
interface CachedPersistedEvents {
  threadId: string | null;
  maxSeq: number;
  activity: VisibleExecution | null;
  summary: VisibleExecution | null;
  summaryLoaded: boolean;
}
interface CachedOverview {
  dataVersion: number;
  localChanges: number;
  fingerprint: string;
  cursor: string;
  planRevision: number;
  watchdogRevision: number;
  coordinatorExecKey: string;
  value: DashboardOverview;
}

const EMPTY_ISSUE_LOOKUP: IssueLookupMap = new Map();
const EMPTY_INTERRUPT_CARDS: InterruptCardSummary[] = [];
const normalizeEvent = (event: VisibleExecution): VisibleExecution => (
  event.kind === 'agent_start' ? { ...event, kind: 'agent_delta' } : event
);

export class ProjectDashboardReader {
  private overviewCache: CachedOverview | null = null;
  private cachedCompletionSig: string | null = null;
  private cachedCompletionStats = new Map<string, string>();
  private cachedEeSig: string | null = null;
  private cachedEeSeqByActor = new Map<string, number>();
  private cachedLatestPlans = new Map<string, VisibleExecution>();
  private cachedBusinessTasksSig: string | null = null;
  private cachedBusinessTasksByProject = new Map<string, BusinessTask[]>();
  private readonly persistedEventCache = new Map<string, CachedPersistedEvents>();
  private readonly cardCache = new Map<string, CachedTaskCard>();
  private readonly businessCardCache = new Map<string, CachedBusinessCard>();

  constructor(
    private readonly store: ControlPlaneStore,
    private readonly execution = new LiveExecution(),
    private readonly dataDir: string | null = null,
    private readonly watchdog?: WatchdogStatusSource,
    private readonly coordinatorExecutionSource?: ExecutionProfile | (() => ExecutionProfile | null) | null,
  ) {}

  private resolveCoordinatorExecution(): ExecutionProfile | null {
    if (!this.coordinatorExecutionSource) return null;
    return typeof this.coordinatorExecutionSource === 'function'
      ? this.coordinatorExecutionSource()
      : this.coordinatorExecutionSource;
  }

  private resolveLatestPlan(task: Task, aux?: OverviewAuxMaps): VisibleExecution | null {
    if (task.threadId === null) return null;
    const live = aux
      ? (aux.livePlansByActorThread.get(`${task.id}\0${task.threadId}`) ?? null)
      : this.execution.latestLivePlan(task.id, task.threadId);
    const persisted = aux
      ? (aux.latestPlans.get(task.id) ?? null)
      : this.store.actors.latestPlanEvent(task.id, task.threadId);
    return selectLatestPlanEvent(live, persisted);
  }

  invalidate(): void {
    this.overviewCache = null;
  }

  private context(tasks: Task[], scanAllProjects = false): DashboardContext {
    const states = new Map<string, DashboardProjectState>();
    const ownership = new Map<string, DashboardOwnership>();
    const byId = new Map(tasks.map(task => [task.id, task]));
    if (scanAllProjects) {
      for (const projectId of this.store.projects.projectIds()) {
        const state = this.store.projects.dashboardProject(projectId);
        if (!state) continue;
        states.set(projectId, state);
        for (const member of state.members) {
          ownership.set(member.taskId, {
            projectId,
            role: member.role,
            ...(member.issueId !== undefined ? { issueId: member.issueId } : {}),
          });
        }
      }
    } else {
      for (const task of tasks) {
        const member = this.store.actors.membership(task.id);
        if (!member) continue;
        ownership.set(task.id, member);
        if (!states.has(member.projectId)) {
          const state = this.store.projects.dashboardProject(member.projectId);
          if (state) states.set(member.projectId, state);
        }
      }
    }
    const coordinatorChatIds = new Map<string, string | null>();
    const issueLookups = new Map<string, IssueLookupMap>();
    const issuesById = new Map<string, Map<string, DashboardIssueRef>>();
    for (const [projectId, state] of states) {
      const coordinator = byId.get(state.coordinatorTaskId) ?? this.store.actors.findTask(state.coordinatorTaskId);
      coordinatorChatIds.set(projectId, coordinator?.chatId ?? null);
      issueLookups.set(projectId, buildIssueLookup(state.issues));
      issuesById.set(projectId, new Map(state.issues.map(issue => [issue.id, issue])));
    }
    return { tasks, states, ownership, coordinatorChatIds, issueLookups, issuesById };
  }

  private resolveLatestEvents(
    task: Task,
    eeSeqByActor?: Map<string, number>,
  ): { latestActivity: VisibleExecution | null; latestSummary: VisibleExecution | null } {
    if (task.threadId === null) return { latestActivity: null, latestSummary: null };
    const liveActivity = this.execution.latestPublished(task.id, task.threadId, null);
    let latestActivity = liveActivity;
    if (!latestActivity) {
      if (eeSeqByActor) {
        const maxSeq = eeSeqByActor.get(task.id) ?? 0;
        let cached = this.persistedEventCache.get(task.id);
        if (!cached || cached.threadId !== task.threadId || cached.maxSeq !== maxSeq) {
          const persisted = maxSeq > 0 ? this.store.actors.latestExecutionEvent(task.id, task.threadId) : null;
          cached = {
            threadId: task.threadId,
            maxSeq,
            activity: persisted ? normalizeEvent(persisted) : null,
            summary: null,
            summaryLoaded: false,
          };
          this.persistedEventCache.set(task.id, cached);
        }
        latestActivity = cached.activity;
      } else {
        latestActivity = this.execution.latestPublished(task.id, task.threadId, this.store);
      }
    }
    if (latestActivity && isSummaryExecutionEvent(latestActivity)) {
      return { latestActivity, latestSummary: latestActivity };
    }
    const liveSummary = this.execution.latestSummaryPublished(task.id, task.threadId, null);
    if (liveSummary) return { latestActivity, latestSummary: liveSummary };
    if (eeSeqByActor) {
      const maxSeq = eeSeqByActor.get(task.id) ?? 0;
      let cached = this.persistedEventCache.get(task.id);
      if (!cached || cached.threadId !== task.threadId || cached.maxSeq !== maxSeq) {
        cached = {
          threadId: task.threadId,
          maxSeq,
          activity: latestActivity,
          summary: null,
          summaryLoaded: false,
        };
        this.persistedEventCache.set(task.id, cached);
      }
      if (!cached.summaryLoaded) {
        const persisted = maxSeq > 0
          ? this.store.actors.latestExecutionEvent(task.id, task.threadId, {
            kinds: summaryExecutionEventKinds,
            nonEmptyText: true,
          })
          : null;
        cached.summary = persisted ? normalizeEvent(persisted) : null;
        cached.summaryLoaded = true;
      }
      return { latestActivity, latestSummary: cached.summary };
    }
    return { latestActivity, latestSummary: this.execution.latestSummaryPublished(task.id, task.threadId, this.store) };
  }

  private card(
    task: Task,
    context: DashboardContext,
    issueId: string | null = null,
    summaryTexts?: Map<string, string | null>,
    aux?: OverviewAuxMaps,
  ): ProjectTaskCard {
    const ownership = context.ownership.get(task.id);
    const projectId = ownership?.projectId ?? null;
    const role = ownership?.role ?? null;
    const projectName = projectId ? (context.states.get(projectId)?.name ?? null) : null;
    const effectiveIssueId = role === 'coordinator' ? null : issueId;
    const issue = effectiveIssueId && projectId ? (context.issuesById.get(projectId)?.get(effectiveIssueId) ?? null) : null;
    const { latestActivity, latestSummary } = this.resolveLatestEvents(task, aux?.eeSeqByActor);
    const source = presentTaskSource(task.source, 200);
    const coordinatorChatId = projectId ? (context.coordinatorChatIds.get(projectId) ?? null) : null;
    const interruptCards: InterruptCardSummary[] = aux
      ? (aux.openInterruptCards.get(task.id) ?? EMPTY_INTERRUPT_CARDS)
      : this.store.outbox.openInterruptCardsForActor(task.id).map(card => ({
        id: card.id,
        requestId: card.requestId,
        chatId: card.chatId,
        cardId: card.cardId,
        status: card.status,
        expiresAt: card.expiresAt,
      }));
    const nextReminder: NextReminderSummary | null = aux
      ? (aux.nextReminders.get(`${projectId ?? ''}\0${task.id}`) ?? null)
      : (() => {
        const scheduledReminder = projectId
          ? this.store.mailbox.reminders({ projectId, taskId: task.id, offset: 0, limit: 20 }).reminders.find(item => item.status === 'scheduled') ?? null
          : null;
        return scheduledReminder
          ? { dueAt: scheduledReminder.dueAt, text: boundedDashboardText(scheduledReminder.text) }
          : null;
      })();
    const profile = task.workerExecution?.profile ?? null;
    const coordinatorExec = role === 'coordinator' ? this.resolveCoordinatorExecution() : null;
    const coordinatorEffortOverride = role === 'coordinator'
      ? (aux ? (aux.coordinatorReasoningEfforts.get(task.id) ?? null) : this.store.actors.coordinatorReasoningEffort(task.id))
      : null;
    const watchdogState = this.watchdog?.get(task.id) ?? null;
    const latestPlanEvent = this.resolveLatestPlan(task, aux);
    let cardKey: string | null = null;
    if (aux) {
      const completionSig = aux.completionStats.get(task.id) ?? '';
      cardKey = JSON.stringify([
        task.id, task.status, task.executionStatus, task.threadId, task.threadBackend ?? null, task.threadNode ?? null,
        task.turnId, task.chatId, task.reason, task.createdAt, task.updatedAt,
        source.label, source.title, source.url, task.source.kind,
        task.source.kind === 'dispatch' ? (task.source.title ?? null) : null,
        task.accessMode ?? null,
        task.dispatchContext ?? null,
        projectId, projectName, role, effectiveIssueId, coordinatorChatId,
        issue ? [issue.repository, issue.number, issue.title, issue.url] : null,
        profile ? [profile.backend, normalizeExecutionNode(profile.node), profile.model, profile.reasoningEffort] : null,
        coordinatorExec ? [coordinatorExec.backend, normalizeExecutionNode(coordinatorExec.node), coordinatorExec.model, coordinatorExec.reasoningEffort, coordinatorEffortOverride] : null,
        watchdogState
          ? [watchdogState.level, watchdogState.kind, watchdogState.turnId, watchdogState.idleMs, watchdogState.interruptedAt, watchdogState.stuckTool?.itemId ?? null, watchdogState.message]
          : null,
        latestPlanEvent ? [latestPlanEvent.threadId, latestPlanEvent.turnId, latestPlanEvent.label, latestPlanEvent.text] : null,
        task.recovery.attempts, task.recovery.lastError, task.recovery.nextAttemptAt,
        task.requests,
        completionSig,
        interruptCards,
        nextReminder,
        aux.issuesSig,
      ]);
      const cached = this.cardCache.get(task.id);
      if (cached && cached.key === cardKey && cached.activity === latestActivity && cached.summary === latestSummary) {
        summaryTexts?.set(task.id, cached.summaryText);
        return cached.card;
      }
    }
    const visibleActivity = latestActivity ? dashboardEvent(latestActivity) : null;
    const visibleSummary = latestSummary === latestActivity
      ? visibleActivity
      : (latestSummary ? dashboardEvent(latestSummary) : null);
    const latestSummaryText = visibleSummary ? boundedReceiptText(visibleSummary.text) : null;
    summaryTexts?.set(task.id, latestSummaryText);
    const waiting = task.requests.map(request => `${request.kind}: ${boundedDashboardText(request.prompt)}`);
    const waitingReason = waiting[0] ?? (task.reason ? boundedDashboardText(task.reason) : null) ?? (task.recovery.lastError ? boundedDashboardText(task.recovery.lastError) : null);
    const completion = this.store.actors.readCompletion(task.id);
    let execution: DashboardExecutionIdentity | null = null;
    if (profile) {
      const supportedBackend = isSupportedExecutionBackend(profile.backend) ? profile.backend : null;
      const allowed = supportedBackend
        ? [...allowedReasoningEfforts(supportedBackend, profile.model)]
        : [];
      const caps = supportedBackend ? defaultExecutionCapabilities(supportedBackend) : null;
      execution = {
        backend: profile.backend,
        node: normalizeExecutionNode(profile.node),
        model: profile.model,
        reasoningEffort: profile.reasoningEffort,
        allowedEfforts: allowed,
        ...(caps ? {
          supportsMidTurnSteer: caps.supportsMidTurnSteer,
          defersSteerDuringNativeRequest: Boolean(caps.defersSteerDuringNativeRequest),
        } : {}),
      };
    } else if (role === 'coordinator' && coordinatorExec) {
      const supportedBackend = isSupportedExecutionBackend(coordinatorExec.backend) ? coordinatorExec.backend : null;
      const allowed = supportedBackend
        ? [...allowedReasoningEfforts(supportedBackend, coordinatorExec.model)]
        : [];
      const caps = supportedBackend ? defaultExecutionCapabilities(supportedBackend) : null;
      const effectiveEffort = coordinatorEffortOverride && allowed.includes(coordinatorEffortOverride)
        ? coordinatorEffortOverride
        : coordinatorExec.reasoningEffort;
      execution = {
        backend: coordinatorExec.backend,
        node: normalizeExecutionNode(coordinatorExec.node),
        model: coordinatorExec.model,
        reasoningEffort: effectiveEffort,
        allowedEfforts: allowed,
        ...(caps ? {
          supportsMidTurnSteer: caps.supportsMidTurnSteer,
          defersSteerDuringNativeRequest: Boolean(caps.defersSteerDuringNativeRequest),
        } : {}),
      };
    }
    const reason = task.reason ? boundedDashboardText(task.reason) : null;
    const requests = task.requests.map(request => ({
      kind: request.kind,
      prompt: boundedDashboardText(request.prompt),
      isBlocking: request.isBlocking,
    }));
    const sourceUrl = role === 'coordinator' ? null : (issue?.url ?? source.url);
    const formalCompletion = completion.lifecycle.kind === 'completed' ? completion.lifecycle.outcome : 'open';
    const operational = deriveActorOperational({
      role,
      status: task.status,
      executionStatus: task.executionStatus,
      formalCompletion,
      reason,
      requests,
      recovery: task.recovery,
      chatId: task.chatId,
      coordinatorChatId,
      sourceUrl,
      interruptCards,
      nextReminder,
      watchdog: watchdogState,
    });
    const currentPlan = deriveActorPlanView(latestPlanEvent, operational, task.turnId);
    const issueLookup = projectId ? (context.issueLookups.get(projectId) ?? EMPTY_ISSUE_LOOKUP) : EMPTY_ISSUE_LOOKUP;
    const completionSummary = completion.lifecycle.kind === 'completed' ? completion.lifecycle.summary : null;
    const deliveryReferences = completion.lifecycle.kind === 'completed' ? completion.lifecycle.deliveryReferences : [];
    const display = buildTaskDisplayModel({
      task,
      role,
      projectName,
      operational,
      formalCompletion,
      completionSummary,
      deliveryReferences,
      latestEventText: latestSummaryText,
      latestEventLabel: visibleSummary?.label ?? null,
      latestEventKind: visibleSummary?.kind ?? null,
      waitingReason,
      nextReminderText: nextReminder?.text ?? null,
      issueLookup,
      explicitIssue: issue ? { repository: issue.repository, number: issue.number, title: issue.title, url: issue.url } : null,
      dataDir: this.dataDir,
    });
    const explicitTitle = task.source.kind === 'dispatch' ? task.source.title : undefined;
    const displayTitle = role === 'coordinator'
      ? display.displayTitle
      : explicitTitle
        ? explicitTitle
        : deriveCleanActorTitle(task.source.prompt, explicitTitle);
    const rawPrompt = boundedDashboardText(task.source.prompt);
    const workSummary: DashboardWorkSummary = visibleActivity ? { kind: 'event', event: visibleActivity }
      : waitingReason ? { kind: 'waiting', text: waitingReason, createdAt: null } : { kind: 'no-record' };
    const liveTools = task.threadId ? this.execution.liveToolEvents(task.id, task.threadId) : [];
    const toolSpans = liveTools.length > 0 ? extractToolSpans(liveTools, task.updatedAt) : undefined;
    const predecessorTaskId = task.dispatchContext?.predecessor?.taskId ?? null;
    const card: ProjectTaskCard = {
      completion: completion.lifecycle,
      completionHistory: completion.completionHistory,
      id: task.id, projectId, role,
      title: role === 'coordinator' ? display.displayTitle : source.title,
      displayTitle,
      rawPrompt,
      sourceLabel: issue ? 'GitHub' : source.label, sourceKind: task.source.kind,
      sourceUrl, repository: issue?.repository ?? null, issueId: effectiveIssueId,
      status: task.status, executionStatus: task.executionStatus, currentTurn: task.turnId,
      reason, lifecycle: completion.lifecycle, workSummary,
      threadId: task.threadId, threadBackend: task.threadBackend ?? null,
      threadNode: task.threadId !== null ? normalizeExecutionNode(task.threadNode) : (task.threadNode ?? null),
      turnId: task.turnId, chatId: task.chatId,
      latestActivity: visibleActivity, waitingReason,
      requests,
      recovery: task.recovery, createdAt: task.createdAt, updatedAt: task.updatedAt,
      execution,
      ...(role === 'worker' ? {
        accessMode: task.accessMode ?? 'read-write',
        dispatchContext: task.dispatchContext ?? null,
        ...(predecessorTaskId ? { predecessorTaskId } : {}),
        ...(toolSpans && toolSpans.length > 0 ? { toolSpans } : {}),
      } : {}),
      interruptCards, nextReminder, watchdog: watchdogState, currentPlan, operational, display,
    };
    if (cardKey !== null) {
      this.cardCache.set(task.id, { key: cardKey, activity: latestActivity, summary: latestSummary, card, summaryText: latestSummaryText });
    }
    return card;
  }

  private loadOverviewAux(fp: ReturnType<ControlPlaneStore['overviewFingerprint']>): OverviewAuxMaps {
    if (this.cachedCompletionSig !== fp.completions) {
      this.cachedCompletionStats = this.store.actors.completionStatsByActor();
      this.cachedCompletionSig = fp.completions;
    }
    if (this.cachedEeSig !== fp.executionEvents) {
      this.cachedEeSeqByActor = this.store.actors.latestExecutionSeqByActor();
      this.cachedLatestPlans = this.store.actors.latestPlanEventsByActor();
      this.cachedEeSig = fp.executionEvents;
    }
    const openInterruptCards = new Map<string, InterruptCardSummary[]>();
    for (const card of this.store.outbox.openInterruptCards()) {
      let list = openInterruptCards.get(card.taskId);
      if (!list) {
        list = [];
        openInterruptCards.set(card.taskId, list);
      }
      list.push({
        id: card.id,
        requestId: card.requestId,
        chatId: card.chatId,
        cardId: card.cardId,
        status: card.status,
        expiresAt: card.expiresAt,
      });
    }
    const nextReminders = new Map<string, NextReminderSummary>();
    for (const reminder of this.store.mailbox.scheduledReminders()) {
      const key = `${reminder.projectId}\0${reminder.taskId}`;
      if (!nextReminders.has(key)) {
        nextReminders.set(key, { dueAt: reminder.dueAt, text: boundedDashboardText(reminder.text) });
      }
    }
    return {
      completionStats: this.cachedCompletionStats,
      openInterruptCards,
      nextReminders,
      eeSeqByActor: this.cachedEeSeqByActor,
      latestPlans: this.cachedLatestPlans,
      livePlansByActorThread: this.execution.latestLivePlansByActorThread(),
      coordinatorReasoningEfforts: this.store.actors.allCoordinatorReasoningEfforts(),
      businessTasksSig: fp.businessTasks,
      issuesSig: fp.issues,
      decisionsSig: fp.decisions,
    };
  }

  overview(explicitTasks?: Task[]): DashboardOverview {
    const canCacheOverview = explicitTasks === undefined;
    let dataVersion = 0;
    let localChanges = 0;
    const cursor = this.execution.cursor;
    const planRevision = this.execution.planRevision();
    const watchdogRevision = this.watchdog?.revision() ?? 0;
    const coordinatorExec = this.resolveCoordinatorExecution();
    const coordinatorExecKey = coordinatorExec
      ? `${coordinatorExec.backend}:${normalizeExecutionNode(coordinatorExec.node)}:${coordinatorExec.model}:${coordinatorExec.reasoningEffort}`
      : '';
    let fp: ReturnType<ControlPlaneStore['overviewFingerprint']> | null = null;
    if (canCacheOverview) {
      dataVersion = this.store.dataVersion();
      localChanges = this.store.localChangeCount();
      if (
        this.overviewCache
        && this.overviewCache.dataVersion === dataVersion
        && this.overviewCache.localChanges === localChanges
        && this.overviewCache.cursor === cursor
        && this.overviewCache.planRevision === planRevision
        && this.overviewCache.watchdogRevision === watchdogRevision
        && this.overviewCache.coordinatorExecKey === coordinatorExecKey
      ) {
        return this.overviewCache.value;
      }
      fp = this.store.overviewFingerprint();
      if (
        this.overviewCache
        && this.overviewCache.fingerprint === fp.key
        && this.overviewCache.cursor === cursor
        && this.overviewCache.planRevision === planRevision
        && this.overviewCache.watchdogRevision === watchdogRevision
        && this.overviewCache.coordinatorExecKey === coordinatorExecKey
      ) {
        this.overviewCache.dataVersion = dataVersion;
        this.overviewCache.localChanges = localChanges;
        return this.overviewCache.value;
      }
    } else {
      fp = this.store.overviewFingerprint();
    }
    const tasks = explicitTasks ?? this.store.actors.tasks();
    const aux = this.loadOverviewAux(fp);
    const context = this.context(tasks, canCacheOverview);
    const summaryTexts = new Map<string, string | null>();
    const projected = tasks.map(task => {
      const ownership = context.ownership.get(task.id);
      return this.card(task, context, ownership?.issueId ?? null, summaryTexts, aux);
    });
    const projects = [...context.states.values()].sort((a, b) => a.name.localeCompare(b.name)).map(state => ({
      id: state.id, name: state.name, directory: state.directory, coordinatorTaskId: state.coordinatorTaskId,
      members: state.members,
      tasks: projected.filter(task => task.projectId === state.id).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
    }));
    const byTask = new Map(projected.map(task => [task.id, task]));
    const rawOpenDecisions = this.store.decisions.listOpen();
    const openDecisions = rawOpenDecisions.map(toDashboardDecision);
    const recentDecisions = this.store.decisions.listRecent(undefined, 50).map(toDashboardDecision);
    const rawOpenDecisionByTask = new Map(rawOpenDecisions.map(decision => [decision.businessTaskId, decision]));
    const openDecisionByTask = new Map(openDecisions.map(decision => [decision.businessTaskId, decision]));
    if (this.cachedBusinessTasksSig !== aux.businessTasksSig) {
      this.cachedBusinessTasksByProject.clear();
      this.cachedBusinessTasksSig = aux.businessTasksSig;
    }
    const activeBusinessIds = new Set<string>();
    const businessTasks = projects.flatMap(project => {
      let projectBusinesses = this.cachedBusinessTasksByProject.get(project.id);
      if (!projectBusinesses) {
        projectBusinesses = this.store.projects.listBusinessTasks(project.id);
        this.cachedBusinessTasksByProject.set(project.id, projectBusinesses);
      }
      return projectBusinesses.map((business): BusinessTaskCard => {
      activeBusinessIds.add(business.id);
      const workerCards = business.workerTaskIds.map(id => {
        const task = byTask.get(id);
        if (!task || task.projectId !== project.id || task.role !== 'worker') throw new Error('Inconsistent business task Worker assignment');
        return task;
      });
      const rawOpenDecision = rawOpenDecisionByTask.get(business.id) ?? null;
      const openDecision = openDecisionByTask.get(business.id) ?? null;
      const ownerTitle = byTask.get(project.coordinatorTaskId)?.title ?? project.coordinatorTaskId;
      const bizKey = JSON.stringify([
        business.id, business.version, business.updatedAt, business.title,
        business.lifecycle, business.deliveryState ?? 'none', business.deliveryStateAt ?? null,
        business.trustLevel ?? 'supervised', business.trustSource ?? 'project_default',
        business.source, business.workerTaskIds, business.history.length,
        project.id, project.name, project.directory, project.coordinatorTaskId, ownerTitle,
        openDecision ? [openDecision.id, openDecision.version, openDecision.status, openDecision.updatedAt] : null,
        aux.decisionsSig, aux.issuesSig,
      ]);
      const cachedBiz = this.businessCardCache.get(business.id);
      if (
        cachedBiz
        && cachedBiz.key === bizKey
        && cachedBiz.workerCards.length === workerCards.length
        && cachedBiz.workerCards.every((card, index) => card === workerCards[index])
      ) {
        return cachedBiz.card;
      }
      const cycleWorkerIds = currentCycleWorkerIds(business);
      const orderedByCreation = [...workerCards].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
      const shortCodeById = new Map<string, string>();
      orderedByCreation.forEach((wc, idx) => shortCodeById.set(wc.id, `W${idx + 1}`));
      const reassignedToById = new Map<string, { id: string; shortCode: string }>();
      for (const wc of orderedByCreation) {
        const predId = wc.predecessorTaskId ?? wc.dispatchContext?.predecessor?.taskId ?? null;
        if (predId && shortCodeById.has(predId)) {
          reassignedToById.set(predId, { id: wc.id, shortCode: shortCodeById.get(wc.id)! });
        }
      }
      const enrichedWorkerCards = workerCards.map(wc => {
        const sc = shortCodeById.get(wc.id) ?? null;
        const predId = wc.predecessorTaskId ?? wc.dispatchContext?.predecessor?.taskId ?? null;
        const fromSc = predId ? (shortCodeById.get(predId) ?? null) : null;
        const toInfo = reassignedToById.get(wc.id) ?? null;
        const predCard = predId ? byTask.get(predId) ?? null : null;
        const predecessorHandoff: WorkerPredecessorHandoffView | null = predId && wc.dispatchContext?.predecessor
          ? {
              taskId: predId,
              shortCode: fromSc,
              node: predCard?.threadNode ?? predCard?.execution?.node ?? null,
              outcome: wc.dispatchContext.predecessor.outcome,
              errorSummary: [
                predCard?.reason,
                predCard?.recovery?.lastError,
                predCard?.lifecycle?.kind === 'completed' ? predCard.lifecycle.summary : null,
              ].filter((part): part is string => Boolean(part && part.trim())).join(' · ') || null,
              carriedArtifacts: predCard?.lifecycle?.kind === 'completed'
                ? predCard.lifecycle.deliveryReferences.slice(0, 20)
                : [],
            }
          : null;
        const enriched: ProjectTaskCard = {
          ...wc,
          ...(sc ? { shortCode: sc } : {}),
          ...(predId ? { predecessorTaskId: predId } : {}),
          ...(fromSc ? { reassignedFromShortCode: fromSc } : {}),
          ...(toInfo ? { reassignedToTaskId: toInfo.id, reassignedToShortCode: toInfo.shortCode } : {}),
          ...(predecessorHandoff ? { predecessorHandoff } : {}),
        };
        byTask.set(wc.id, enriched);
        return enriched;
      });
      const workers = enrichedWorkerCards.map(taskCard => businessWorker(taskCard, cycleWorkerIds.has(taskCard.id)));
      const counts: BusinessTaskCard['counts'] = {
        taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
        executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
        formalCompletion: { open: 0, delivered: 0, terminated: 0 },
      };
      for (const worker of workers) { counts.taskStatus[worker.status]++; counts.executionStatus[worker.executionStatus]++; counts.formalCompletion[worker.formalCompletion]++; }
      const taskDecisions = [...this.store.decisions.listByBusinessTask(business.id)]
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .slice(0, 20)
        .map(toDashboardDecision);
      const currentCycleWorkers = workers.filter(worker => worker.assignedInCurrentCycle !== false);
      const latestCurrentCycleWorker = [...currentCycleWorkers].sort((a, b) => {
        const aAt = a.completedAt ?? a.updatedAt;
        const bAt = b.completedAt ?? b.updatedAt;
        if (bAt !== aAt) return bAt - aAt;
        return (b.createdAt ?? 0) - (a.createdAt ?? 0);
      })[0] ?? null;
      const rollup = deriveBusinessRollup(
        business.lifecycle,
        workers.map(worker => worker.operational),
        rawOpenDecision,
        {
          deliveryState: business.deliveryState ?? 'none',
          hasCurrentCycleWorkers: currentCycleWorkers.length > 0,
          latestCurrentCycleCompletion: latestCurrentCycleWorker
            ? {
                outcome: latestCurrentCycleWorker.formalCompletion,
                deliveryReady: latestCurrentCycleWorker.deliveryReady ?? false,
              }
            : null,
        },
      );
      const updatedAt = Math.max(business.updatedAt, openDecision?.updatedAt ?? 0, ...workers.map(worker => worker.updatedAt));
      const issueLookup = context.issueLookups.get(project.id) ?? EMPTY_ISSUE_LOOKUP;
      const display = buildBusinessDisplayModel({
        business,
        rollup,
        workers: workers.map((worker, index) => {
          const fullCard = workerCards[index]!;
          return {
            id: worker.id,
            operational: worker.operational,
            formalCompletion: worker.formalCompletion,
            completionSummary: worker.completionSummary ?? null,
            deliveryReferences: worker.deliveryReferences ?? [],
            latestEventText: summaryTexts.get(worker.id) ?? null,
            nextReminderText: fullCard.nextReminder?.text ?? null,
            display: fullCard.display!,
          };
        }),
        issueLookup,
        dataDir: this.dataDir,
      });
      const card: BusinessTaskCard = {
        id: business.id, projectId: project.id, title: business.title, source: business.source,
        lifecycle: business.lifecycle, version: business.version,
        deliveryState: business.deliveryState ?? 'none',
        deliveryStateAt: business.deliveryStateAt ?? null,
        trustLevel: business.trustLevel ?? 'supervised',
        trustSource: business.trustSource ?? 'project_default',
        openDecision,
        recentDecisions: taskDecisions,
        owner: { taskId: project.coordinatorTaskId, title: ownerTitle },
        project: { id: project.id, name: project.name, directory: project.directory }, workers, counts, rollup, updatedAt, display,
      };
      this.businessCardCache.set(business.id, { key: bizKey, workerCards, card });
      return card;
      });
    });
    if (canCacheOverview) {
      if (this.cardCache.size > byTask.size + 16) {
        for (const key of this.cardCache.keys()) if (!byTask.has(key)) this.cardCache.delete(key);
      }
      if (this.persistedEventCache.size > byTask.size + 16) {
        for (const key of this.persistedEventCache.keys()) if (!byTask.has(key)) this.persistedEventCache.delete(key);
      }
      if (this.businessCardCache.size > activeBusinessIds.size + 16) {
        for (const key of this.businessCardCache.keys()) if (!activeBusinessIds.has(key)) this.businessCardCache.delete(key);
      }
    }
    const workerToBusinessTaskId = new Map<string, BusinessTask['id']>();
    for (const business of businessTasks) {
      for (const worker of business.workers) {
        workerToBusinessTaskId.set(worker.id, business.id);
      }
    }
    const pendingNativeApprovals: PendingNativeApprovalSummary[] = [];
    for (const task of tasks) {
      const approvalRequests = task.requests.filter(
        (req): req is typeof req & { kind: 'approval' | 'permissions' } => req.kind === 'approval' || req.kind === 'permissions',
      );
      if (approvalRequests.length === 0) continue;
      const queuedApprovals = this.store.outbox.approvals(task.id);
      const taskCard = byTask.get(task.id);
      for (const req of approvalRequests) {
        if (queuedApprovals.some(item => item.action.requestId === req.id && item.action.epoch === req.connectionEpoch)) {
          continue;
        }
        const interruptCard = this.store.outbox.interruptCardForRequest(req.id, {
          actorId: task.id,
          connectionEpoch: req.connectionEpoch,
        });
        if (interruptCard && interruptCard.status !== 'queued' && interruptCard.status !== 'pending') {
          continue;
        }
        pendingNativeApprovals.push({
          id: interruptCard?.id ?? `native:${task.id}:${req.connectionEpoch}:${req.id}`,
          requestId: req.id,
          taskId: task.id,
          taskTitle: taskCard?.display?.displayTitle ?? taskCard?.title ?? task.id,
          projectId: taskCard?.projectId ?? null,
          businessTaskId: workerToBusinessTaskId.get(task.id) ?? null,
          kind: req.kind,
          prompt: boundedDashboardText(req.prompt),
          method: req.method,
          epoch: req.connectionEpoch,
          threadId: req.threadId,
          turnId: req.turnId,
          chatId: interruptCard?.chatId ?? task.chatId ?? null,
          cardId: interruptCard?.cardId ?? null,
          expiresAt: interruptCard?.expiresAt ?? null,
          updatedAt: interruptCard?.updatedAt ?? task.updatedAt,
        });
      }
    }
    pendingNativeApprovals.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const enrichedTasks = projected.map(task => byTask.get(task.id) ?? task);
    const enrichedProjects = projects.map(proj => ({
      ...proj,
      tasks: proj.tasks.map(task => byTask.get(task.id) ?? task),
    }));
    const assigned = new Set(businessTasks.flatMap(task => task.workers.map(worker => worker.id)));
    const result: DashboardOverview = {
      tasks: enrichedTasks,
      projects: enrichedProjects,
      businessTasks,
      unassociatedWorkers: enrichedTasks.filter(task => task.role === 'worker' && !assigned.has(task.id)),
      openDecisions,
      recentDecisions,
      pendingNativeApprovals,
    };
    if (canCacheOverview) {
      this.overviewCache = {
        dataVersion,
        localChanges,
        fingerprint: fp.key,
        cursor,
        planRevision,
        watchdogRevision,
        coordinatorExecKey,
        value: result,
      };
    }
    return result;
  }

  inbox(projectId?: string, tasks?: Task[]): DashboardInbox {
    const overview = this.overview(tasks);
    const targetProjectId = projectId?.trim() || undefined;
    if (!targetProjectId) {
      return {
        openDecisions: overview.openDecisions,
        recentDecisions: overview.recentDecisions,
        pendingNativeApprovals: overview.pendingNativeApprovals,
        businessTasks: overview.businessTasks,
      };
    }
    return {
      openDecisions: overview.openDecisions.filter(decision => decision.projectId === targetProjectId),
      recentDecisions: this.store.decisions.listRecent(targetProjectId, 50).map(toDashboardDecision),
      pendingNativeApprovals: overview.pendingNativeApprovals.filter(item => item.projectId === targetProjectId),
      businessTasks: overview.businessTasks.filter(item => item.projectId === targetProjectId),
    };
  }

  projects(tasks?: Task[]): ProjectDashboard[] { return this.overview(tasks).projects; }
  project(projectId: string): ProjectDashboard | null { return this.projects().find(project => project.id === projectId) ?? null; }

  timeline(
    taskId: string,
    events: VisibleExecution[] = [],
    limit = 500,
    preloadedInputs?: Inbox[],
    preloadedOutputs?: Outbox[],
  ): DashboardTimelineEntry[] {
    const task = this.store.actors.findTask(taskId);
    if (!task) return [];
    const detailEvents: DashboardTimelineEntry[] = events.flatMap(raw => {
      if (raw.kind === 'plan_update') return [];
      const event = dashboardEvent(raw);
      return event ? [{ ...event, id: 'event:' + event.key, phase: null }] : [];
    });
    const turnRanges = new Map<string, { min: number; max: number }>();
    for (const event of detailEvents) {
      if (!event.turnId || typeof event.createdAt !== 'number') continue;
      const existing = turnRanges.get(event.turnId);
      if (!existing) turnRanges.set(event.turnId, { min: event.createdAt, max: event.createdAt });
      else {
        if (event.createdAt < existing.min) existing.min = event.createdAt;
        if (event.createdAt > existing.max) existing.max = event.createdAt;
      }
    }
    const resolveTurnId = (createdAt: number): string | null => {
      let best: { turnId: string; min: number; span: number } | null = null;
      for (const [turnId, range] of turnRanges) {
        if (createdAt < range.min || createdAt > range.max) continue;
        const span = range.max - range.min;
        if (!best || range.min > best.min || (range.min === best.min && span < best.span)) {
          best = { turnId, min: range.min, span };
        }
      }
      return best?.turnId ?? null;
    };
    const inputs = (preloadedInputs ?? this.store.mailbox.inputs(taskId)).map((input, index): DashboardTimelineEntry => ({
      id: 'input:' + input.id, seq: -(index + 1), taskId, threadId: null, turnId: null, itemId: null,
      type: 'INPUT', label: input.origin === 'user' ? '用户输入' : '任务输入', text: boundedDashboardText(input.message.text), createdAt: input.message.createdAt, phase: null,
    }));
    const waiting = task.requests.map((request, index): DashboardTimelineEntry => ({
      id: 'waiting:' + taskId + ':' + index, seq: -(inputs.length + index + 1), taskId, threadId: null, turnId: task.turnId, itemId: null,
      type: request.kind === 'question' ? 'WAITING' : 'BLOCKER', label: request.kind === 'question' ? '等待回答' : '等待审批', text: boundedDashboardText(request.prompt), createdAt: task.updatedAt, phase: null,
    }));
    const groupOutputs = (preloadedOutputs ?? this.store.outbox.outputs(taskId))
      .filter(output => output.kind === 'explicit_group' && output.status !== 'dropped' && output.text.trim().length > 0)
      .map((output, index): DashboardTimelineEntry => ({
        id: 'group-out:' + output.id,
        seq: -(inputs.length + waiting.length + index + 1),
        taskId,
        threadId: null,
        turnId: resolveTurnId(output.created_at),
        itemId: null,
        type: 'OUTPUT',
        label: output.status === 'sent'
          ? '已发飞书群'
          : output.status === 'uncertain'
            ? '飞书群状态待确认'
            : '飞书群发送中',
        text: boundedDashboardText(output.text),
        createdAt: output.created_at,
        phase: null,
      }));
    return [...inputs, ...waiting, ...groupOutputs, ...detailEvents]
      .sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.seq - b.seq)
      .slice(-limit);
  }

  async taskDetail(taskId: string, tasks?: Task[]): Promise<DashboardTaskDetail | null> {
    const task = tasks ? tasks.find(candidate => candidate.id === taskId) ?? null : this.store.actors.findTask(taskId);
    if (!task) return null;
    const threadBackend = task.threadBackend ?? null;
    const threadNode = task.threadId !== null ? normalizeExecutionNode(task.threadNode) : (task.threadNode ?? null);
    const observation: ExecutionObservation = task.threadId
      ? await this.execution.read(taskId, task.threadId, { backend: threadBackend ?? undefined, node: threadNode ?? undefined, store: this.store })
      : { cursor: this.execution.cursor, canonicalTurnIds: [], history: { kind: 'available' }, entries: [] };
    const current = this.store.actors.findTask(taskId);
    if (!current) return null;
    const currentBackend = current.threadBackend ?? null;
    const currentNode = current.threadId !== null ? normalizeExecutionNode(current.threadNode) : (current.threadNode ?? null);
    if (current.threadId !== task.threadId || currentBackend !== threadBackend || currentNode !== threadNode) return this.taskDetail(taskId);
    const archived = this.store.actors.readExecutionEvents(taskId, { excludeThreadId: task.threadId })
      .map(normalizeEvent);
    const entries = archived.length
      ? [...archived, ...observation.entries].map((event, index) => ({ ...event, seq: index + 1 }))
      : observation.entries;
    const context = this.context([task], false);
    const ownership = context.ownership.get(taskId);
    const inputs = this.store.mailbox.inputs(taskId);
    const outputs = this.store.outbox.outputs(taskId);
    const card = this.card(task, context, ownership?.issueId ?? null);
    const detailToolSpans = extractToolSpans(entries, task.updatedAt);
    const enrichedCard: ProjectTaskCard = detailToolSpans.length > 0 ? { ...card, toolSpans: detailToolSpans } : card;
    const directChat = projectDirectChat(inputs, outputs, entries);
    return {
      task: enrichedCard,
      threadId: task.threadId, projectId: ownership?.projectId ?? null,
      inputs, outputs, directChat, currentPlan: card.currentPlan,
      cursor: observation.cursor, history: observation.history,
      events: entries.flatMap(event => {
        if (event.kind === 'plan_update') return [];
        const visible = dashboardEvent(event);
        return visible ? [visible] : [];
      }),
      timeline: this.timeline(taskId, entries, 500, inputs, outputs),
      diagnostics: this.store.diagnostics().filter(row => row.scope === taskId || row.scope.endsWith(':' + taskId)),
    };
  }
}
