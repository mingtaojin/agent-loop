import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config.js';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  businessSourceSchema,
  businessTaskIdSchema,
  closureOutcomeLabel,
  deriveBusinessTaskState,
  errorMessage,
  isContinuationProvenance,
  matchSource,
  matchesProjectIssue,
  resolveProjectNodePool,
  type BusinessSource,
  type BusinessTask,
  type BusinessTaskClosureOutcome,
  type DecisionResolution,
  type Deliverable,
  type DerivedBusinessTaskState,
  type InputProvenance,
  type ProjectConfig,
  type ProjectDecision,
  type ProjectRecord,
  type ProjectState,
  type Source,
  type SourceComment,
  type Task,
  type TaskCompletionLedger,
  type WatchRemoteState,
  type WatchTargetKind,
  type WatchdogStatusSource,
  type WorkerAssignmentStatus,
  type WorkerAuthorization,
  type WorkerSignalSnapshot,
  type WorkerSlotStatusSource,
} from '../domain.js';
import {
  boundWorkerNode,
  boundWorkerProfile,
  DEFAULT_EXECUTION_NODE,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  remoteProjectDirectory,
  sameWorkerCapabilityProfile,
  validateExecutionProfileForBackend,
  workerCapabilityAllowlist,
  type ExecutionProfile,
  type ExecutionRoute,
  type WorkerCapabilityProfile,
} from '../execution.js';
import type { TurnIdentity } from '../ports.js';
import type { ControlPlaneStore, Inbox, WatchingBusinessTaskSummary } from '../storage/index.js';
import {
  coordinatorToolCallSchema,
  workerToolCallSchema,
  type AgentMessageArgs,
  type BusinessTaskSourceInput,
  type CoordinatorProjectBoardArgs,
  type GroupMessageArgs,
  type ManageBusinessTaskArgs,
  type ManageDecisionArgs,
  type ManageProjectRuleArgs,
  type ManageReminderArgs,
  type ManageWorkerArgs,
  type WorkerProjectBoardArgs,
} from '../tools.js';
import { groupGeneration } from './group-manager.js';
import { KeyedLaneQueue } from './lanes.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const stableId = (text: string) => {
  const h = hash(text);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const reminderId = (projectId: string, taskId: string, requestId: string) =>
  stableId(JSON.stringify(['reminder', projectId, taskId, requestId]));

export const RECORD_TEXT_LIMIT = 2_000;
export const PINNED_RECORDS_TOTAL_BUDGET = 8_000;
export const PINNED_RECORDS_MAX_SERIALIZED_CHARS = 12_000;
export const PINNED_RECORDS_MAX_COUNT = 32;
export const PINNED_OMITTED_KEYS_LIMIT = 32;
export const PINNED_DISPLAY_KEY_LIMIT = 128;
export const ACTIVE_RULES_HEADING = '生效项目规则';

export const ACTIVE_BOARD_DIGEST_LIMIT = 25;
export const OVERFLOW_BOARD_DIGEST_LIMIT = 40;
export const RECENT_CHANGES_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RECENT_CHANGES_LIMIT = 5;
export const HANDOFF_TITLE_LIMIT = 160;
const DIGEST_NOTE_LIMIT = 100;
const ACTIVE_BOARD_TITLE_LIMIT = 100;
const OVERFLOW_TITLE_LIMIT = 60;
const OVERFLOW_NOTE_LIMIT = 50;

const boundedDisplayKey = (key: string) =>
  (key.length > PINNED_DISPLAY_KEY_LIMIT ? `${key.slice(0, PINNED_DISPLAY_KEY_LIMIT)}…` : key);
const singleLineBounded = (value: string, maxLength: number) => {
  const normalized = value.replace(/\s+/g, ' ').trim();
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 1)}…` : normalized;
};

export class ProjectCommandConflictError extends Error {
  constructor(message: string, readonly details?: Record<string, unknown>) {
    super(message);
    this.name = 'ProjectCommandConflictError';
  }
}

export interface ProjectRuntimeSignals {
  watchdog?: WatchdogStatusSource;
  workerSlots?: WorkerSlotStatusSource;
}

export interface ProjectCallOptions {
  expectedBusinessTaskVersion?: number;
}

export interface RotatedCoordinatorSession {
  threadId: string;
  route: ExecutionRoute;
}

export interface ContextRuleEntry {
  key: string;
  scope: ProjectRecord['scope'];
  text: string;
  truncated: boolean;
}

export interface ActiveRulesSelection {
  rules: ContextRuleEntry[];
  budgetChars: number;
  omittedCount: number;
  omittedKeys: string[];
  omittedMore: number;
  allKeys: string[];
  totalCount: number;
}

function toContextRuleEntry(record: ProjectRecord): ContextRuleEntry {
  return {
    key: record.key,
    scope: record.scope,
    text: record.text.slice(0, RECORD_TEXT_LIMIT),
    truncated: record.text.length > RECORD_TEXT_LIMIT,
  };
}

export function selectActiveRules(rules: readonly ProjectRecord[]): ActiveRulesSelection {
  const candidates = rules
    .filter(record => record.kind === 'rule' && record.status === 'active')
    .sort((a, b) => a.version - b.version);

  const selectedReversed: ContextRuleEntry[] = [];
  const omittedReversed: ProjectRecord[] = [];
  let usedChars = 0;
  let usedSerializedChars = 2;

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const record = candidates[i]!;
    const entry = toContextRuleEntry(record);
    const serializedLen = JSON.stringify(entry).length + (selectedReversed.length > 0 ? 1 : 0);
    if (
      omittedReversed.length === 0
      && selectedReversed.length < PINNED_RECORDS_MAX_COUNT
      && usedChars + entry.text.length <= PINNED_RECORDS_TOTAL_BUDGET
      && usedSerializedChars + serializedLen <= PINNED_RECORDS_MAX_SERIALIZED_CHARS
    ) {
      selectedReversed.push(entry);
      usedChars += entry.text.length;
      usedSerializedChars += serializedLen;
    } else {
      omittedReversed.push(record);
    }
  }

  const selected = selectedReversed.reverse();
  const omitted = omittedReversed.reverse();
  const omittedCount = omitted.length;
  const omittedKeys = omitted.slice(-PINNED_OMITTED_KEYS_LIMIT).map(record => boundedDisplayKey(record.key));
  const omittedMore = Math.max(0, omittedCount - omittedKeys.length);

  return {
    rules: selected,
    budgetChars: PINNED_RECORDS_TOTAL_BUDGET,
    omittedCount,
    omittedKeys,
    omittedMore,
    allKeys: candidates.map(record => boundedDisplayKey(record.key)),
    totalCount: candidates.length,
  };
}

function formatDecisionFeishuNotice(decision: ProjectDecision): string {
  const options = decision.options.map((option, index) => {
    const recommended = option.recommended ? ' (推荐)' : '';
    const detail = option.description ? ` — ${option.description}` : '';
    return `${index + 1}. ${option.label}${recommended}${detail}`;
  });
  return [`【待决策】${decision.title}`, decision.summary, '可选方案：', ...options].join('\n');
}

function workerDisplayTitle(task: Task): string {
  if (task.source.kind === 'dispatch' && task.source.title) {
    return singleLineBounded(task.source.title, HANDOFF_TITLE_LIMIT);
  }
  return singleLineBounded(task.source.prompt, HANDOFF_TITLE_LIMIT);
}

function assignmentStatusFromLedger(ledger: TaskCompletionLedger): WorkerAssignmentStatus {
  return ledger.lifecycle.kind === 'completed' ? ledger.lifecycle.outcome : 'active';
}

function paginate<T>(items: readonly T[], offset: number, limit: number) {
  const pageItems = items.slice(offset, offset + limit);
  return {
    offset,
    limit,
    total: items.length,
    items: pageItems,
    nextOffset: offset + limit < items.length ? offset + limit : null,
  };
}

function isoTimeMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

interface CloseBusinessTaskAtomicResult {
  businessTask: BusinessTask;
  autoFinishedWorkerIds: string[];
  dismissedDecisionIds: string[];
  unblockedTaskIds: BusinessTask['id'][];
}

interface DerivedTaskProjection {
  businessTask: BusinessTask;
  derived: DerivedBusinessTaskState;
  lastActivityAt: number;
  workerRows: Array<{
    task: Task;
    assignmentStatus: WorkerAssignmentStatus;
    completion: TaskCompletionLedger;
    pendingRequest: { id: string; kind: Task['requests'][number]['kind']; prompt: string; observedAt: number } | null;
    watchdog: ReturnType<WatchdogStatusSource['get']>;
    slotQueued: ReturnType<WorkerSlotStatusSource['queuedFor']>;
  }>;
  openDecisions: ProjectDecision[];
}

export interface ProjectCommandHost {
  verifyGroup(taskId: string): Promise<void>;
}

export interface WatchUpdateEventInput {
  projectId: string;
  eventId: string;
  source: Source;
  kind: 'issue' | 'pull_request';
  previousRemoteState: WatchRemoteState | null;
  remoteState: WatchRemoteState;
  baselineTerminal: boolean;
  watchingTasks: readonly WatchingBusinessTaskSummary[];
}

export interface WatchCommentEventInput {
  projectId: string;
  eventId: string;
  repository: string;
  number: number;
  kind: WatchTargetKind;
  remoteState: WatchRemoteState | null;
  comment: SourceComment;
  watchingTasks: readonly WatchingBusinessTaskSummary[];
}

export class ProjectCommandService {
  coordinatorTurnLimit = 64;
  private readonly projectLanes = new KeyedLaneQueue();
  private runtimeSignals: ProjectRuntimeSignals = {};
  private closing = false;

  constructor(
    private readonly settings: Config,
    private readonly store: ControlPlaneStore,
    private readonly host: ProjectCommandHost,
  ) {}

  bindRuntimeSignals(signals: ProjectRuntimeSignals): void {
    this.runtimeSignals = { ...this.runtimeSignals, ...signals };
  }

  private get configs(): ProjectConfig[] { return this.settings.projects; }
  projectConfig(projectId: string): ProjectConfig | null { return this.configs.find(item => item.id === projectId) ?? null; }

  resolveRepository(repositoryName: string): ProjectConfig | null {
    const lower = repositoryName.toLowerCase();
    return this.configs.find(project => project.repositories.some(repository => repository.name.toLowerCase() === lower)) ?? null;
  }

  config(taskId: string): ProjectConfig | null {
    const membership = this.store.actors.membership(taskId);
    return membership ? this.projectConfig(membership.projectId) : null;
  }

  executionProfile(taskId: string): ExecutionProfile | null {
    const member = this.store.actors.membership(taskId);
    if (!member) return null;
    if (member.role === 'coordinator') {
      const base = this.settings.execution.coordinator;
      const override = this.store.actors.coordinatorReasoningEffort(taskId);
      if (override && override !== base.reasoningEffort) {
        const candidate: ExecutionProfile = { ...base, reasoningEffort: override };
        try {
          validateExecutionProfileForBackend('coordinator', candidate);
          return candidate;
        } catch {
          return base;
        }
      }
      return base;
    }
    const workerExec = this.store.actors.task(taskId).workerExecution;
    return workerExec ? boundWorkerProfile(workerExec) : null;
  }

  private workerCapabilityForDispatch(selection: {
    backend: string;
    model: string;
    reasoningEffort: WorkerCapabilityProfile['reasoningEffort'];
  }): WorkerCapabilityProfile {
    const requested: WorkerCapabilityProfile = {
      backend: selection.backend,
      model: selection.model,
      reasoningEffort: selection.reasoningEffort,
    };
    const selected = workerCapabilityAllowlist(this.settings.execution).find(candidate =>
      sameWorkerCapabilityProfile(candidate, requested),
    );
    if (!selected) throw new Error('Worker dispatch selected an execution profile outside the configured allowlist');
    return selected;
  }

  private validateWorkerCandidateNodes(
    project: ProjectConfig,
    capability: WorkerCapabilityProfile,
    requestedNodes: readonly string[] | null,
  ): readonly string[] {
    const projectPool = resolveProjectNodePool(project);
    const projectPoolSet = new Set(projectPool.map(node => normalizeExecutionNode(node)));
    if (requestedNodes !== null) {
      const normalized = requestedNodes.map(node => normalizeExecutionNode(node));
      for (const node of normalized) {
        if (!projectPoolSet.has(node)) {
          throw new Error(
            `Candidate node "${node}" is outside project "${project.id}" nodePool (${projectPool.join(', ')})`,
          );
        }
        if (node !== DEFAULT_EXECUTION_NODE && capability.backend !== 'agy') {
          throw new Error(
            `Backend "${capability.backend}" cannot run on remote execution node "${node}"; remote SSH nodes support only agy`,
          );
        }
      }
      return normalized;
    }
    const hasCompatibleNode = projectPool.some(node =>
      normalizeExecutionNode(node) === DEFAULT_EXECUTION_NODE || capability.backend === 'agy',
    );
    if (!hasCompatibleNode) {
      throw new Error(
        `Backend "${capability.backend}" has no compatible execution node in project "${project.id}" nodePool (${projectPool.join(', ')})`,
      );
    }
    return projectPool;
  }

  private workerPlacementSummary(task: Task, projectPool: readonly string[]) {
    const boundNode = (task.workerExecution ? boundWorkerNode(task.workerExecution) : null)
      ?? (task.threadNode ? normalizeExecutionNode(task.threadNode) : null);
    const queuePriority = task.workerExecution?.queuePriority ?? 'normal';
    if (boundNode !== null) {
      return {
        node: boundNode,
        placementStatus: 'bound' as const,
        queuePriority,
      };
    }
    const candidateNodes = task.workerExecution?.placement.kind === 'unbound'
      ? [...(task.workerExecution.placement.candidateNodes ?? projectPool)]
      : [...projectPool];
    return {
      node: null,
      placementStatus: 'unbound' as const,
      candidateNodes,
      queuePriority,
    };
  }

  private enqueue(taskId: string, key: string, text: string, provenance: InputProvenance): void {
    const task = this.store.actors.task(taskId);
    this.store.mailbox.receive(taskId, {
      id: `project:${taskId}:${key}`, chatId: task.chatId ?? '', senderId: 'runtime:project',
      chatType: 'group', text, attachments: [], createdAt: Date.now(),
    }, 'source', provenance);
  }

  event(projectId: string, key: string, text: string, taskId: string, category: string): void {
    const state = this.store.projects.routing(projectId);
    if (!state) throw new Error('Project has not been initialized');
    this.enqueue(state.coordinatorTaskId, key, text, { kind: 'agent', projectId, taskId, eventId: key, category });
  }

  async ensure(): Promise<void> {
    for (const config of this.configs) {
      await this.initialize(config);
    }
  }

  async initialize(config: ProjectConfig): Promise<void> {
    await this.projectLanes.run(config.id, async () => {
      const canonicalDirectory = await realpath(config.directory);
      const existing = this.store.projects.routing(config.id);
      if (existing) {
        if (existing.directory !== canonicalDirectory) throw new Error(`Project directory identity changed: ${config.id}`);
        return;
      }
      const prompt = [`Coordinate project ${config.name}.`, 'Read project board and follow your coordinator instructions.', config.instructions.trim()].filter(Boolean).join(' ');
      const sourceId = `project:${config.id}:coordinator`;
      const canonical = { ...config, directory: canonicalDirectory };
      this.store.transaction(() => {
        this.store.projects.ensureProjectRow(canonical);
        const existingCoordinator = this.store.actors.taskForSource(sourceId);
        const coordinatorId = existingCoordinator?.id ?? randomUUID();
        const coordinator = existingCoordinator ?? this.store.actors.createCoordinator({
          id: coordinatorId,
          projectId: config.id,
          sourceId,
          prompt,
          contextDirectory: join(this.settings.dataDir, 'tasks', coordinatorId),
          skillPath: this.settings.engineering?.skillPath ?? null,
        });
        this.enqueue(coordinator.id, 'initial', prompt, { kind: 'agent', projectId: config.id, taskId: coordinator.id, eventId: 'initial', category: 'project_start' });
      });
    });
  }

  async recordGitHubIssue(source: Source, project: ProjectConfig): Promise<boolean> {
    const tracked = this.store.projects.routing(project.id)?.issues.some(issue => issue.id === source.id) ?? false;
    const repository = project.repositories.find(candidate => candidate.name.toLowerCase() === source.repository.toLowerCase());
    if (!tracked) {
      if (!repository) return false;
      const decision = matchSource(source, repository.criteria);
      if (!decision.matches) {
        await this.initialize(project);
        this.store.projects.recordFilteredIssue(project.id, source, decision.reason);
        return false;
      }
    }
    await this.initialize(project);
    const state = this.store.projects.routing(project.id);
    if (!state) throw new Error('Project is not initialized');
    let emitted = false;
    this.store.transaction(() => {
      const update = this.store.projects.issue(project.id, source, `project:${project.id}`);
      if (update.changed) {
        this.event(
          project.id,
          update.eventId,
          `GitHub Issue facts as data. Check existing work before dispatch.\n${JSON.stringify(source)}`,
          state.coordinatorTaskId,
          'github_issue',
        );
        emitted = true;
      }
    });
    return emitted;
  }

  recordGitHubComment(projectId: string, comment: SourceComment): boolean {
    const state = this.store.projects.routing(projectId);
    if (!state) return false;
    let emitted = false;
    this.store.transaction(() => {
      const update = this.store.projects.comment(projectId, comment);
      if (update.changed) {
        this.event(
          projectId,
          update.eventId,
          `GitHub comment as data. Assess impact before forwarding. For a completed task, review its completion summary and dispatch a new linked task only when new work is needed.\n${JSON.stringify(comment)}`,
          state.coordinatorTaskId,
          'github_comment',
        );
        emitted = true;
      }
    });
    return emitted;
  }

  emitWatchUpdate(input: WatchUpdateEventInput): void {
    const state = this.store.projects.routing(input.projectId);
    if (!state) return;
    const watchRef = `${input.source.repository}#${input.source.number}`;
    const payload = {
      watchRef,
      kind: input.kind,
      previousRemoteState: input.previousRemoteState,
      remoteState: input.remoteState,
      baselineTerminal: input.baselineTerminal,
      source: input.source,
      watchingBusinessTasks: input.watchingTasks,
    };
    const kindText = input.kind === 'pull_request' ? 'PR' : 'Issue';
    this.event(
      input.projectId,
      input.eventId,
      `Watched external GitHub ${kindText} state update as data (not a new intake triage issue). Check watchingBusinessTasks and update or resume affected tasks.\n${JSON.stringify(payload)}`,
      state.coordinatorTaskId,
      'github_watch_update',
    );
  }

  emitWatchComment(input: WatchCommentEventInput): void {
    const state = this.store.projects.routing(input.projectId);
    if (!state) return;
    const watchRef = `${input.repository}#${input.number}`;
    const payload = {
      watchRef,
      kind: input.kind,
      remoteState: input.remoteState,
      comment: input.comment,
      watchingBusinessTasks: input.watchingTasks,
    };
    const kindText = input.kind === 'pull_request' ? 'PR' : 'Issue';
    this.event(
      input.projectId,
      input.eventId,
      `Watched external GitHub ${kindText} comment as data (not a new intake triage issue). Check watchingBusinessTasks to assess impact.\n${JSON.stringify(payload)}`,
      state.coordinatorTaskId,
      'github_watch_comment',
    );
  }

  observe(task: Task, key: string, text: string, category: 'question' | 'native_request' | 'execution_status'): void {
    const member = this.store.actors.membership(task.id);
    if (!member || member.role === 'coordinator') return;
    this.event(member.projectId, `${task.id}:${key}`, `Worker ${task.id} ${category}. A turn ending is not proof of completion.\n${text}`, task.id, category);
  }

  private directoryForTask(taskId: string, projectId: string, localDirectory: string): string {
    const profile = this.executionProfile(taskId);
    const node = normalizeExecutionNode(profile?.node);
    if (node === DEFAULT_EXECUTION_NODE) return localDirectory;
    const remote = this.settings.execution.nodes?.[node];
    return remote ? remoteProjectDirectory(remote, projectId, localDirectory, homedir()) : localDirectory;
  }

  runtimeDescriptor(taskId: string): {
    role: 'coordinator' | 'worker';
    projectId: string;
    taskId: string;
    coordinatorTaskId: string;
    directory: string;
    repositories: string[];
    projectInstructions: string;
  } | null {
    const member = this.store.actors.membership(taskId);
    if (!member) return null;
    const state = this.store.projects.routing(member.projectId), config = this.config(taskId);
    if (!state || !config) throw new Error('Project configuration unavailable');
    const directory = this.directoryForTask(taskId, state.id, state.directory);
    return {
      role: member.role,
      projectId: state.id,
      taskId,
      coordinatorTaskId: state.coordinatorTaskId,
      directory,
      repositories: config.repositories.map(item => item.name),
      projectInstructions: config.instructions,
    };
  }

  instructions(taskId: string): string {
    const descriptor = this.runtimeDescriptor(taskId);
    if (!descriptor) return '';
    const projectNote = descriptor.projectInstructions.trim();
    const repositories = descriptor.repositories.join(', ') || '（无）';
    const lines = ['\n## 当前项目与运行环境', ''];
    if (projectNote) lines.push(`- 项目说明：${projectNote}`);
    lines.push(
      `- 身份与目录：角色=${descriptor.role}；项目=${descriptor.projectId}；当前 taskId=${descriptor.taskId}；协调者 taskId=${descriptor.coordinatorTaskId}；项目目录=${descriptor.directory}；关联仓库=${repositories}`,
    );
    return lines.join('\n');
  }

  private buildTitleMap(tasks: readonly BusinessTask[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const bt of tasks) {
      map.set(bt.id, bt.title);
    }
    for (const bt of tasks) {
      for (const dep of bt.dependencies) {
        if (!map.has(dep.dependsOnTaskId)) {
          const depTask = this.store.projects.findBusinessTask(dep.dependsOnTaskId);
          if (depTask) map.set(dep.dependsOnTaskId, depTask.title);
        }
      }
    }
    return map;
  }

  private deriveTaskProjections(
    projectId: string,
    tasks: readonly BusinessTask[],
    openDecisions: readonly ProjectDecision[],
    titleById: ReadonlyMap<string, string>,
  ): DerivedTaskProjection[] {
    if (tasks.length === 0) return [];
    const allWorkerIds = [...new Set(tasks.flatMap(bt => bt.workerTaskIds))];
    const workersById = this.store.actors.tasksByIds(allWorkerIds);
    const completionsByActor = allWorkerIds.length > 0 ? this.store.actors.allCompletions() : new Map<string, TaskCompletionLedger>();
    const alertCounts = allWorkerIds.length > 0 ? this.store.mailbox.actorDeliveryAlertCounts() : new Map();
    const nextReminders = allWorkerIds.length > 0 ? this.store.mailbox.nextScheduledRemindersByActor() : new Map();
    const observedAtByActor = allWorkerIds.length > 0 ? this.store.actors.pendingRequestObservedAtByActor() : new Map<string, Map<string, number>>();

    const openDecisionsByTask = new Map<string, ProjectDecision[]>();
    for (const decision of openDecisions) {
      if (!decision.businessTaskId) continue;
      const list = openDecisionsByTask.get(decision.businessTaskId);
      if (list) list.push(decision);
      else openDecisionsByTask.set(decision.businessTaskId, [decision]);
    }

    return tasks.map(bt => {
      const taskOpenDecisions = openDecisionsByTask.get(bt.id) ?? [];
      const workerSnapshots: WorkerSignalSnapshot[] = [];
      const workerRows: DerivedTaskProjection['workerRows'] = [];

      for (const workerId of bt.workerTaskIds) {
        const worker = workersById.get(workerId);
        if (!worker) continue;
        const completion = completionsByActor.get(workerId) ?? this.store.actors.readCompletion(workerId);
        const assignmentStatus = assignmentStatusFromLedger(completion);
        const completedAt = completion.lifecycle.kind === 'completed' ? completion.lifecycle.at : null;
        const reqTimes = observedAtByActor.get(workerId);
        let earliestReq: { id: string; kind: Task['requests'][number]['kind']; prompt: string; observedAt: number } | null = null;
        for (const req of worker.requests) {
          const observedAt = reqTimes?.get(`${req.connectionEpoch}:${req.id}`) ?? worker.updatedAt;
          if (!earliestReq || observedAt < earliestReq.observedAt) {
            earliestReq = { id: req.id, kind: req.kind, prompt: req.prompt, observedAt };
          }
        }
        const alerts = alertCounts.get(workerId);
        const watchdog = this.runtimeSignals.watchdog?.get(workerId) ?? null;
        const slotQueued = this.runtimeSignals.workerSlots?.queuedFor(workerId) ?? null;
        const nextReminder = nextReminders.get(workerId) ?? null;

        workerSnapshots.push({
          taskId: worker.id,
          assignmentStatus,
          runtimeStatus: worker.status,
          executionStatus: worker.executionStatus,
          pendingRequest: earliestReq
            ? { kind: earliestReq.kind, prompt: earliestReq.prompt, observedAt: earliestReq.observedAt }
            : null,
          uncertainBarrierCount: alerts?.uncertainBarrierCount ?? 0,
          oldestUncertainBarrierAt: alerts?.oldestUncertainBarrierAt ?? null,
          watchdog,
          slotQueued,
          nextReminder,
          reason: worker.reason,
          recoveryAttempts: worker.recovery.attempts,
          recoveryLastError: worker.recovery.lastError,
          updatedAt: worker.updatedAt,
          completedAt,
        });

        workerRows.push({
          task: worker,
          assignmentStatus,
          completion,
          pendingRequest: earliestReq,
          watchdog,
          slotQueued,
        });
      }

      const activeDependencies = bt.dependencies
        .filter(dep => dep.satisfiedAt === null)
        .map(dep => {
          const title = titleById.get(dep.dependsOnTaskId);
          return title !== undefined ? { taskId: dep.dependsOnTaskId, title } : { taskId: dep.dependsOnTaskId };
        });

      const derived = deriveBusinessTaskState({
        declaredStatus: bt.declaredStatus,
        waitingCategory: bt.waitingCategory,
        waitingSummary: bt.waitingSummary,
        statusNote: bt.statusNote,
        closureOutcome: bt.closureOutcome,
        summary: bt.summary,
        statusUpdatedAt: bt.statusUpdatedAt,
        createdAt: bt.createdAt,
        updatedAt: bt.updatedAt,
        activeDependencies,
        workers: workerSnapshots,
        openDecisions: taskOpenDecisions.map(d => ({ id: d.id, title: d.title, createdAt: d.createdAt })),
      });

      let lastActivityAt = Math.max(bt.updatedAt, bt.statusUpdatedAt);
      for (const row of workerRows) {
        if (row.task.updatedAt > lastActivityAt) lastActivityAt = row.task.updatedAt;
      }
      for (const decision of taskOpenDecisions) {
        if (decision.updatedAt > lastActivityAt) lastActivityAt = decision.updatedAt;
      }

      return {
        businessTask: bt,
        derived,
        lastActivityAt,
        workerRows,
        openDecisions: taskOpenDecisions,
      };
    });
  }

  private sortActiveProjections(projections: DerivedTaskProjection[]): DerivedTaskProjection[] {
    return projections.sort((a, b) =>
      (a.derived.priorityOrder - b.derived.priorityOrder)
      || (b.lastActivityAt - a.lastActivityAt)
      || a.businessTask.id.localeCompare(b.businessTask.id),
    );
  }

  private filteredTriageIssues(projectId: string): Source[] {
    const raw = this.store.projects.triageIssues(projectId);
    const project = this.projectConfig(projectId);
    if (!project) return raw;
    return raw.filter(issue => matchesProjectIssue(issue, project));
  }

  private formatWorkerSlots() {
    const snapshot = this.runtimeSignals.workerSlots?.snapshot() ?? { nodes: [], sharedQueue: [] };
    return {
      nodes: snapshot.nodes.map(slot => ({
        node: slot.node,
        limit: slot.limit,
        runningCount: slot.runningTaskIds.length,
        runningByProject: slot.runningByProject,
        reservedCount: slot.reservedTaskIds.length,
        suspendedCount: slot.suspendedTaskIds.length,
        queuedCount: slot.queued.length,
        runningTaskIds: slot.runningTaskIds,
        suspendedTaskIds: slot.suspendedTaskIds,
        queuedTaskIds: slot.queued.map(item => item.taskId),
      })),
      sharedQueue: snapshot.sharedQueue.map(item => ({
        taskId: item.taskId,
        candidateNodes: item.candidateNodes,
        priority: item.priority,
        queuedAt: item.queuedAt,
      })),
    };
  }

  context(taskId: string): string {
    const member = this.store.actors.membership(taskId);
    if (!member) return '';
    const routing = this.store.projects.routing(member.projectId);
    if (!routing) throw new Error('Project unavailable');

    const reminders = this.store.mailbox.reminders({ projectId: member.projectId, taskId, offset: 0, limit: 100 }).reminders
      .filter(item => item.status === 'scheduled')
      .map(({ id, dueAt, text }) => ({ id, dueAt, text }));

    if (member.role === 'worker') {
      const completion = this.store.actors.readCompletion(taskId);
      const assignmentStatus = assignmentStatusFromLedger(completion);
      const workerBusinessTaskId = this.store.actors.businessTaskIdForActor(taskId);
      let assignedTaskSection = '当前所属业务任务（数据）：null\n';
      if (workerBusinessTaskId) {
        const bt = this.store.projects.getBusinessTask(member.projectId, businessTaskIdSchema.parse(workerBusinessTaskId));
        const openDecisions = this.store.projects.listDecisions(member.projectId, { statuses: ['open'], businessTaskId: bt.id });
        const titleById = this.buildTitleMap([bt]);
        const projection = this.deriveTaskProjections(member.projectId, [bt], openDecisions, titleById)[0]!;
        assignedTaskSection = `当前所属业务任务（数据；查关联 Issue 与已定案决策请调用 project_board 的 "my_task" 视图）：\n${JSON.stringify({
          id: bt.id,
          title: bt.title,
          goal: bt.goal.slice(0, RECORD_TEXT_LIMIT),
          goalTruncated: bt.goal.length > RECORD_TEXT_LIMIT,
          declaredStatus: bt.declaredStatus,
          ...(bt.waitingCategory ? { waitingCategory: bt.waitingCategory } : {}),
          ...(bt.waitingSummary ? { waitingSummary: bt.waitingSummary } : {}),
          derivedSubStatus: projection.derived.derivedSubStatus,
          summary: bt.summary,
          statusNote: bt.statusNote,
          issueIds: bt.issueIds,
        })}\n`;
      }
      const projectRuleRecords = this.store.projects.listCurrentNotes(member.projectId, {
        kind: 'rule',
        status: 'active',
        scopeKind: 'project',
      });
      const selectedRules = selectActiveRules(projectRuleRecords);
      const rulesSection = this.formatHotRulesSection(selectedRules, ACTIVE_RULES_HEADING);

      return [
        assignedTaskSection.trimEnd(),
        `当前委派状态（数据）：${JSON.stringify({ assignmentStatus, lifecycle: completion.lifecycle, completionHistory: completion.completionHistory })}`,
        `本任务待触发提醒（数据）：${JSON.stringify(reminders)}`,
        ...(rulesSection ? [rulesSection] : []),
      ].join('\n');
    }

    const now = Date.now();
    const since24h = now - RECENT_CHANGES_WINDOW_MS;
    const rotation = this.store.actors.coordinatorRotationState(taskId);
    const isRotatedGeneration = rotation.lastRotatedGeneration !== null
      && rotation.sessionGeneration === rotation.lastRotatedGeneration;
    const rotationNote = isRotatedGeneration
      ? `协调者会话代次：${rotation.sessionGeneration}（已轮换的新会话，以下实时盘面与生效规则直接来自数据库权威状态）。\n`
      : '';

    const projectConfig = this.projectConfig(member.projectId);
    const projectNodePool = projectConfig ? [...resolveProjectNodePool(projectConfig)] : [DEFAULT_EXECUTION_NODE];
    const activeTasks = this.store.projects.listBusinessTasks(member.projectId, { statuses: ['open', 'waiting', 'blocked'] });
    const openDecisions = this.store.projects.listDecisions(member.projectId, { statuses: ['open'] });
    const titleById = this.buildTitleMap(activeTasks);
    const sortedProjections = this.sortActiveProjections(
      this.deriveTaskProjections(member.projectId, activeTasks, openDecisions, titleById),
    );
    const digestItems = sortedProjections.slice(0, ACTIVE_BOARD_DIGEST_LIMIT).map(proj => {
      const bt = proj.businessTask;
      const visibleWorkers = proj.workerRows.filter(
        w => w.assignmentStatus === 'active' || w.pendingRequest !== null || w.watchdog !== null,
      );
      const completedWorkerCount = proj.workerRows.filter(
        w => w.assignmentStatus === 'delivered' || w.assignmentStatus === 'terminated',
      ).length;
      const supersededWorkerCount = proj.workerRows.filter(w => w.assignmentStatus === 'superseded').length;
      return {
        id: bt.id,
        title: singleLineBounded(bt.title, HANDOFF_TITLE_LIMIT),
        declaredStatus: bt.declaredStatus,
        ...(bt.waitingCategory ? { waitingCategory: bt.waitingCategory } : {}),
        ...(bt.waitingSummary ? { waitingSummary: bt.waitingSummary } : {}),
        derivedSubStatus: proj.derived.derivedSubStatus,
        supervisoryBucket: proj.derived.supervisoryBucket,
        subStatus: proj.derived.subStatus,
        needsDecision: proj.derived.needsDecision,
        hasExecutionAnomaly: proj.derived.hasExecutionAnomaly,
        ...(proj.derived.anomalySummary ? { anomalySummary: singleLineBounded(proj.derived.anomalySummary, DIGEST_NOTE_LIMIT) } : {}),
        ...(bt.waitingSummary
          ? (bt.summary ? { summary: singleLineBounded(bt.summary, DIGEST_NOTE_LIMIT) } : {})
          : bt.statusNote
            ? { statusNote: singleLineBounded(bt.statusNote, DIGEST_NOTE_LIMIT) }
            : (bt.summary ? { summary: singleLineBounded(bt.summary, DIGEST_NOTE_LIMIT) } : {})),
        ...(bt.issueIds.length ? { issueIds: bt.issueIds } : {}),
        ...(bt.watches.length > 0
          ? {
              watches: bt.watches.map(w => ({
                ref: w.ref,
                kind: w.kind,
                status: w.remoteState ?? w.syncStatus,
              })),
            }
          : {}),
        ...(bt.dependencies.some(d => d.satisfiedAt === null)
          ? {
              activeDependencies: bt.dependencies
                .filter(d => d.satisfiedAt === null)
                .map(d => ({ id: d.dependsOnTaskId, title: singleLineBounded(titleById.get(d.dependsOnTaskId) ?? d.dependsOnTaskId, OVERFLOW_TITLE_LIMIT) })),
            }
          : {}),
        ...(proj.derived.activeWorkerCount > 0 ? { activeWorkerCount: proj.derived.activeWorkerCount } : {}),
        ...(proj.derived.runningWorkerCount > 0 ? { runningWorkerCount: proj.derived.runningWorkerCount } : {}),
        ...(completedWorkerCount > 0 ? { completedWorkerCount } : {}),
        ...(supersededWorkerCount > 0 ? { supersededWorkerCount } : {}),
        ...(visibleWorkers.length > 0
          ? {
              workers: visibleWorkers.map(w => ({
                taskId: w.task.id,
                assignmentStatus: w.assignmentStatus,
                runtimeStatus: w.task.status,
                ...(w.task.executionStatus !== w.task.status ? { executionStatus: w.task.executionStatus } : {}),
                ...this.workerPlacementSummary(w.task, projectNodePool),
              })),
            }
          : {}),
        ...(proj.openDecisions.length ? { openDecisionIds: proj.openDecisions.map(d => d.id) } : {}),
        version: bt.version,
        updatedAt: bt.updatedAt,
      };
    });

    const overflowProjections = sortedProjections.slice(
      ACTIVE_BOARD_DIGEST_LIMIT,
      ACTIVE_BOARD_DIGEST_LIMIT + OVERFLOW_BOARD_DIGEST_LIMIT,
    );
    const overflowTasks = overflowProjections.map(proj => {
      const bt = proj.businessTask;
      return {
        id: bt.id,
        title: singleLineBounded(bt.title, OVERFLOW_TITLE_LIMIT),
        declaredStatus: bt.declaredStatus,
        ...(bt.waitingCategory ? { waitingCategory: bt.waitingCategory } : {}),
        ...(bt.waitingSummary ? { waitingSummary: singleLineBounded(bt.waitingSummary, OVERFLOW_NOTE_LIMIT) } : {}),
        derivedSubStatus: proj.derived.derivedSubStatus,
        ...(!bt.waitingSummary && bt.statusNote ? { statusNote: singleLineBounded(bt.statusNote, OVERFLOW_NOTE_LIMIT) } : {}),
        ...(bt.watches.length > 0 ? { watchRefs: bt.watches.map(w => w.ref) } : {}),
        ...(proj.derived.activeWorkerCount > 0 ? { activeWorkerCount: proj.derived.activeWorkerCount } : {}),
        ...(proj.derived.runningWorkerCount > 0 ? { runningWorkerCount: proj.derived.runningWorkerCount } : {}),
      };
    });
    const omittedActiveTaskCount = Math.max(
      0,
      sortedProjections.length - digestItems.length - overflowTasks.length,
    );

    const boardDigest = {
      totalActiveTasks: sortedProjections.length,
      shownCount: digestItems.length,
      ...(overflowTasks.length > 0 ? { overflowCount: overflowTasks.length } : {}),
      truncated: omittedActiveTaskCount > 0,
      ...(omittedActiveTaskCount > 0 ? { omittedActiveTaskCount } : {}),
      tasks: digestItems,
      ...(overflowTasks.length > 0 ? { overflowTasks } : {}),
    };

    const recentlyClosedTasks = this.store.projects.listRecentlyClosedBusinessTasks(member.projectId, since24h, RECENT_CHANGES_LIMIT)
      .map(bt => ({
        id: bt.id,
        title: singleLineBounded(bt.title, ACTIVE_BOARD_TITLE_LIMIT),
        closureOutcome: bt.closureOutcome,
        summary: singleLineBounded(bt.summary, DIGEST_NOTE_LIMIT),
        closedAt: bt.statusUpdatedAt,
      }));
    const recentlyResolvedDependencies = this.store.projects.listRecentlyResolvedDependencies(member.projectId, since24h, RECENT_CHANGES_LIMIT)
      .map(dep => ({
        businessTaskId: dep.businessTaskId,
        businessTaskTitle: singleLineBounded(dep.businessTaskTitle, ACTIVE_BOARD_TITLE_LIMIT),
        at: dep.at,
      }));
    const triageIssueCount = this.filteredTriageIssues(member.projectId).length;
    const recentChanges = {
      triageIssueCount,
      recentlyClosedTasks,
      recentlyResolvedDependencies,
    };

    const workerSlots = this.formatWorkerSlots();
    const activeRuleRecords = this.store.projects.listCurrentNotes(member.projectId, {
      kind: 'rule',
      status: 'active',
    }).filter(record => record.scope.kind === 'project' || record.scope.kind === 'coordinator');
    const selectedRules = selectActiveRules(activeRuleRecords);
    const rulesSection = this.formatHotRulesSection(selectedRules, ACTIVE_RULES_HEADING);

    const sections: string[] = [];
    if (rotationNote) sections.push(rotationNote.trimEnd());
    sections.push(
      `当前活跃任务权威盘面（数据，按优先级与最近更新排序；查完整详情、分页、已归档任务或参考备忘请调用 project_board）：\n${JSON.stringify(boardDigest)}`,
    );
    sections.push(`近 24 小时变更与未分诊 Issue（数据）：\n${JSON.stringify(recentChanges)}`);
    sections.push(
      `等待用户回复的未决人工决策（数据）：${JSON.stringify(openDecisions.map(d => ({
        id: d.id,
        title: d.title,
        businessTaskId: d.businessTaskId,
        options: d.options.map(o => ({ id: o.id, label: o.label, ...(o.recommended ? { recommended: true } : {}) })),
        createdAt: d.createdAt,
      })))}`,
    );
    sections.push(
      `项目默认候选节点池（数据）：${JSON.stringify(projectNodePool)}\nWorker 允许执行配置列表（数据，不含节点）：${JSON.stringify(workerCapabilityAllowlist(this.settings.execution))}\n各物理机实时 Worker 槽位与共享队列（数据）：${JSON.stringify(workerSlots)}`,
    );
    if (rulesSection) sections.push(rulesSection);
    sections.push(`本任务待触发提醒（数据）：${JSON.stringify(reminders)}`);

    return sections.join('\n');
  }

  private formatHotRulesSection(selection: ActiveRulesSelection, heading: string): string {
    if (selection.rules.length === 0 && selection.omittedCount === 0) return '';
    const lines = [
      `${heading}（kind="rule"，status="active"；预算 ${selection.budgetChars} 字符；查归档规则或参考备忘请调用 project_board 的 "rules" 视图）：`,
      JSON.stringify(selection.rules),
    ];
    if (selection.omittedCount > 0) {
      lines.push(
        `生效规则预算提示：为满足 ${selection.budgetChars} 字符预算，已省略 ${selection.omittedCount} 条较早规则（键名：${JSON.stringify(selection.omittedKeys)}${selection.omittedMore > 0 ? `，另有 ${selection.omittedMore} 条` : ''}）。请调用 project_board 的 "rules" 视图查看全部规则。`,
      );
    }
    return lines.join('\n');
  }

  async call(
    callerId: string,
    raw: unknown,
    assertActive?: () => void,
    _identity?: TurnIdentity,
    options?: ProjectCallOptions,
  ): Promise<unknown> {
    if (this.closing) throw new Error('Project runtime is stopping');
    assertActive?.();
    const member = this.store.actors.membership(callerId);
    if (!member || !this.config(callerId)) throw new Error('Task is not bound to an enabled project');

    const call = (member.role === 'coordinator' ? coordinatorToolCallSchema : workerToolCallSchema).parse(raw);

    if (call.tool === 'project_board') {
      return member.role === 'coordinator'
        ? this.coordinatorProjectBoard(member.projectId, callerId, call.arguments as CoordinatorProjectBoardArgs)
        : this.workerProjectBoard(member.projectId, callerId, call.arguments as WorkerProjectBoardArgs);
    }

    const requestId = call.arguments.requestId;
    let verifiedGroup: { chatId: string | null; generation: number } | null = null;
    if (call.tool === 'send_group_message') {
      const precheck = this.store.projects.receipt(member.projectId, callerId, requestId);
      if (precheck?.status !== 'committed') {
        verifiedGroup = { chatId: this.store.actors.task(callerId).chatId, generation: groupGeneration(this.store, callerId) };
        await this.host.verifyGroup(callerId);
        assertActive?.();
      }
    }

    return this.projectLanes.run(member.projectId, async () => {
      assertActive?.();
      const fingerprint = hash(JSON.stringify(call));
      const old = this.store.projects.receipt(member.projectId, callerId, requestId);
      if (old && old.fingerprint !== fingerprint) {
        throw new ProjectCommandConflictError('Project request ID already has different content');
      }
      if (old?.status === 'committed') {
        if (call.tool === 'send_agent_message' || call.tool === 'send_group_message') {
          return this.messageReceipt(old.value);
        }
        if (call.tool === 'manage_reminder') {
          const targetId = call.arguments.action === 'schedule'
            ? reminderId(member.projectId, callerId, call.arguments.requestId)
            : call.arguments.reminderId;
          const current = this.store.mailbox.reminder({
            projectId: member.projectId,
            taskId: callerId,
            reminderId: targetId,
          });
          if (!current) throw new Error('Reminder receipt has no matching reminder');
          return { accepted: true, reminder: current };
        }
        return old.value;
      }

      if (call.tool === 'send_group_message') {
        if (
          !verifiedGroup
          || verifiedGroup.chatId !== this.store.actors.task(callerId).chatId
          || verifiedGroup.generation !== groupGeneration(this.store, callerId)
        ) {
          throw new Error('Task group binding changed');
        }
      }

      return this.store.transaction(() => {
        assertActive?.();
        switch (call.tool) {
          case 'send_agent_message': {
            const receipt = this.acceptAgentMessage(callerId, member, call.arguments);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, receipt, 'send_agent_message', null);
            return this.messageReceipt(receipt);
          }
          case 'send_group_message': {
            const receipt = this.acceptGroupMessage(callerId, member, call.arguments);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, receipt, 'send_group_message', null);
            return this.messageReceipt(receipt);
          }
          case 'manage_reminder': {
            const result = this.handleManageReminder(callerId, member.projectId, call.arguments);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, result, 'manage_reminder', call.arguments.action);
            return result;
          }
          case 'manage_business_task': {
            const result = this.handleManageBusinessTask(callerId, member.projectId, call.arguments, options?.expectedBusinessTaskVersion);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, result, 'manage_business_task', call.arguments.action);
            return result;
          }
          case 'manage_worker': {
            const result = this.handleManageWorker(callerId, member.projectId, call.arguments);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, result, 'manage_worker', call.arguments.action);
            return result;
          }
          case 'manage_decision': {
            const result = this.handleManageDecision(callerId, member.projectId, call.arguments);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, result, 'manage_decision', call.arguments.action);
            return result;
          }
          case 'manage_project_rule': {
            const result = this.handleManageProjectRule(callerId, member.projectId, call.arguments);
            this.store.projects.saveReceipt(member.projectId, callerId, requestId, fingerprint, result, 'manage_project_rule', call.arguments.action);
            return result;
          }
          default: {
            const exhaustive: never = call;
            return exhaustive;
          }
        }
      });
    });
  }

  private acceptAgentMessage(callerId: string, member: { projectId: string; role: 'coordinator' | 'worker' }, args: AgentMessageArgs) {
    const target = this.store.actors.membership(args.taskId);
    const state = this.store.projects.routing(member.projectId);
    if (!state || !target || target.projectId !== member.projectId || target.role === member.role
      || (member.role === 'coordinator' ? state.coordinatorTaskId !== callerId : state.coordinatorTaskId !== args.taskId)) {
      throw new Error('Agent messages require this project coordinator and one of its Workers');
    }
    const references: string[] = [];
    const sources: Inbox['message'][] = [];
    for (const reference of args.references ?? []) {
      if (typeof reference === 'string') { references.push(reference); continue; }
      const input = this.store.mailbox.input(callerId, reference.messageId);
      if (!input || input.status === 'dropped' || input.origin !== 'user' || input.provenance.kind !== 'user'
        || input.provenance.message.chatType !== 'group' || input.provenance.message.senderId !== this.settings.feishu.userOpenId
        || input.provenance.message.senderId !== reference.senderId || input.provenance.message.chatId !== reference.chatId) {
        throw new Error('Owner message reference must match an actual saved input, author and group');
      }
      sources.push(input.provenance.message);
    }
    const inputId = `agent-message:${hash(JSON.stringify([member.projectId, callerId, args.requestId]))}`;
    const recipient = this.store.actors.task(args.taskId);
    this.store.mailbox.receive(args.taskId, {
      id: inputId, chatId: recipient.chatId ?? '', senderId: `agent:${callerId}`,
      chatType: 'group', text: args.text, attachments: [], createdAt: Date.now(),
    }, 'source', {
      kind: 'agent_message', projectId: member.projectId, fromTaskId: callerId, toTaskId: args.taskId,
      requestId: args.requestId, references, sources,
    });
    return { kind: 'agent' as const, inputId, fromTaskId: callerId, toTaskId: args.taskId };
  }

  private acceptGroupMessage(
    callerId: string,
    member: { projectId: string; role: 'coordinator' | 'worker' },
    args: GroupMessageArgs,
  ) {
    if (member.role !== 'coordinator') throw new Error('Only the coordinator can send group messages');
    const task = this.store.actors.task(callerId);
    if (!task.chatId) throw new Error('Project group is unavailable');
    const outputId = this.store.outbox.enqueueGroupMessage(callerId, args.text, {
      project_id: member.projectId, request_id: args.requestId, chat_id: task.chatId, generation: groupGeneration(this.store, callerId),
    });
    return { kind: 'group' as const, outputId, fromTaskId: callerId, chatId: task.chatId };
  }

  private messageReceipt(value: unknown): unknown {
    const receipt = z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('agent'), inputId: z.string(), fromTaskId: z.string(), toTaskId: z.string() }),
      z.strictObject({ kind: z.literal('group'), outputId: z.string(), fromTaskId: z.string(), chatId: z.string() }),
    ]).parse(value);
    if (receipt.kind === 'agent') {
      const input = this.store.mailbox.input(receipt.toTaskId, receipt.inputId);
      if (!input) throw new Error('Accepted message input is missing');
      return { accepted: true, ...receipt, status: input.status, error: input.error };
    }
    const output = this.store.outbox.outputs(receipt.fromTaskId).find(row => row.id === receipt.outputId);
    if (!output) throw new Error('Accepted group output is missing');
    return {
      accepted: true, ...receipt, status: output.status, error: output.error,
      messageId: this.store.outbox.groupMessage(receipt.outputId)?.message_id ?? null,
    };
  }

  private handleManageReminder(callerId: string, projectId: string, args: ManageReminderArgs) {
    const owner = { projectId, taskId: callerId };
    const reminder = args.action === 'schedule'
      ? this.store.mailbox.scheduleReminder({
          ...owner,
          id: reminderId(projectId, callerId, args.requestId),
          requestId: args.requestId,
          dueAt: args.dueAt,
          text: args.text,
          createdAt: Date.now(),
          status: 'scheduled',
        })
      : this.store.mailbox.cancelReminder({ ...owner, reminderId: args.reminderId }, Date.now());
    return { accepted: true, reminder };
  }

  private resolveBusinessSource(state: ProjectState, input: BusinessTaskSourceInput, now: number): BusinessSource {
    switch (input.kind) {
      case 'manual':
        return businessSourceSchema.parse({ kind: 'manual', createdAt: now });
      case 'issue': {
        const issue = state.issues.find(item => item.id === input.issueId);
        if (!issue) throw new Error(`Tracked project issue "${input.issueId}" does not exist in project "${state.id}"`);
        return businessSourceSchema.parse({
          kind: 'issue',
          issueId: issue.id,
          repository: issue.repository,
          number: issue.number,
          url: issue.url,
          title: issue.title,
        });
      }
      case 'user_input': {
        const inbox = this.store.mailbox.input(state.coordinatorTaskId, input.inputId);
        if (
          !inbox
          || inbox.status === 'dropped'
          || inbox.requestId !== null
          || inbox.origin !== 'user'
          || inbox.provenance.kind !== 'user'
          || inbox.provenance.message.id !== inbox.id
          || inbox.provenance.message.senderId !== this.settings.feishu.userOpenId
        ) {
          throw new Error('user_input source requires an available verified owner input in coordinator inbox');
        }
        const msg = inbox.provenance.message;
        return businessSourceSchema.parse({
          kind: 'user_input',
          messageId: msg.id,
          chatId: msg.chatId || 'dashboard',
          senderId: msg.senderId,
          text: msg.text,
          ...(msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
          createdAt: msg.createdAt,
        });
      }
      case 'worker_report': {
        const inbox = this.store.mailbox.input(state.coordinatorTaskId, input.inputId);
        if (!inbox || inbox.status === 'dropped' || inbox.requestId !== null) {
          throw new Error('worker_report source requires an available worker message in coordinator inbox');
        }
        const provenance = inbox.provenance;
        if (
          provenance.kind !== 'agent_message'
          || provenance.projectId !== state.id
          || provenance.toTaskId !== state.coordinatorTaskId
          || !state.members.some(m => m.taskId === provenance.fromTaskId && m.role === 'worker')
        ) {
          throw new Error('worker_report source requires an available worker message in coordinator inbox');
        }
        return businessSourceSchema.parse({
          kind: 'worker_report',
          coordinatorTaskId: state.coordinatorTaskId,
          inputId: inbox.id,
          fromTaskId: provenance.fromTaskId,
          text: inbox.message.text,
          createdAt: inbox.message.createdAt,
        });
      }
      default: {
        const exhaustive: never = input;
        return exhaustive;
      }
    }
  }

  private validateWorkerAuthorization(state: ProjectState, auth: WorkerAuthorization): void {
    if (auth.kind === 'decision') {
      const decision = this.store.projects.findDecision(auth.decisionId);
      if (!decision || decision.projectId !== state.id || decision.status !== 'resolved') {
        throw new Error('Worker authorization decision must belong to this project and be resolved');
      }
      return;
    }
    const inbox = this.store.mailbox.input(state.coordinatorTaskId, auth.messageId);
    if (
      !inbox
      || inbox.status === 'dropped'
      || inbox.origin !== 'user'
      || inbox.provenance.kind !== 'user'
      || inbox.provenance.message.chatType !== 'group'
      || inbox.provenance.message.senderId !== this.settings.feishu.userOpenId
      || inbox.provenance.message.senderId !== auth.senderId
    ) {
      throw new Error('Worker authorization user_message must match a verified owner input in coordinator inbox');
    }
    const savedChatId = inbox.provenance.message.chatId;
    const chatMatches = savedChatId === auth.chatId || (savedChatId === '' && auth.chatId === 'dashboard');
    if (!chatMatches) {
      throw new Error('Worker authorization user_message chatId does not match the saved owner input');
    }
  }

  private closeBusinessTaskAtomic(input: {
    projectId: string;
    coordinatorTaskId: string;
    callerId: string;
    businessTaskId: BusinessTask['id'];
    outcome: BusinessTaskClosureOutcome;
    summary: string;
    deliverables?: readonly Deliverable[];
    addDeliverables?: readonly Deliverable[];
    autoFinishWorkers: boolean;
    dismissOpenDecisionsReason?: string;
    requestId: string;
    expectedVersion?: number;
    now: number;
  }): CloseBusinessTaskAtomicResult {
    const task = this.store.projects.getBusinessTask(input.projectId, input.businessTaskId);
    if (input.expectedVersion !== undefined && task.version !== input.expectedVersion) {
      throw new ProjectCommandConflictError('Business task version conflict');
    }
    if (task.declaredStatus === 'closed') {
      throw new ProjectCommandConflictError('Business task is already closed');
    }

    const workersById = this.store.actors.tasksByIds(task.workerTaskIds);
    const blockingWorkerIds: string[] = [];
    const activeWorkerIds: string[] = [];

    for (const workerId of task.workerTaskIds) {
      const worker = workersById.get(workerId);
      if (!worker) continue;
      const hasPendingApprovals = this.store.outbox.approvals(workerId).some(
        approval => approval.status === 'pending' || approval.status === 'processing' || approval.status === 'uncertain',
      );
      if (
        worker.status === 'running'
        || worker.executionStatus === 'running'
        || worker.requests.length > 0
        || hasPendingApprovals
      ) {
        blockingWorkerIds.push(workerId);
      } else if (!this.store.actors.isCompleted(workerId)) {
        activeWorkerIds.push(workerId);
      }
    }

    if (blockingWorkerIds.length > 0) {
      throw new ProjectCommandConflictError(
        `Cannot close business task while workers are still running or have pending requests/approvals: ${blockingWorkerIds.join(', ')}`,
        { blockingWorkerIds },
      );
    }

    if (activeWorkerIds.length > 0 && !input.autoFinishWorkers) {
      throw new ProjectCommandConflictError(
        `Cannot close business task while active workers remain unfinished (finish them first or pass autoFinishWorkers: true): ${activeWorkerIds.join(', ')}`,
        { activeWorkerIds },
      );
    }

    const autoFinishedWorkerIds: string[] = [];
    if (activeWorkerIds.length > 0 && input.autoFinishWorkers) {
      const autoOutcome = input.outcome === 'delivered' ? 'delivered' : 'terminated';
      const autoSummary = `随业务任务关闭自动收口：${input.summary}`;
      for (const workerId of activeWorkerIds) {
        this.store.actors.recordCompletion({
          taskId: workerId,
          callerId: input.callerId,
          projectId: input.projectId,
          requestId: `auto-close:${input.requestId}:${workerId}`,
          outcome: autoOutcome,
          summary: autoSummary,
          deliveryReferences: [],
          inboxSequence: this.store.mailbox.inputSequence(workerId),
          pendingInputIds: this.store.mailbox.pendingForActor(workerId)
            .filter(item => isContinuationProvenance(item.provenance))
            .map(item => item.id),
          at: input.now,
        });
        autoFinishedWorkerIds.push(workerId);
      }
    }

    const openDecisions = this.store.projects.listDecisions(input.projectId, {
      statuses: ['open'],
      businessTaskId: task.id,
    });
    if (openDecisions.length > 0 && !input.dismissOpenDecisionsReason) {
      const openDecisionIds = openDecisions.map(d => d.id);
      throw new ProjectCommandConflictError(
        `Cannot close business task while open human decisions exist (resolve them first or pass dismissOpenDecisionsReason): ${openDecisionIds.join(', ')}`,
        { openDecisionIds },
      );
    }

    const dismissedDecisionIds: string[] = [];
    if (openDecisions.length > 0 && input.dismissOpenDecisionsReason) {
      for (const decision of openDecisions) {
        this.store.projects.resolveDecision({
          projectId: input.projectId,
          decisionId: decision.id,
          resolution: {
            kind: 'dismissed',
            channel: 'coordinator',
            reason: input.dismissOpenDecisionsReason,
            actor: input.callerId,
            at: input.now,
          },
          responseIdempotencyKey: `auto-close:${input.requestId}:${decision.id}`,
          now: input.now,
        });
        dismissedDecisionIds.push(decision.id);
      }
    }

    const closed = this.store.projects.closeBusinessTask({
      projectId: input.projectId,
      businessTaskId: task.id,
      authorTaskId: input.callerId,
      outcome: input.outcome,
      summary: input.summary,
      ...(input.deliverables !== undefined ? { deliverables: input.deliverables } : {}),
      ...(input.addDeliverables !== undefined ? { addDeliverables: input.addDeliverables } : {}),
      requestId: input.requestId,
      ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
      now: input.now,
    });

    const coordinator = this.store.actors.task(input.coordinatorTaskId);
    const outcomeText = closureOutcomeLabel(input.outcome);
    for (const notice of closed.unblockedTasks) {
      const dep = notice.waitingTask;
      const eventId = `dep-resolved:${dep.id}:${closed.businessTask.id}:${closed.businessTask.version}`;
      const text = [
        `等待前置依赖已解除：前置业务任务「${closed.businessTask.title}」(${closed.businessTask.id}) 已关闭（${outcomeText}）。`,
        `关闭摘要：${closed.businessTask.summary}`,
        `下游业务任务「${dep.title}」(${dep.id}) 的全部前置依赖（${notice.resolvedDependsOnTaskIds.join(', ')}）均已满足，已自动恢复为 open（awaiting_coordinator）。`,
      ].join('\n');
      this.store.mailbox.receive(
        input.coordinatorTaskId,
        {
          id: eventId,
          chatId: coordinator.chatId ?? '',
          senderId: 'runtime:project',
          chatType: 'group',
          text,
          attachments: [],
          createdAt: input.now,
        },
        'source',
        {
          kind: 'agent',
          projectId: input.projectId,
          taskId: input.coordinatorTaskId,
          eventId,
          category: 'dependency_resolved',
        },
      );
    }

    return {
      businessTask: closed.businessTask,
      autoFinishedWorkerIds,
      dismissedDecisionIds,
      unblockedTaskIds: closed.unblockedTasks.map(item => item.waitingTask.id),
    };
  }

  private handleManageBusinessTask(
    callerId: string,
    projectId: string,
    args: ManageBusinessTaskArgs,
    expectedVersion?: number,
  ) {
    const state = this.store.projects.project(projectId);
    if (!state) throw new Error('Project unavailable');
    const now = Date.now();

    switch (args.action) {
      case 'create': {
        const source = this.resolveBusinessSource(state, args.source, now);
        const created = this.store.projects.createBusinessTask({
          projectId,
          coordinatorTaskId: callerId,
          title: args.title,
          ...(args.goal !== undefined ? { goal: args.goal } : {}),
          status: args.status,
          ...(args.waitingCategory !== undefined ? { waitingCategory: args.waitingCategory } : {}),
          ...(args.waitingSummary !== undefined ? { waitingSummary: args.waitingSummary } : {}),
          ...(args.statusNote !== undefined ? { statusNote: args.statusNote } : {}),
          ...(args.summary !== undefined ? { summary: args.summary } : {}),
          ...(args.deliverables !== undefined ? { deliverables: args.deliverables } : {}),
          ...(args.issueIds !== undefined ? { issueIds: args.issueIds } : {}),
          ...(args.watchRefs !== undefined ? { watchRefs: args.watchRefs } : {}),
          ...(args.waitForTaskIds !== undefined ? { waitForTaskIds: args.waitForTaskIds } : {}),
          source,
          requestId: args.requestId,
          now,
        });
        return {
          businessTask: created.businessTask,
          ...(created.existingTasksForIssues.length > 0 ? { existingTasksForIssues: created.existingTasksForIssues } : {}),
        };
      }
      case 'update': {
        const current = this.store.projects.getBusinessTask(projectId, args.businessTaskId);
        if (expectedVersion !== undefined && current.version !== expectedVersion) {
          throw new ProjectCommandConflictError('Business task version conflict');
        }
        if (current.declaredStatus === 'closed') {
          throw new ProjectCommandConflictError('Business task is closed; explicitly reopen it first');
        }
        const businessTask = this.store.projects.updateBusinessTask({
          projectId,
          businessTaskId: args.businessTaskId,
          authorTaskId: callerId,
          requestId: args.requestId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.goal !== undefined ? { goal: args.goal } : {}),
          ...(args.status !== undefined ? { status: args.status } : {}),
          ...(args.waitingCategory !== undefined ? { waitingCategory: args.waitingCategory } : {}),
          ...(args.waitingSummary !== undefined ? { waitingSummary: args.waitingSummary } : {}),
          ...(args.statusNote !== undefined ? { statusNote: args.statusNote } : {}),
          ...(args.summary !== undefined ? { summary: args.summary } : {}),
          ...(args.deliverables !== undefined ? { deliverables: args.deliverables } : {}),
          ...(args.addDeliverables !== undefined ? { addDeliverables: args.addDeliverables } : {}),
          ...(args.issueIds !== undefined ? { issueIds: args.issueIds } : {}),
          ...(args.addIssueIds !== undefined ? { addIssueIds: args.addIssueIds } : {}),
          ...(args.watchRefs !== undefined ? { watchRefs: args.watchRefs } : {}),
          ...(args.addWatchRefs !== undefined ? { addWatchRefs: args.addWatchRefs } : {}),
          ...(args.removeWatchRefs !== undefined ? { removeWatchRefs: args.removeWatchRefs } : {}),
          ...(args.waitForTaskIds !== undefined ? { waitForTaskIds: args.waitForTaskIds } : {}),
          now,
        });
        return { businessTask };
      }
      case 'close': {
        return this.closeBusinessTaskAtomic({
          projectId,
          coordinatorTaskId: state.coordinatorTaskId,
          callerId,
          businessTaskId: args.businessTaskId,
          outcome: args.outcome,
          summary: args.summary,
          ...(args.deliverables !== undefined ? { deliverables: args.deliverables } : {}),
          ...(args.addDeliverables !== undefined ? { addDeliverables: args.addDeliverables } : {}),
          autoFinishWorkers: args.autoFinishWorkers,
          ...(args.dismissOpenDecisionsReason !== undefined ? { dismissOpenDecisionsReason: args.dismissOpenDecisionsReason } : {}),
          requestId: args.requestId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          now,
        });
      }
      case 'reopen': {
        const current = this.store.projects.getBusinessTask(projectId, args.businessTaskId);
        if (expectedVersion !== undefined && current.version !== expectedVersion) {
          throw new ProjectCommandConflictError('Business task version conflict');
        }
        if (current.declaredStatus !== 'closed') {
          throw new ProjectCommandConflictError('Business task is not closed');
        }
        const businessTask = this.store.projects.reopenBusinessTask({
          projectId,
          businessTaskId: args.businessTaskId,
          authorTaskId: callerId,
          summary: args.summary,
          status: args.status,
          ...(args.waitingCategory !== undefined ? { waitingCategory: args.waitingCategory } : {}),
          ...(args.waitingSummary !== undefined ? { waitingSummary: args.waitingSummary } : {}),
          ...(args.statusNote !== undefined ? { statusNote: args.statusNote } : {}),
          ...(args.watchRefs !== undefined ? { watchRefs: args.watchRefs } : {}),
          ...(args.waitForTaskIds !== undefined ? { waitForTaskIds: args.waitForTaskIds } : {}),
          requestId: args.requestId,
          ...(expectedVersion !== undefined ? { expectedVersion } : {}),
          now,
        });
        return { businessTask };
      }
      default: {
        const exhaustive: never = args;
        return exhaustive;
      }
    }
  }

  private handleManageWorker(callerId: string, projectId: string, args: ManageWorkerArgs) {
    const state = this.store.projects.project(projectId);
    if (!state) throw new Error('Project unavailable');
    const now = Date.now();

    switch (args.action) {
      case 'dispatch': {
        const projectConfig = this.projectConfig(projectId);
        if (!projectConfig) throw new Error('Project configuration unavailable');
        const capability = this.workerCapabilityForDispatch(args.execution);
        const requestedNodes = args.candidateNodes !== undefined
          ? [...args.candidateNodes]
          : (args.execution.node !== undefined ? [args.execution.node] : null);
        const effectiveCandidateNodes = this.validateWorkerCandidateNodes(projectConfig, capability, requestedNodes);
        if (args.authorization !== undefined) {
          this.validateWorkerAuthorization(state, args.authorization);
        }

        let predecessor: TaskCompletionLedger | undefined;
        if (args.predecessorWorkerId) {
          const prevMember = this.store.actors.membership(args.predecessorWorkerId);
          predecessor = this.store.actors.readCompletion(args.predecessorWorkerId);
          if (!prevMember || prevMember.projectId !== projectId || prevMember.role !== 'worker' || predecessor.lifecycle.kind !== 'completed') {
            throw new Error('predecessorWorkerId must refer to a completed Worker in this project');
          }
        }

        let supersededTask: Task | undefined;
        let supersededLastSummary: string | null = null;
        if (args.supersedeWorkerId) {
          const targetMember = this.store.actors.membership(args.supersedeWorkerId);
          if (!targetMember || targetMember.projectId !== projectId || targetMember.role !== 'worker') {
            throw new Error('supersedeWorkerId must refer to a Worker in this project');
          }
          const targetBusinessTaskId = this.store.actors.businessTaskIdForActor(args.supersedeWorkerId);
          if (!args.businessTaskId || targetBusinessTaskId !== args.businessTaskId) {
            throw new Error('supersedeWorkerId must belong to the same businessTaskId');
          }
          if (this.store.actors.isCompleted(args.supersedeWorkerId)) {
            throw new ProjectCommandConflictError('supersedeWorkerId is already finished; use predecessorWorkerId to reference a completed worker');
          }
          supersededTask = this.store.actors.task(args.supersedeWorkerId);
          supersededLastSummary = this.store.actors.lastFinalSummary(args.supersedeWorkerId);
        }

        let business: BusinessTask;
        let existingTasksForIssues: ReturnType<ControlPlaneStore['projects']['createBusinessTask']>['existingTasksForIssues'] = [];
        if (args.businessTaskId !== undefined) {
          business = this.store.projects.getBusinessTask(projectId, args.businessTaskId);
          if (business.declaredStatus === 'closed') {
            throw new ProjectCommandConflictError('Business task is closed; explicitly reopen it first');
          }
        } else if (args.newTask !== undefined) {
          const source = this.resolveBusinessSource(state, args.newTask.source, now);
          const created = this.store.projects.createBusinessTask({
            projectId,
            coordinatorTaskId: callerId,
            title: args.newTask.title,
            ...(args.newTask.goal !== undefined ? { goal: args.newTask.goal } : {}),
            status: 'open',
            ...(args.newTask.summary !== undefined ? { summary: args.newTask.summary } : {}),
            ...(args.newTask.issueIds !== undefined ? { issueIds: args.newTask.issueIds } : {}),
            ...(args.newTask.watchRefs !== undefined ? { watchRefs: args.newTask.watchRefs } : {}),
            source,
            requestId: args.requestId,
            now,
          });
          business = created.businessTask;
          existingTasksForIssues = created.existingTasksForIssues;
        } else {
          throw new Error('Provide exactly one of businessTaskId or newTask');
        }

        const sourceId = `project:${projectId}:dispatch:${callerId}:${args.requestId}`;
        if (this.store.actors.taskForSource(sourceId)) {
          throw new ProjectCommandConflictError('Dispatch conflicts with an accepted task');
        }

        const workerId = stableId(sourceId);
        const linkedIssueId = business.source.kind === 'issue'
          ? business.source.issueId
          : (business.issueIds.length === 1 ? business.issueIds[0]! : null);

        const task = this.store.actors.createWorker({
          id: workerId,
          projectId,
          sourceId,
          prompt: args.prompt,
          displayTitle: args.title,
          dispatchedAt: now,
          dispatchRequestId: args.requestId,
          dispatchedByActorId: callerId,
          contextDirectory: join(this.settings.dataDir, 'tasks', workerId),
          skillPath: this.settings.engineering?.skillPath ?? null,
          capability,
          placement: { kind: 'unbound', candidateNodes: requestedNodes },
          queuePriority: args.priority,
          queuedAt: now,
          issueId: linkedIssueId,
          businessTaskId: business.id,
          predecessorActorId: args.predecessorWorkerId ?? args.supersedeWorkerId ?? null,
          authorization: args.authorization ?? null,
          createdAt: now,
        });

        this.store.projects.assignBusinessTask(projectId, business.id, task.id, callerId, { requestId: args.requestId, now });

        if (args.supersedeWorkerId && supersededTask) {
          this.store.actors.recordCompletion({
            taskId: args.supersedeWorkerId,
            callerId,
            projectId,
            requestId: `supersede:${args.requestId}:${args.supersedeWorkerId}`,
            outcome: 'superseded',
            summary: `由新执行者 ${task.id}（${args.title}）接替`,
            deliveryReferences: [],
            inboxSequence: this.store.mailbox.inputSequence(args.supersedeWorkerId),
            pendingInputIds: this.store.mailbox.pendingForActor(args.supersedeWorkerId)
              .filter(item => isContinuationProvenance(item.provenance))
              .map(item => item.id),
            supersededByActorId: task.id,
            at: now,
          });
        }

        const promptParts = [args.prompt];
        if (args.supersedeWorkerId && supersededTask) {
          promptParts.push(
            `Superseded prior worker ${args.supersedeWorkerId} on business task ${business.id}: ${JSON.stringify({
              status: supersededTask.status,
              executionStatus: supersededTask.executionStatus,
              reason: supersededTask.reason,
              lastFinalSummary: supersededLastSummary,
            })}.`,
          );
        }
        if (predecessor) {
          promptParts.push(`Completed predecessor ${predecessor.taskId}: ${JSON.stringify(predecessor.lifecycle)}.`);
        }

        this.enqueue(
          task.id,
          'initial',
          promptParts.join('\n'),
          { kind: 'agent', projectId, taskId: callerId, eventId: args.requestId, category: 'delegation' },
        );

        return {
          taskId: task.id,
          businessTaskId: business.id,
          placement: {
            kind: 'unbound' as const,
            candidateNodes: [...effectiveCandidateNodes],
          },
          priority: args.priority,
          ...(args.supersedeWorkerId ? { supersededWorkerId: args.supersedeWorkerId } : {}),
          ...(existingTasksForIssues.length > 0 ? { existingTasksForIssues } : {}),
        };
      }
      case 'update_queued': {
        const projectConfig = this.projectConfig(projectId);
        if (!projectConfig) throw new Error('Project configuration unavailable');
        const target = this.store.actors.membership(args.workerTaskId);
        if (!target || target.projectId !== projectId || target.role !== 'worker') {
          throw new Error('Target is not a worker in this project');
        }
        const existing = this.store.actors.task(args.workerTaskId);
        const capability = existing.workerExecution?.capability;
        if (!capability) {
          throw new Error(`Worker ${args.workerTaskId} is missing execution capability`);
        }
        if (args.candidateNodes !== undefined && args.candidateNodes !== null) {
          this.validateWorkerCandidateNodes(projectConfig, capability, args.candidateNodes);
        } else if (args.candidateNodes === null) {
          this.validateWorkerCandidateNodes(projectConfig, capability, null);
        }

        let updated: Task;
        try {
          updated = this.store.actors.updateQueuedWorker(
            args.workerTaskId,
            {
              ...(args.priority !== undefined ? { priority: args.priority } : {}),
              ...(args.prompt !== undefined ? { prompt: args.prompt } : {}),
              ...(args.candidateNodes !== undefined ? { candidateNodes: args.candidateNodes } : {}),
              ...(args.hold !== undefined ? { hold: args.hold } : {}),
            },
            now,
          );
        } catch (error) {
          const message = errorMessage(error);
          if (/already bound|finished worker/i.test(message)) {
            throw new ProjectCommandConflictError(
              `Worker ${args.workerTaskId} is no longer queued and unbound (${message}); use send_agent_message for bound workers or manage_worker(action: "dispatch", supersedeWorkerId) to supersede.`,
            );
          }
          throw error;
        }
        const projectPool = resolveProjectNodePool(projectConfig);
        const effectiveCandidateNodes = updated.workerExecution?.placement.kind === 'unbound'
          ? [...(updated.workerExecution.placement.candidateNodes ?? projectPool)]
          : [];
        return {
          taskId: updated.id,
          status: updated.status,
          placement: {
            kind: 'unbound' as const,
            candidateNodes: effectiveCandidateNodes,
          },
          priority: updated.workerExecution?.queuePriority ?? 'normal',
          queuedAt: updated.workerExecution?.queuedAt ?? null,
        };
      }
      case 'finish': {
        const target = this.store.actors.membership(args.workerTaskId);
        if (!target || target.projectId !== projectId || target.role !== 'worker') {
          throw new Error('Target is not a worker in this project');
        }
        const completion = this.store.actors.recordCompletion({
          taskId: args.workerTaskId,
          callerId,
          projectId,
          requestId: args.requestId,
          outcome: args.outcome,
          summary: args.summary,
          deliveryReferences: args.deliverables,
          inboxSequence: this.store.mailbox.inputSequence(args.workerTaskId),
          pendingInputIds: this.store.mailbox.pendingForActor(args.workerTaskId)
            .filter(input => isContinuationProvenance(input.provenance))
            .map(item => item.id),
          at: now,
        });

        if (args.taskUpdate) {
          const btId = this.store.actors.businessTaskIdForActor(args.workerTaskId);
          if (!btId) throw new Error('Worker is not assigned to a business task');
          const parsedBtId = businessTaskIdSchema.parse(btId);
          const currentBt = this.store.projects.getBusinessTask(projectId, parsedBtId);
          if (currentBt.declaredStatus === 'closed') {
            throw new ProjectCommandConflictError('Business task is closed; explicitly reopen it first');
          }
          const businessTask = this.store.projects.updateBusinessTask({
            projectId,
            businessTaskId: parsedBtId,
            authorTaskId: callerId,
            requestId: args.requestId,
            ...(args.taskUpdate.status !== undefined ? { status: args.taskUpdate.status } : {}),
            ...(args.taskUpdate.waitingCategory !== undefined ? { waitingCategory: args.taskUpdate.waitingCategory } : {}),
            ...(args.taskUpdate.waitingSummary !== undefined ? { waitingSummary: args.taskUpdate.waitingSummary } : {}),
            ...(args.taskUpdate.summary !== undefined ? { summary: args.taskUpdate.summary } : {}),
            ...(args.taskUpdate.statusNote !== undefined ? { statusNote: args.taskUpdate.statusNote } : {}),
            ...(args.taskUpdate.addDeliverables !== undefined ? { addDeliverables: args.taskUpdate.addDeliverables } : {}),
            ...(args.taskUpdate.watchRefs !== undefined ? { watchRefs: args.taskUpdate.watchRefs } : {}),
            ...(args.taskUpdate.addWatchRefs !== undefined ? { addWatchRefs: args.taskUpdate.addWatchRefs } : {}),
            ...(args.taskUpdate.removeWatchRefs !== undefined ? { removeWatchRefs: args.taskUpdate.removeWatchRefs } : {}),
            ...(args.taskUpdate.waitForTaskIds !== undefined ? { waitForTaskIds: args.taskUpdate.waitForTaskIds } : {}),
            now,
          });
          return { completion, businessTask };
        }

        if (args.closeTask) {
          const btId = this.store.actors.businessTaskIdForActor(args.workerTaskId);
          if (!btId) throw new Error('Worker is not assigned to a business task');
          const closed = this.closeBusinessTaskAtomic({
            projectId,
            coordinatorTaskId: state.coordinatorTaskId,
            callerId,
            businessTaskId: businessTaskIdSchema.parse(btId),
            outcome: args.closeTask.outcome,
            summary: args.closeTask.summary ?? args.summary,
            ...(args.closeTask.deliverables !== undefined ? { deliverables: args.closeTask.deliverables } : {}),
            ...(args.closeTask.addDeliverables !== undefined ? { addDeliverables: args.closeTask.addDeliverables } : {}),
            autoFinishWorkers: args.closeTask.autoFinishWorkers,
            ...(args.closeTask.dismissOpenDecisionsReason !== undefined
              ? { dismissOpenDecisionsReason: args.closeTask.dismissOpenDecisionsReason }
              : {}),
            requestId: args.requestId,
            now,
          });
          return {
            completion,
            businessTask: closed.businessTask,
            autoFinishedWorkerIds: closed.autoFinishedWorkerIds,
            dismissedDecisionIds: closed.dismissedDecisionIds,
            unblockedTaskIds: closed.unblockedTaskIds,
          };
        }

        return { completion };
      }
      case 'reopen': {
        const target = this.store.actors.membership(args.workerTaskId);
        if (!target || target.projectId !== projectId || target.role !== 'worker') {
          throw new Error('Target is not a worker in this project');
        }
        const btId = this.store.actors.businessTaskIdForActor(args.workerTaskId);
        if (!btId) {
          throw new ProjectCommandConflictError('Worker has no owning business task and cannot be reopened');
        }
        const parsedBtId = businessTaskIdSchema.parse(btId);
        const bt = this.store.projects.getBusinessTask(projectId, parsedBtId);
        if (bt.declaredStatus === 'closed') {
          throw new ProjectCommandConflictError('Cannot reopen worker because its business task is closed; reopen the business task first');
        }
        if (!this.store.actors.isCompleted(args.workerTaskId)) {
          throw new ProjectCommandConflictError('Worker assignment is already active');
        }
        this.store.actors.reopenCompletion(args.workerTaskId);
        const businessTask = this.store.projects.recordBusinessTaskEvent({
          projectId,
          businessTaskId: parsedBtId,
          kind: 'updated',
          authorTaskId: callerId,
          workerTaskId: args.workerTaskId,
          summary: args.reason,
          requestId: args.requestId,
          payload: { reopenedWorkerTaskId: args.workerTaskId, reason: args.reason },
          now,
        });
        return {
          workerTaskId: args.workerTaskId,
          assignmentStatus: 'active' as const,
          businessTask,
        };
      }
      default: {
        const exhaustive: never = args;
        return exhaustive;
      }
    }
  }

  private handleManageDecision(callerId: string, projectId: string, args: ManageDecisionArgs) {
    if (args.action === 'request') {
      const decision = this.store.projects.createDecision({
        projectId,
        coordinatorTaskId: callerId,
        businessTaskId: args.businessTaskId ?? null,
        requestId: args.requestId,
        title: args.title,
        summary: args.summary,
        options: args.options,
      });
      const coordinatorTask = this.store.actors.task(callerId);
      let mirrored = false;
      if (args.mirrorToFeishu && coordinatorTask.chatId) {
        this.store.outbox.enqueue(callerId, formatDecisionFeishuNotice(decision), `decision-request:${decision.id}`);
        mirrored = true;
      }
      const groupNotice = mirrored
        ? 'Already mirrored to the project Feishu group; do not call send_group_message for this decision.'
        : 'Not mirrored to the project Feishu group.';
      return { accepted: true, mirrored, groupNotice, decision };
    }

    if (args.outcome === 'dismissed' && args.selectedOptionId !== undefined) {
      throw new Error('Dismissed decision cannot specify selectedOptionId');
    }
    const at = Date.now();
    const resolution: DecisionResolution = args.outcome === 'resolved'
      ? {
          kind: 'resolved',
          channel: 'coordinator',
          ...(args.selectedOptionId !== undefined ? { selectedOptionId: args.selectedOptionId } : {}),
          note: args.note,
          actor: callerId,
          at,
        }
      : {
          kind: 'dismissed',
          channel: 'coordinator',
          reason: args.note,
          actor: callerId,
          at,
        };
    const { decision } = this.store.projects.resolveDecision({
      projectId,
      decisionId: args.decisionId,
      resolution,
      responseIdempotencyKey: `coord:${args.requestId}`,
      now: at,
    });
    return { accepted: true, decision };
  }

  private handleManageProjectRule(callerId: string, projectId: string, args: ManageProjectRuleArgs) {
    const now = Date.now();
    if (args.action === 'upsert') {
      const record = this.store.projects.upsertProjectNote(projectId, {
        requestId: args.requestId,
        authorTaskId: callerId,
        key: args.key,
        kind: args.kind,
        scope: args.scope,
        text: args.text,
        now,
      });
      return { accepted: true, record };
    }
    const record = this.store.projects.archiveProjectNote(projectId, {
      requestId: args.requestId,
      authorTaskId: callerId,
      key: args.key,
      scope: args.scope,
      ...(args.reason !== undefined ? { reason: args.reason } : {}),
      now,
    });
    return { accepted: true, record };
  }

  private coordinatorProjectBoard(projectId: string, callerId: string, args: CoordinatorProjectBoardArgs): unknown {
    const state = this.store.projects.project(projectId);
    if (!state) throw new Error('Project unavailable');
    const identity = {
      projectId: state.id,
      projectName: state.name,
      directory: this.directoryForTask(callerId, state.id, state.directory),
      coordinatorTaskId: state.coordinatorTaskId,
      view: args.view,
    };

    const projectConfig = this.projectConfig(projectId);
    const projectNodePool = projectConfig ? [...resolveProjectNodePool(projectConfig)] : [DEFAULT_EXECUTION_NODE];

    switch (args.view) {
      case 'active': {
        const now = Date.now();
        const since24h = now - RECENT_CHANGES_WINDOW_MS;
        const activeTasks = this.store.projects.listBusinessTasks(projectId, { statuses: ['open', 'waiting', 'blocked'] });
        const openDecisions = this.store.projects.listDecisions(projectId, { statuses: ['open'] });
        const titleById = this.buildTitleMap(activeTasks);
        const sorted = this.sortActiveProjections(
          this.deriveTaskProjections(projectId, activeTasks, openDecisions, titleById),
        );
        const items = sorted.map(proj => {
          const bt = proj.businessTask;
          const activeOrAlertWorkers = proj.workerRows.filter(
            row => row.assignmentStatus === 'active' || row.pendingRequest !== null || row.watchdog !== null,
          );
          const fallbackWorker = activeOrAlertWorkers.length === 0
            ? [...proj.workerRows].reverse().find(row => row.assignmentStatus !== 'superseded')
            : undefined;
          const selectedWorkers = activeOrAlertWorkers.length > 0
            ? activeOrAlertWorkers
            : (fallbackWorker ? [fallbackWorker] : []);
          const completedWorkerCount = proj.workerRows.filter(
            row => row.assignmentStatus === 'delivered' || row.assignmentStatus === 'terminated',
          ).length;
          const activeDependencies = bt.dependencies
            .filter(dep => dep.satisfiedAt === null)
            .map(dep => ({
              dependsOnTaskId: dep.dependsOnTaskId,
              title: singleLineBounded(titleById.get(dep.dependsOnTaskId) ?? dep.dependsOnTaskId, OVERFLOW_TITLE_LIMIT),
            }));

          return {
            id: bt.id,
            title: singleLineBounded(bt.title, ACTIVE_BOARD_TITLE_LIMIT),
            declaredStatus: bt.declaredStatus,
            ...(bt.waitingCategory ? { waitingCategory: bt.waitingCategory } : {}),
            ...(bt.waitingSummary ? { waitingSummary: bt.waitingSummary } : {}),
            derivedSubStatus: proj.derived.derivedSubStatus,
            supervisoryBucket: proj.derived.supervisoryBucket,
            ...(proj.derived.needsDecision ? { needsDecision: true } : {}),
            ...(proj.derived.hasExecutionAnomaly ? { hasExecutionAnomaly: true } : {}),
            ...(proj.derived.anomalySummary ? { anomalySummary: singleLineBounded(proj.derived.anomalySummary, DIGEST_NOTE_LIMIT) } : {}),
            ...(bt.waitingSummary
              ? (bt.summary ? { summary: singleLineBounded(bt.summary, DIGEST_NOTE_LIMIT) } : {})
              : bt.statusNote
                ? { statusNote: singleLineBounded(bt.statusNote, DIGEST_NOTE_LIMIT) }
                : (bt.summary ? { summary: singleLineBounded(bt.summary, DIGEST_NOTE_LIMIT) } : {})),
            ...(bt.deliverables.length > 0 ? { deliverableCount: bt.deliverables.length } : {}),
            ...(bt.issueIds.length > 0 ? { issueIds: bt.issueIds } : {}),
            ...(bt.watches.length > 0
              ? {
                  watches: bt.watches.map(w => ({
                    ref: w.ref,
                    kind: w.kind,
                    syncStatus: w.syncStatus,
                    remoteState: w.remoteState,
                    url: w.url,
                    ...(w.title ? { title: singleLineBounded(w.title, DIGEST_NOTE_LIMIT) } : {}),
                    ...(w.lastError ? { lastError: singleLineBounded(w.lastError, DIGEST_NOTE_LIMIT) } : {}),
                  })),
                }
              : {}),
            ...(activeDependencies.length > 0 ? { activeDependencies } : {}),
            ...(proj.derived.activeWorkerCount > 0 ? { activeWorkerCount: proj.derived.activeWorkerCount } : {}),
            ...(proj.derived.runningWorkerCount > 0 ? { runningWorkerCount: proj.derived.runningWorkerCount } : {}),
            ...(completedWorkerCount > 0 ? { completedWorkerCount } : {}),
            ...(selectedWorkers.length > 0
              ? {
                  workers: selectedWorkers.map(row => ({
                    taskId: row.task.id,
                    runtimeStatus: row.task.status,
                    ...(row.task.executionStatus !== row.task.status ? { executionStatus: row.task.executionStatus } : {}),
                    assignmentStatus: row.assignmentStatus,
                    ...this.workerPlacementSummary(row.task, projectNodePool),
                    ...(row.pendingRequest
                      ? {
                          pendingRequest: {
                            id: row.pendingRequest.id,
                            kind: row.pendingRequest.kind,
                            prompt: singleLineBounded(row.pendingRequest.prompt, DIGEST_NOTE_LIMIT),
                          },
                        }
                      : {}),
                    ...(row.watchdog ? { watchdog: { level: row.watchdog.level, message: singleLineBounded(row.watchdog.message, DIGEST_NOTE_LIMIT) } } : {}),
                  })),
                }
              : {}),
            ...(proj.openDecisions.length > 0
              ? {
                  openDecisions: proj.openDecisions.map(d => ({
                    id: d.id,
                    title: d.title,
                    createdAt: d.createdAt,
                  })),
                }
              : {}),
            version: bt.version,
            updatedAt: bt.updatedAt,
          };
        });
        const activeRuleKeys = [...new Set(
          this.store.projects.listCurrentNotes(projectId, { kind: 'rule', status: 'active' }).map(r => r.key),
        )];
        const recentlyClosedTasks = this.store.projects.listRecentlyClosedBusinessTasks(projectId, since24h, RECENT_CHANGES_LIMIT)
          .map(bt => ({
            id: bt.id,
            title: singleLineBounded(bt.title, ACTIVE_BOARD_TITLE_LIMIT),
            closureOutcome: bt.closureOutcome,
            summary: singleLineBounded(bt.summary, DIGEST_NOTE_LIMIT),
            deliverableCount: bt.deliverables.length,
            closedAt: bt.statusUpdatedAt,
          }));
        const recentlyResolvedDependencies = this.store.projects.listRecentlyResolvedDependencies(projectId, since24h, RECENT_CHANGES_LIMIT)
          .map(dep => ({
            businessTaskId: dep.businessTaskId,
            businessTaskTitle: singleLineBounded(dep.businessTaskTitle, ACTIVE_BOARD_TITLE_LIMIT),
            at: dep.at,
          }));
        const triageIssueCount = this.filteredTriageIssues(projectId).length;
        const projectLevelOpenDecisions = openDecisions
          .filter(d => d.businessTaskId === null)
          .map(d => ({
            id: d.id,
            title: d.title,
            summary: singleLineBounded(d.summary, DIGEST_NOTE_LIMIT),
            options: d.options.map(o => ({ id: o.id, label: o.label, ...(o.recommended ? { recommended: true } : {}) })),
            createdAt: d.createdAt,
          }));

        return {
          ...identity,
          ...paginate(items, args.offset, args.limit),
          projectLevelOpenDecisions,
          projectNodePool,
          workerSlots: this.formatWorkerSlots(),
          workerExecutionProfiles: workerCapabilityAllowlist(this.settings.execution),
          activeRuleKeys,
          triageIssueCount,
          recentlyClosedTasks,
          recentlyResolvedDependencies,
        };
      }
      case 'triage_issues': {
        const issues = this.filteredTriageIssues(projectId);
        return {
          ...identity,
          ...paginate(issues, args.offset, args.limit),
        };
      }
      case 'task_detail': {
        const bt = this.store.projects.getBusinessTask(projectId, args.businessTaskId!);
        const allDecisions = this.store.projects.listDecisions(projectId, { businessTaskId: bt.id });
        const openDecisions = allDecisions.filter(d => d.status === 'open');
        const titleById = this.buildTitleMap([bt]);
        const projection = this.deriveTaskProjections(projectId, [bt], openDecisions, titleById)[0]!;
        const issueById = new Map(state.issues.map(issue => [issue.id, issue]));
        const linkedIssues = bt.issueIds.flatMap(id => {
          const found = issueById.get(id);
          return found ? [found] : [];
        });

        const enrichDependency = (dep: BusinessTask['dependencies'][number]) => {
          const target = this.store.projects.findBusinessTask(dep.dependsOnTaskId);
          return {
            dependsOnTaskId: dep.dependsOnTaskId,
            title: target?.title ?? null,
            declaredStatus: target?.declaredStatus ?? null,
            closureOutcome: target?.closureOutcome ?? null,
            createdAt: dep.createdAt,
            satisfiedAt: dep.satisfiedAt,
          };
        };
        const activeDependencies = bt.dependencies.filter(dep => dep.satisfiedAt === null).map(enrichDependency);
        const historicalDependencies = bt.dependencies.filter(dep => dep.satisfiedAt !== null).map(enrichDependency);

        const workers = projection.workerRows.map(row => ({
          taskId: row.task.id,
          title: workerDisplayTitle(row.task),
          runtimeStatus: row.task.status,
          executionStatus: row.task.executionStatus,
          reason: row.task.reason,
          assignmentStatus: row.assignmentStatus,
          completion: row.completion,
          authorization: this.store.actors.workerAuthorization(row.task.id),
          ...this.workerPlacementSummary(row.task, projectNodePool),
          model: row.task.workerExecution?.capability.model ?? null,
          capability: row.task.workerExecution?.capability ?? null,
          execution: this.executionProfile(row.task.id),
          ...(row.task.workerExecution ? { executionSource: row.task.workerExecution.source } : {}),
          requests: row.task.requests.map(request => ({ id: request.id, kind: request.kind, prompt: request.prompt })),
          watchdog: row.watchdog,
          slotQueued: row.slotQueued,
          lastFinalSummary: this.store.actors.lastFinalSummary(row.task.id),
          outputs: this.store.outbox.outputs(row.task.id).slice(-5).map(output => ({
            id: output.id,
            kind: output.kind,
            text: output.text.slice(0, 4000),
            truncated: output.text.length > 4000,
            status: output.status,
            createdAt: output.created_at,
          })),
        }));

        const watches = bt.watches.map(watch => ({
          ...watch,
          recentComments: this.store.projects.listWatchComments(projectId, watch.repository, watch.number, 5),
        }));

        return {
          ...identity,
          businessTask: bt,
          derived: projection.derived,
          linkedIssues,
          watches,
          activeDependencies,
          historicalDependencies,
          workers,
          decisions: allDecisions,
          history: bt.history,
        };
      }
      case 'archived': {
        const closedTasks = this.store.projects.listBusinessTasks(projectId, {
          statuses: ['closed'],
          ...(args.closureOutcome !== undefined ? { closureOutcome: args.closureOutcome } : {}),
          ...(args.query !== undefined ? { query: args.query } : {}),
          orderBy: 'closed_desc',
        }).map(bt => ({
          id: bt.id,
          title: bt.title,
          goal: bt.goal,
          declaredStatus: bt.declaredStatus,
          closureOutcome: bt.closureOutcome,
          closureLabel: bt.closureOutcome ? closureOutcomeLabel(bt.closureOutcome) : null,
          summary: bt.summary,
          deliverables: bt.deliverables,
          issueIds: bt.issueIds,
          workerTaskIds: bt.workerTaskIds,
          closedAt: bt.statusUpdatedAt,
          version: bt.version,
          updatedAt: bt.updatedAt,
        }));
        return {
          ...identity,
          ...paginate(closedTasks, args.offset, args.limit),
        };
      }
      case 'issues': {
        const query = args.query?.trim().toLowerCase();
        const indexed = state.issues.map((issue, idx) => ({ issue, idx }));
        const filtered = query
          ? indexed.filter(({ issue }) =>
              issue.title.toLowerCase().includes(query)
              || issue.body.toLowerCase().includes(query)
              || issue.repository.toLowerCase().includes(query)
              || issue.id.toLowerCase().includes(query)
              || `#${issue.number}`.includes(query)
              || issue.labels.some(label => label.toLowerCase().includes(query)),
            )
          : indexed;
        filtered.sort((a, b) => (isoTimeMs(b.issue.updatedAt) - isoTimeMs(a.issue.updatedAt)) || (b.idx - a.idx));
        return {
          ...identity,
          ...paginate(filtered.map(item => item.issue), args.offset, args.limit),
        };
      }
      case 'comments': {
        const indexed = state.comments.map((comment, idx) => ({ comment, idx }));
        indexed.sort((a, b) => (isoTimeMs(b.comment.updatedAt) - isoTimeMs(a.comment.updatedAt)) || (b.idx - a.idx));
        return {
          ...identity,
          ...paginate(indexed.map(item => item.comment), args.offset, args.limit),
        };
      }
      case 'messages': {
        const msgs = this.messagesNewestFirst(state, callerId);
        return {
          ...identity,
          ...paginate(msgs, args.offset, args.limit),
        };
      }
      case 'rules': {
        const rules = this.store.projects.listCurrentNotes(projectId, {
          ...(args.kind !== undefined ? { kind: args.kind } : {}),
          status: args.status,
          ...(args.scope !== undefined ? { scopeKind: args.scope } : {}),
          ...(args.query !== undefined ? { query: args.query } : {}),
        });
        return {
          ...identity,
          ...paginate(rules, args.offset, args.limit),
        };
      }
      default: {
        const exhaustive: never = args.view;
        return exhaustive;
      }
    }
  }

  private workerProjectBoard(projectId: string, callerId: string, args: WorkerProjectBoardArgs): unknown {
    const state = this.store.projects.project(projectId);
    if (!state) throw new Error('Project unavailable');
    const caller = state.members.find(m => m.taskId === callerId);
    if (!caller) throw new Error('Task does not belong to this project');
    const identity = {
      projectId: state.id,
      projectName: state.name,
      directory: this.directoryForTask(callerId, state.id, state.directory),
      coordinatorTaskId: state.coordinatorTaskId,
      view: args.view,
    };

    const workerBusinessTaskId = this.store.actors.businessTaskIdForActor(callerId);
    const assignedTask = workerBusinessTaskId
      ? this.store.projects.getBusinessTask(projectId, businessTaskIdSchema.parse(workerBusinessTaskId))
      : null;

    const visibleIssueIds = new Set<string>(assignedTask?.issueIds ?? []);
    if (caller.issueId) visibleIssueIds.add(caller.issueId);

    const projectConfig = this.projectConfig(projectId);
    const projectNodePool = projectConfig ? [...resolveProjectNodePool(projectConfig)] : [DEFAULT_EXECUTION_NODE];

    switch (args.view) {
      case 'my_task': {
        const completion = this.store.actors.readCompletion(callerId);
        const assignmentStatus = assignmentStatusFromLedger(completion);
        const projectRules = this.store.projects.listCurrentNotes(projectId, {
          kind: 'rule',
          status: 'active',
          scopeKind: 'project',
        });
        if (!assignedTask) {
          return {
            ...identity,
            businessTask: null,
            linkedIssues: [],
            resolvedDecisions: [],
            myAssignment: { taskId: callerId, assignmentStatus, completion },
            projectRules,
          };
        }
        const openDecisions = this.store.projects.listDecisions(projectId, { statuses: ['open'], businessTaskId: assignedTask.id });
        const titleById = this.buildTitleMap([assignedTask]);
        const projection = this.deriveTaskProjections(projectId, [assignedTask], openDecisions, titleById)[0]!;
        const linkedIssues = state.issues.filter(issue => visibleIssueIds.has(issue.id));
        const resolvedDecisions = this.store.projects.listDecisions(projectId, {
          statuses: ['resolved'],
          businessTaskId: assignedTask.id,
        });
        return {
          ...identity,
          businessTask: {
            id: assignedTask.id,
            title: assignedTask.title,
            goal: assignedTask.goal,
            declaredStatus: assignedTask.declaredStatus,
            ...(assignedTask.waitingCategory ? { waitingCategory: assignedTask.waitingCategory } : {}),
            ...(assignedTask.waitingSummary ? { waitingSummary: assignedTask.waitingSummary } : {}),
            derivedSubStatus: projection.derived.derivedSubStatus,
            summary: assignedTask.summary,
            statusNote: assignedTask.statusNote,
            deliverables: assignedTask.deliverables,
            issueIds: assignedTask.issueIds,
            version: assignedTask.version,
            updatedAt: assignedTask.updatedAt,
          },
          linkedIssues,
          resolvedDecisions,
          myAssignment: { taskId: callerId, assignmentStatus, completion },
          projectRules,
        };
      }
      case 'issues': {
        const visible = state.issues
          .filter(issue => visibleIssueIds.has(issue.id))
          .map((issue, idx) => ({ issue, idx }))
          .sort((a, b) => (isoTimeMs(b.issue.updatedAt) - isoTimeMs(a.issue.updatedAt)) || (b.idx - a.idx))
          .map(item => item.issue);
        return {
          ...identity,
          ...paginate(visible, args.offset, args.limit),
        };
      }
      case 'comments': {
        const visible = state.comments
          .filter(comment => visibleIssueIds.has(comment.sourceId))
          .map((comment, idx) => ({ comment, idx }))
          .sort((a, b) => (isoTimeMs(b.comment.updatedAt) - isoTimeMs(a.comment.updatedAt)) || (b.idx - a.idx))
          .map(item => item.comment);
        return {
          ...identity,
          ...paginate(visible, args.offset, args.limit),
        };
      }
      case 'messages': {
        const msgs = this.messagesNewestFirst(state, callerId);
        return {
          ...identity,
          ...paginate(msgs, args.offset, args.limit),
        };
      }
      default: {
        const exhaustive: never = args.view;
        return exhaustive;
      }
    }
  }

  private messagesNewestFirst(state: ProjectState, callerId: string): unknown[] {
    const visible = (from: string, to: string) => callerId === state.coordinatorTaskId || callerId === from || callerId === to;
    const items: Array<{ createdAt: number; seq: number; entry: Record<string, unknown> }> = [];

    for (const member of state.members) {
      for (const input of this.store.mailbox.inputs(member.taskId)) {
        const origin = input.provenance;
        const from = origin.kind === 'agent_message' ? origin.fromTaskId : origin.kind === 'agent' ? origin.taskId : null;
        if (!from || !visible(from, member.taskId)) continue;
        items.push({
          createdAt: input.message.createdAt,
          seq: input.seq,
          entry: {
            kind: 'agent',
            inputId: input.id,
            fromTaskId: from,
            toTaskId: member.taskId,
            text: input.message.text,
            status: input.status,
            error: input.error,
            createdAt: input.message.createdAt,
            origin,
          },
        });
      }
      if (callerId !== state.coordinatorTaskId && callerId !== member.taskId) continue;
      for (const output of this.store.outbox.outputs(member.taskId)) {
        const delivery = this.store.outbox.groupMessage(output.id);
        if (!delivery) continue;
        items.push({
          createdAt: output.created_at,
          seq: output.seq,
          entry: {
            kind: 'group',
            outputId: output.id,
            fromTaskId: member.taskId,
            chatId: delivery.chat_id,
            text: output.text,
            status: output.status,
            error: output.error,
            messageId: delivery.message_id,
            createdAt: output.created_at,
          },
        });
      }
    }

    items.sort((a, b) => (b.createdAt - a.createdAt) || (b.seq - a.seq));
    return items.map(item => item.entry);
  }

  recordCompletedTurn(taskId: string, turnId: string | null): void {
    if (!turnId || this.store.actors.membership(taskId)?.role !== 'coordinator') return;
    this.store.actors.recordCoordinatorCompletedTurn(taskId, turnId);
  }

  rotateIfThresholdReached(task: Task): RotatedCoordinatorSession | null {
    if (!task.threadId || this.store.actors.membership(task.id)?.role !== 'coordinator' || task.status !== 'idle' || task.requests.length
      || this.store.outbox.approvals(task.id).some(item => ['pending', 'processing', 'uncertain'].includes(item.status))
      || this.store.mailbox.hasInputs(task.id, { statuses: ['pending', 'delivering', 'uncertain', 'held'] })) return null;
    const completedTurns = this.store.actors.coordinatorTurnCount(task.id);
    const contractOutdated = this.store.actors.toolContractVersion(task.id) < CURRENT_TOOL_CONTRACT_VERSION;
    if (completedTurns < this.coordinatorTurnLimit && !contractOutdated) return null;
    const archivedThreadId = task.threadId;
    if (!task.threadBackend || !isSupportedExecutionBackend(task.threadBackend)) {
      throw new Error(`Thread ${archivedThreadId} on task ${task.id} is missing persisted threadBackend`);
    }
    const route: ExecutionRoute = {
      backend: task.threadBackend,
      node: normalizeExecutionNode(task.threadNode),
    };
    this.store.actors.rotateCoordinatorSession(task.id, archivedThreadId, route);
    task.threadId = null;
    task.threadBackend = null;
    task.threadNode = null;
    task.turnId = null;
    task.lastHandledTurnId = null;
    task.executionStatus = 'completed';
    task.updatedAt = Date.now();
    return { threadId: archivedThreadId, route };
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([this.projectLanes.drain()]);
  }
}
