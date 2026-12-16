import { LiveExecution, type ExecutionObservation } from './live-execution.js';
import {
  buildDeliveryAudit,
  classifyInboxDelivery,
  classifyOutboxDelivery,
  deriveActorOperational,
  deriveBusinessRollup,
  type ActorOperationalView,
  type BusinessRollupView,
  type DeliveryAuditSummary,
  type InboxDisposition,
  type InterruptCardSummary,
  type NextReminderSummary,
  type OutboxDisposition,
} from './view-model.js';
import { presentTaskSource, type BusinessTask, type PendingRequest, type ProjectDecision, type ProjectState, type Task, type TaskCompletionLedger } from '../domain.js';
import { normalizeExecutionNode } from '../execution.js';
import type { VisibleExecution } from '../execution-events.js';
import type { ActorDeliveryAlertCounts, ControlPlaneStore, DiagnosticEntry, Inbox, Outbox } from '../storage/index.js';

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
  execution: DashboardExecutionIdentity | null;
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
    execution: task.execution, operational: task.operational,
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
}

const BUSINESS_TIMELINE_LIMIT = 400;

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

type DashboardOwnership = { projectId: string; role: 'coordinator' | 'worker'; issueId?: string };
interface DashboardContext {
  tasks: Task[];
  states: Map<string, ProjectState>;
  ownership: Map<string, DashboardOwnership>;
  coordinatorChatIds: Map<string, string | null>;
  deliveryAlerts: Map<string, ActorDeliveryAlertCounts>;
  filteredOutboxCounts: Map<string, number>;
  openDecisionsByActor: Map<string, ProjectDecision[]>;
  openDecisionsByBusinessTask: Map<string, ProjectDecision[]>;
  taskTitles: Map<string, string>;
}

export class ProjectDashboardReader {
  constructor(private readonly store: ControlPlaneStore, private readonly execution = new LiveExecution()) {}

  private context(tasks: Task[]): DashboardContext {
    const states = new Map<string, ProjectState>();
    const ownership = new Map<string, DashboardOwnership>();
    const byId = new Map(tasks.map(task => [task.id, task]));
    for (const task of tasks) {
      const member = this.store.actors.membership(task.id);
      if (!member) continue;
      ownership.set(task.id, member);
      if (!states.has(member.projectId)) {
        const state = this.store.projects.project(member.projectId);
        if (state) states.set(member.projectId, state);
      }
    }
    const coordinatorChatIds = new Map<string, string | null>();
    for (const [projectId, state] of states) {
      const coordinator = byId.get(state.coordinatorTaskId) ?? this.store.actors.findTask(state.coordinatorTaskId);
      coordinatorChatIds.set(projectId, coordinator?.chatId ?? null);
    }
    const deliveryAlerts = this.store.mailbox.actorDeliveryAlertCounts();
    const filteredOutboxCounts = this.store.outbox.filteredNoGroupCountsByActor();
    const openDecisionsByActor = this.store.projects.openDecisionsByActor();
    const openDecisionsByBusinessTask = this.store.projects.openDecisionsByBusinessTask();
    const taskTitles = new Map<string, string>();
    for (const task of tasks) {
      taskTitles.set(task.id, presentTaskSource(task.source, 200).title);
    }
    return {
      tasks, states, ownership, coordinatorChatIds, deliveryAlerts, filteredOutboxCounts,
      openDecisionsByActor, openDecisionsByBusinessTask, taskTitles,
    };
  }

  private actorTitle(context: DashboardContext, actorId: string | null): string | null {
    if (!actorId) return null;
    const cached = context.taskTitles.get(actorId);
    if (cached !== undefined) return cached;
    const found = this.store.actors.findTask(actorId);
    if (!found) return actorId;
    const title = presentTaskSource(found.source, 200).title;
    context.taskTitles.set(actorId, title);
    return title;
  }

  private buildTaskMessages(
    taskId: string,
    inputs: readonly Inbox[],
    sent: readonly Inbox[],
    outputs: readonly Outbox[],
    context: DashboardContext,
  ): DashboardMessageItem[] {
    const messages: DashboardMessageItem[] = [];
    const seenMailboxIds = new Set<string>();
    const selfTitle = this.actorTitle(context, taskId);

    for (const input of inputs) {
      seenMailboxIds.add(input.id);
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

      messages.push({
        id: input.id,
        seq: input.seq,
        direction: 'in',
        kind,
        channel,
        disposition,
        fromActorId,
        fromActorTitle: this.actorTitle(context, fromActorId),
        toActorId,
        toActorTitle: toActorId === taskId ? selfTitle : this.actorTitle(context, toActorId),
        status: input.status,
        error: input.error ? boundedDashboardText(input.error) : null,
        createdAt: input.message.createdAt,
        text: boundedDashboardText(input.message.text),
      });
    }

    for (const item of sent) {
      if (seenMailboxIds.has(item.id)) continue;
      seenMailboxIds.add(item.id);
      const isAgentMessage = item.provenance.kind === 'agent_message';
      messages.push({
        id: item.id,
        seq: item.seq,
        direction: 'out',
        kind: isAgentMessage ? 'agent_message' : 'source_event',
        channel: isAgentMessage ? 'agent' : 'source',
        disposition: classifyInboxDelivery(item),
        fromActorId: taskId,
        fromActorTitle: selfTitle,
        toActorId: item.task_id,
        toActorTitle: this.actorTitle(context, item.task_id),
        status: item.status,
        error: item.error ? boundedDashboardText(item.error) : null,
        createdAt: item.message.createdAt,
        text: boundedDashboardText(item.message.text),
      });
    }

    for (const output of outputs) {
      if (output.kind !== 'explicit_group' && output.kind !== 'system_notice' && output.kind !== 'approval_card') {
        continue;
      }
      const disposition = classifyOutboxDelivery(output);
      if (disposition === 'filtered_no_group') continue;
      messages.push({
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
      });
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

  private card(task: Task, context: DashboardContext, issueId: string | null = null): ProjectTaskCard {
    const ownership = context.ownership.get(task.id);
    const projectId = ownership?.projectId ?? null;
    const role = ownership?.role ?? null;
    const state = projectId ? context.states.get(projectId) : null;
    const issue = issueId ? state?.issues.find(item => item.id === issueId) ?? null : null;
    const latestActivity = this.execution.latestPublished(task.id, task.threadId, this.store);
    const visibleActivity = latestActivity ? dashboardEvent(latestActivity) : null;
    const waiting = task.requests.map(request => `${request.kind}: ${boundedDashboardText(request.prompt)}`);
    const waitingReason = waiting[0] ?? (task.reason ? boundedDashboardText(task.reason) : null) ?? (task.recovery.lastError ? boundedDashboardText(task.recovery.lastError) : null);
    const workSummary: DashboardWorkSummary = visibleActivity ? { kind: 'event', event: visibleActivity }
      : waitingReason ? { kind: 'waiting', text: waitingReason, createdAt: null } : { kind: 'no-record' };
    const source = presentTaskSource(task.source, 200);
    const completion = this.store.actors.readCompletion(task.id);
    const profile = task.workerExecution?.profile ?? null;
    const execution = profile
      ? { backend: profile.backend, node: normalizeExecutionNode(profile.node), model: profile.model, reasoningEffort: profile.reasoningEffort }
      : null;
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
    const alerts = context.deliveryAlerts.get(task.id);
    const uncertainBarrierCount = alerts?.uncertainBarrierCount ?? 0;
    const failedInputCount = alerts?.failedInputCount ?? 0;
    const filteredOutboxCount = context.filteredOutboxCounts.get(task.id) ?? 0;
    const openDecisions = context.openDecisionsByActor.get(task.id) ?? [];
    const sourceUrl = issue?.url ?? source.url;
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
      coordinatorChatId: projectId ? (context.coordinatorChatIds.get(projectId) ?? null) : null,
      sourceUrl,
      interruptCards,
      nextReminder,
      uncertainBarrierCount,
      openDecisionCount: openDecisions.length,
      firstOpenDecisionTitle: openDecisions[0]?.title ?? null,
    });
    return {
      completion: completion.lifecycle,
      completionHistory: completion.completionHistory,
      id: task.id, projectId, role,
      title: source.title, sourceLabel: issue ? 'GitHub' : source.label, sourceKind: task.source.kind,
      sourceUrl, repository: issue?.repository ?? null, issueId,
      status: task.status, executionStatus: task.executionStatus, currentTurn: task.turnId,
      reason, lifecycle: completion.lifecycle, workSummary,
      threadId: task.threadId, threadBackend: task.threadBackend ?? null, threadNode: task.threadNode ?? null, turnId: task.turnId, chatId: task.chatId,
      latestActivity: visibleActivity, waitingReason,
      requests, pendingRequests,
      uncertainBarrierCount, failedInputCount, filteredOutboxCount,
      recovery: task.recovery, createdAt: task.createdAt, updatedAt: task.updatedAt,
      execution, interruptCards, openDecisions, nextReminder, operational,
    };
  }

  overview(tasks = this.store.actors.tasks()): DashboardOverview {
    const context = this.context(tasks);
    const projected = tasks.map(task => {
      const ownership = context.ownership.get(task.id);
      return this.card(task, context, ownership?.issueId ?? null);
    });
    const projects = [...context.states.values()].sort((a, b) => a.name.localeCompare(b.name)).map(state => ({
      id: state.id, name: state.name, directory: state.directory, coordinatorTaskId: state.coordinatorTaskId,
      members: state.members,
      tasks: projected.filter(task => task.projectId === state.id).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)),
    }));
    const byTask = new Map(projected.map(task => [task.id, task]));
    const businessTasks = projects.flatMap(project =>
      this.store.projects.listBusinessTasks(project.id).map(business =>
        this.buildBusinessTaskCard(business, project, byTask, context.openDecisionsByBusinessTask.get(business.id) ?? []),
      ),
    );
    const decisions = [...context.openDecisionsByActor.values()]
      .flat()
      .filter(decision => context.states.has(decision.projectId))
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    const assigned = new Set(businessTasks.flatMap(task => task.workers.map(worker => worker.id)));
    return { tasks: projected, projects, businessTasks, unassociatedWorkers: projected.filter(task => task.role === 'worker' && !assigned.has(task.id)), decisions };
  }

  projects(tasks = this.store.actors.tasks()): ProjectDashboard[] { return this.overview(tasks).projects; }
  project(projectId: string): ProjectDashboard | null { return this.projects().find(project => project.id === projectId) ?? null; }

  timeline(taskId: string, events: VisibleExecution[] = [], limit = 500): DashboardTimelineEntry[] {
    const task = this.store.actors.findTask(taskId);
    if (!task) return [];
    const detailEvents: DashboardTimelineEntry[] = events.flatMap(raw => {
      const event = dashboardEvent(raw);
      return event ? [{ ...event, id: 'event:' + event.key, phase: null }] : [];
    });
    const inputs = this.store.mailbox.inputs(taskId).map((input, index): DashboardTimelineEntry => ({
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

  async taskDetail(taskId: string, tasks = this.store.actors.tasks()): Promise<DashboardTaskDetail | null> {
    const task = tasks.find(candidate => candidate.id === taskId);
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
      .map(event => event.kind === 'agent_start' ? { ...event, kind: 'agent_delta' as const } : event);
    const entries = archived.length
      ? [...archived, ...observation.entries].map((event, index) => ({ ...event, seq: index + 1 }))
      : observation.entries;
    const context = this.context(tasks);
    const ownership = context.ownership.get(taskId);
    const inputs = this.store.mailbox.inputs(taskId);
    const sent = this.store.mailbox.sentByActor(taskId);
    const outputs = this.store.outbox.outputs(taskId);
    const decisions = ownership?.role === 'coordinator'
      ? this.store.projects.listDecisions(ownership.projectId).slice(-100)
      : [];
    return {
      task: this.card(task, context, ownership?.issueId ?? null),
      threadId: task.threadId, projectId: ownership?.projectId ?? null,
      inputs, outputs,
      messages: this.buildTaskMessages(taskId, inputs, sent, outputs, context),
      decisions,
      deliveryAudit: buildDeliveryAudit(inputs, outputs),
      cursor: observation.cursor, history: observation.history,
      events: entries.flatMap(event => { const visible = dashboardEvent(event); return visible ? [visible] : []; }),
      timeline: this.timeline(taskId, entries),
      diagnostics: this.store.diagnostics().filter(row => row.scope === taskId || row.scope.endsWith(':' + taskId)),
    };
  }

  async businessTaskDetail(businessTaskId: string, tasks = this.store.actors.tasks()): Promise<DashboardBusinessTaskDetail | null> {
    const business = this.store.projects.findBusinessTask(businessTaskId);
    if (!business) return null;
    const cursor = this.execution.cursor;
    const context = this.context(tasks);
    const projectState = context.states.get(business.projectId) ?? this.store.projects.project(business.projectId);
    if (!projectState) return null;

    const rawById = new Map(tasks.map(task => [task.id, task]));
    const relevantIds = new Set<string>([business.coordinatorTaskId, ...business.workerTaskIds]);
    const cardsById = new Map<string, ProjectTaskCard>();
    for (const id of relevantIds) {
      const task = rawById.get(id);
      if (!task) continue;
      const ownership = context.ownership.get(id);
      cardsById.set(id, this.card(task, context, ownership?.issueId ?? null));
    }

    const businessTask = this.buildBusinessTaskCard(
      business,
      projectState,
      cardsById,
      context.openDecisionsByBusinessTask.get(business.id) ?? [],
    );
    const coordinator = cardsById.get(business.coordinatorTaskId) ?? null;
    const workers = business.workerTaskIds
      .map(id => cardsById.get(id))
      .filter((card): card is ProjectTaskCard => card !== undefined);
    const decisions = this.store.projects.listDecisions(business.projectId, { businessTaskId: business.id }).slice(-100);

    const roleFor = (actorId: string): 'coordinator' | 'worker' | null =>
      context.ownership.get(actorId)?.role ?? (actorId === business.coordinatorTaskId ? 'coordinator' : null);

    const timeline: BusinessTimelineEntry[] = [];

    for (const change of business.history) {
      const authorTitle = this.actorTitle(context, change.authorTaskId) ?? change.authorTaskId;
      let label: string;
      let text: string;
      if (change.kind === 'created') {
        label = '创建业务任务';
        text = business.title;
      } else if (change.kind === 'assigned') {
        const workerTitle = this.actorTitle(context, change.taskId) ?? change.taskId;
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
      const fromActorTitle = this.actorTitle(context, fromActorId) ?? fromActorId;
      const toActorTitle = this.actorTitle(context, toActorId) ?? toActorId;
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
      const actorTitle = this.actorTitle(context, item.task_id) ?? item.task_id;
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

    const coordinatorInputs = this.store.mailbox.inputs(business.coordinatorTaskId);
    const manualSourceMessageId = business.source.kind === 'manual' ? business.source.messageId : null;
    const receivedGoalInputId = business.source.kind === 'received-goal' ? business.source.inputId : null;
    for (const item of coordinatorInputs) {
      if (item.provenance.kind !== 'user') continue;
      if (
        (manualSourceMessageId !== null && item.id === manualSourceMessageId)
        || (receivedGoalInputId !== null && item.id === receivedGoalInputId)
        || item.message.text.includes(business.id)
      ) {
        pushUserInput(item);
      }
    }

    for (const workerId of business.workerTaskIds) {
      const workerTask = rawById.get(workerId);
      if (!workerTask) continue;
      const workerTitle = this.actorTitle(context, workerId) ?? workerId;
      const inputs = this.store.mailbox.inputs(workerId);
      const sent = this.store.mailbox.sentByActor(workerId);
      const outputs = this.store.outbox.outputs(workerId);
      allWorkerInputs.push(...inputs);
      allWorkerOutputs.push(...outputs);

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
      let visibleEntries: VisibleExecution[];
      if (isActiveWorker && workerTask.threadId) {
        const obs = await this.execution.read(workerId, workerTask.threadId, {
          backend: workerTask.threadBackend ?? undefined,
          node: workerTask.threadNode ?? undefined,
          store: this.store,
          includeArchived: true,
        });
        visibleEntries = obs.entries;
      } else {
        const persisted = this.store.actors.readExecutionEvents(workerId)
          .map(event => event.kind === 'agent_start' ? { ...event, kind: 'agent_delta' as const } : event);
        const merged = new Map<string, VisibleExecution>(
          persisted.map(event => [`${event.threadId}:${event.key}`, event]),
        );
        for (const live of this.execution.current(workerId)) {
          merged.set(`${live.threadId}:${live.key}`, live);
        }
        visibleEntries = [...merged.values()];
      }

      for (const raw of visibleEntries) {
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

    timeline.sort((a, b) => (a.createdAt ?? Infinity) - (b.createdAt ?? Infinity) || a.seq - b.seq || a.id.localeCompare(b.id));
    const boundedTimeline = timeline.length > BUSINESS_TIMELINE_LIMIT
      ? timeline.slice(-BUSINESS_TIMELINE_LIMIT)
      : timeline;

    return {
      businessTask,
      coordinator,
      workers,
      decisions,
      cursor,
      deliveryAudit: buildDeliveryAudit(allWorkerInputs, allWorkerOutputs),
      timeline: boundedTimeline,
    };
  }
}
