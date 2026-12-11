import { LiveExecution, type ExecutionObservation } from './live-execution.js';
import {
  deriveActorOperational,
  deriveBusinessRollup,
  type ActorOperationalView,
  type BusinessRollupView,
  type InterruptCardSummary,
  type NextReminderSummary,
} from './view-model.js';
import { presentTaskSource, type BusinessTask, type ProjectState, type Task, type TaskCompletionLedger } from '../domain.js';
import { normalizeExecutionNode } from '../execution.js';
import type { VisibleExecution } from '../execution-events.js';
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
  recovery: Task['recovery'];
  createdAt: number;
  updatedAt: number;
  completion: TaskCompletionLedger['lifecycle'];
  completionHistory: TaskCompletionLedger['completionHistory'];
  execution: DashboardExecutionIdentity | null;
  interruptCards: InterruptCardSummary[];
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
  cursor: string;
  history: ExecutionObservation['history'];
  events: DashboardExecutionEvent[];
  timeline: DashboardTimelineEntry[];
  diagnostics: DiagnosticEntry[];
}

function eventType(event: Pick<VisibleExecution, 'kind' | 'label' | 'text'>): DashboardEventType {
  if (event.kind === 'agent_delta' || event.kind === 'agent_start') return 'NARRATIVE';
  if (event.kind === 'agent_message') return event.label === '最终回答' ? 'OUTPUT' : 'NARRATIVE';
  if (event.kind === 'tool_start' || event.kind === 'tool_end') return 'TOOL_CALL';
  if (event.kind === 'error') return event.label.includes('重试') ? 'RETRY' : 'BLOCKER';
  if (event.kind === 'turn_status' && /wait|pending|idle|等待|阻塞/i.test(event.text)) return 'WAITING';
  return 'PHASE';
}

function dashboardEvent(event: VisibleExecution): DashboardExecutionEvent | null {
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
    return { tasks, states, ownership, coordinatorChatIds };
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
      requests,
      recovery: task.recovery, createdAt: task.createdAt, updatedAt: task.updatedAt,
      execution, interruptCards, nextReminder, operational,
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
    const businessTasks = projects.flatMap(project => this.store.projects.listBusinessTasks(project.id).map((business): BusinessTaskCard => {
      const workers = business.workerTaskIds.map(id => {
        const task = byTask.get(id);
        if (!task || task.projectId !== project.id || task.role !== 'worker') throw new Error('Inconsistent business task Worker assignment');
        return businessWorker(task);
      });
      const counts: BusinessTaskCard['counts'] = {
        taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
        executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
        formalCompletion: { open: 0, delivered: 0, terminated: 0 },
      };
      for (const worker of workers) { counts.taskStatus[worker.status]++; counts.executionStatus[worker.executionStatus]++; counts.formalCompletion[worker.formalCompletion]++; }
      const rollup = deriveBusinessRollup(business.lifecycle, workers.map(worker => worker.operational));
      const updatedAt = Math.max(business.updatedAt, ...workers.map(worker => worker.updatedAt));
      return {
        id: business.id, projectId: project.id, title: business.title, source: business.source,
        lifecycle: business.lifecycle, version: business.version,
        owner: { taskId: project.coordinatorTaskId, title: byTask.get(project.coordinatorTaskId)?.title ?? project.coordinatorTaskId },
        project: { id: project.id, name: project.name, directory: project.directory }, workers, counts, rollup, updatedAt,
      };
    }));
    const assigned = new Set(businessTasks.flatMap(task => task.workers.map(worker => worker.id)));
    return { tasks: projected, projects, businessTasks, unassociatedWorkers: projected.filter(task => task.role === 'worker' && !assigned.has(task.id)) };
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
    return {
      task: this.card(task, context, ownership?.issueId ?? null),
      threadId: task.threadId, projectId: ownership?.projectId ?? null,
      inputs: this.store.mailbox.inputs(taskId), outputs: this.store.outbox.outputs(taskId), cursor: observation.cursor, history: observation.history,
      events: entries.flatMap(event => { const visible = dashboardEvent(event); return visible ? [visible] : []; }),
      timeline: this.timeline(taskId, entries),
      diagnostics: this.store.diagnostics().filter(row => row.scope === taskId || row.scope.endsWith(':' + taskId)),
    };
  }
}
