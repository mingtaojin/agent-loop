import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { Config } from '../config.js';
import {
  businessSourceSchema,
  businessTaskIdSchema,
  currentRecords,
  isContinuationProvenance,
  manualBusinessSource,
  matchSource,
  projectView,
  sameBusinessSource,
  type BusinessSource,
  type BusinessSourceSelector,
  type BusinessTask,
  type DecisionResolution,
  type InputProvenance,
  type ProjectConfig,
  type ProjectDecision,
  type ProjectState,
  type Source,
  type SourceComment,
  type Task,
  type TaskCompletionLedger,
} from '../domain.js';
import {
  DEFAULT_EXECUTION_NODE,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  remoteProjectDirectory,
  sameExecutionProfile,
  type ExecutionProfile,
} from '../execution.js';
import type { TurnIdentity } from '../ports.js';
import type { ControlPlaneStore, Inbox } from '../storage/index.js';
import {
  coordinatorActionSchema,
  coordinatorToolCallSchema,
  workerActionSchema,
  workerToolCallSchema,
  type AgentMessageArgs,
  type CoordinatorAction,
  type ProjectAction,
  type ProjectToolCall,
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
export const DYNAMIC_RECORDS_LIMIT = 8;
export const DYNAMIC_RECENCY_RESERVE = 2;
export const PINNED_RECORDS_TOTAL_BUDGET = 8_000;
export const PINNED_RECORDS_MAX_SERIALIZED_CHARS = 12_000;
export const PINNED_RECORDS_MAX_COUNT = 32;
export const PINNED_OMITTED_KEYS_LIMIT = 32;
export const PINNED_DISPLAY_KEY_LIMIT = 128;
export const HANDOFF_MAX_BUSINESS_TASKS = 20;
export const HANDOFF_MAX_WORKERS_PER_TASK = 10;
export const HANDOFF_MAX_OPEN_DECISIONS = 20;
export const HANDOFF_MAX_PINNED_KEYS = 50;
export const HANDOFF_TITLE_LIMIT = 160;

const PINNED_RECORD_KEY_PATTERN = /^(?:rule|policy|pin):/i;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const boundedDisplayKey = (key: string) => (key.length > PINNED_DISPLAY_KEY_LIMIT ? `${key.slice(0, PINNED_DISPLAY_KEY_LIMIT)}…` : key);
const singleLineTitle = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, HANDOFF_TITLE_LIMIT);

type ProjectRecord = ProjectState['records'][number];

export interface ContextRecordEntry {
  key: string;
  scope: ProjectRecord['scope'];
  text: string;
  truncated: boolean;
}

export interface HotRecordsSelection {
  pinned: ContextRecordEntry[];
  pinnedBudgetChars: number;
  omittedPinnedCount: number;
  omittedPinnedKeys: string[];
  omittedPinnedMore: number;
  allPinnedKeys: string[];
  pinnedTotalCount: number;
  dynamic: ContextRecordEntry[];
}

export interface RotationHandoffWorkerSummary {
  taskId: string;
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  completion: 'open' | 'delivered' | 'terminated';
  node: string;
}

export interface RotationHandoffBusinessTask {
  id: BusinessTask['id'];
  title: string;
  status: 'active';
  version: number;
  workers: RotationHandoffWorkerSummary[];
  workersTruncated?: true;
}

export interface RotationHandoffDecision {
  id: ProjectDecision['id'];
  title: string;
  businessTaskId: BusinessTask['id'] | null;
}

export interface RotationHandoffSnapshot {
  generation: number;
  activeBusinessTasks: RotationHandoffBusinessTask[];
  totalActiveBusinessTasks: number;
  activeBusinessTasksTruncated: boolean;
  openDecisions: RotationHandoffDecision[];
  totalOpenDecisions: number;
  openDecisionsTruncated: boolean;
  pinnedRuleKeys: string[];
  loadedPinnedRuleCount: number;
  totalPinnedRules: number;
  pinnedRulesTruncated: boolean;
  scheduledReminderCount: number;
  authoritativeNote: string;
}

export function isPinnedRecordKey(key: string): boolean {
  return PINNED_RECORD_KEY_PATTERN.test(key.trim());
}

function isPinnedBucketRecord(record: ProjectRecord): boolean {
  return (record.scope?.kind === 'project' || record.scope?.kind === 'coordinator') && isPinnedRecordKey(record.key);
}

function toContextRecordEntry(record: ProjectRecord): ContextRecordEntry {
  return {
    key: record.key,
    scope: record.scope,
    text: record.text.slice(0, RECORD_TEXT_LIMIT),
    truncated: record.text.length > RECORD_TEXT_LIMIT,
  };
}

export function selectHotRecords(
  records: readonly ProjectRecord[],
  activeBusinessTasks: readonly BusinessTask[] = [],
): HotRecordsSelection {
  const latest = currentRecords([...records]);
  const pinnedCandidates: ProjectRecord[] = [];
  const dynamicCandidates: ProjectRecord[] = [];
  for (const record of latest) {
    if (isPinnedBucketRecord(record)) pinnedCandidates.push(record);
    else dynamicCandidates.push(record);
  }

  const selectedPinnedReversed: ContextRecordEntry[] = [];
  const omittedPinnedReversed: ProjectRecord[] = [];
  let usedChars = 0;
  let usedSerializedChars = 2;
  for (let i = pinnedCandidates.length - 1; i >= 0; i -= 1) {
    const record = pinnedCandidates[i]!;
    const entry = toContextRecordEntry(record);
    const serializedLen = JSON.stringify(entry).length + (selectedPinnedReversed.length > 0 ? 1 : 0);
    if (omittedPinnedReversed.length === 0
      && selectedPinnedReversed.length < PINNED_RECORDS_MAX_COUNT
      && usedChars + entry.text.length <= PINNED_RECORDS_TOTAL_BUDGET
      && usedSerializedChars + serializedLen <= PINNED_RECORDS_MAX_SERIALIZED_CHARS) {
      selectedPinnedReversed.push(entry);
      usedChars += entry.text.length;
      usedSerializedChars += serializedLen;
    } else {
      omittedPinnedReversed.push(record);
    }
  }
  const pinned = selectedPinnedReversed.reverse();
  const omitted = omittedPinnedReversed.reverse();
  const omittedPinnedCount = omitted.length;
  const omittedPinnedKeys = omitted.slice(-PINNED_OMITTED_KEYS_LIMIT).map(record => boundedDisplayKey(record.key));
  const omittedPinnedMore = Math.max(0, omittedPinnedCount - omittedPinnedKeys.length);

  let selectedDynamic: ProjectRecord[];
  if (activeBusinessTasks.length > 0 && dynamicCandidates.length > DYNAMIC_RECORDS_LIMIT) {
    const reserveCount = Math.min(DYNAMIC_RECENCY_RESERVE, DYNAMIC_RECORDS_LIMIT);
    const reservedRecent = dynamicCandidates.slice(-reserveCount);
    const earlierCandidates = dynamicCandidates.slice(0, dynamicCandidates.length - reserveCount);
    const remainingCapacity = DYNAMIC_RECORDS_LIMIT - reservedRecent.length;

    const activeBusinessIds = new Set<string>();
    const activeWorkerIds = new Set<string>();
    const activeGoalKeys = new Set<string>();
    const activeIssueIds = new Set<string>();
    for (const businessTask of activeBusinessTasks) {
      activeBusinessIds.add(businessTask.id);
      for (const workerId of businessTask.workerTaskIds) activeWorkerIds.add(workerId);
      if (businessTask.source.kind === 'coordinator-goal') activeGoalKeys.add(businessTask.source.key);
      else if (businessTask.source.kind === 'issue') activeIssueIds.add(businessTask.source.issueId);
    }
    const idTokens = [...activeBusinessIds, ...activeWorkerIds];
    const issueMatchers = [...activeIssueIds].map(issueId => new RegExp(`${escapeRegExp(issueId)}(?!\\d)`));
    const activeMatched: ProjectRecord[] = [];
    const otherDynamic: ProjectRecord[] = [];
    for (const record of earlierCandidates) {
      const visibleText = record.text.slice(0, RECORD_TEXT_LIMIT);
      const matched = activeGoalKeys.has(record.key)
        || (record.scope?.kind === 'task' && activeWorkerIds.has(record.scope.taskId))
        || idTokens.some(token => record.key.includes(token) || visibleText.includes(token))
        || issueMatchers.some(matcher => matcher.test(record.key) || matcher.test(visibleText));
      if (matched) activeMatched.push(record);
      else otherDynamic.push(record);
    }
    let earlierSelected: ProjectRecord[];
    if (activeMatched.length >= remainingCapacity) {
      earlierSelected = activeMatched.slice(-remainingCapacity);
    } else {
      const fillerSlots = remainingCapacity - activeMatched.length;
      earlierSelected = [...activeMatched, ...otherDynamic.slice(-fillerSlots)];
    }
    selectedDynamic = [...earlierSelected, ...reservedRecent].sort((a, b) => a.version - b.version);
  } else {
    selectedDynamic = dynamicCandidates.slice(-DYNAMIC_RECORDS_LIMIT);
  }

  return {
    pinned,
    pinnedBudgetChars: PINNED_RECORDS_TOTAL_BUDGET,
    omittedPinnedCount,
    omittedPinnedKeys,
    omittedPinnedMore,
    allPinnedKeys: pinnedCandidates.map(record => boundedDisplayKey(record.key)),
    pinnedTotalCount: pinnedCandidates.length,
    dynamic: selectedDynamic.map(toContextRecordEntry),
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

export interface ProjectCommandHost {
  openGroup(taskId: string): Promise<string>;
  verifyGroup(taskId: string): Promise<void>;
}

export class ProjectCommandService {
  coordinatorTurnLimit = 64;
  private readonly projectLanes = new KeyedLaneQueue();
  private readonly taskActionLanes = new KeyedLaneQueue();
  private closing = false;

  constructor(
    private readonly settings: Config,
    private readonly store: ControlPlaneStore,
    private readonly host: ProjectCommandHost,
  ) {}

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
    if (member.role === 'coordinator') return this.settings.execution.coordinator;
    return this.store.actors.task(taskId).workerExecution?.profile ?? null;
  }

  private workerExecutionProfile(selection: ExecutionProfile): ExecutionProfile {
    const selected = this.settings.execution.worker.find(candidate => sameExecutionProfile(candidate, selection));
    if (!selected) throw new Error('Worker dispatch selected an execution profile outside the configured allowlist');
    return selected;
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
      const prompt = [`Coordinate project ${config.name}.`, 'Read project status and follow your coordinator instructions.', config.instructions.trim()].filter(Boolean).join(' ');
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

  async recordGitHubIssue(source: Source, project: ProjectConfig): Promise<void> {
    const tracked = this.store.projects.routing(project.id)?.issues.some(issue => issue.id === source.id) ?? false;
    const repository = project.repositories.find(candidate => candidate.name.toLowerCase() === source.repository.toLowerCase());
    if (!tracked) {
      if (!repository) return;
      const decision = matchSource(source, repository.criteria);
      if (!decision.matches) {
        await this.initialize(project);
        this.store.projects.recordFilteredIssue(project.id, source, decision.reason);
        return;
      }
    }
    await this.initialize(project);
    const state = this.store.projects.routing(project.id);
    if (!state) throw new Error('Project is not initialized');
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
      }
    });
  }

  recordGitHubComment(projectId: string, comment: SourceComment): void {
    const state = this.store.projects.routing(projectId);
    if (!state) return;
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
      }
    });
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
    const sharedContext = descriptor.projectInstructions.trim() ? descriptor.projectInstructions : '(none)';
    return `\nProject shared context:\n${sharedContext}\n\nProject role: ${descriptor.role}. Project: ${descriptor.projectId}. Your taskId: ${descriptor.taskId}. Coordinator taskId: ${descriptor.coordinatorTaskId}. Directory: ${descriptor.directory}. Repositories: ${descriptor.repositories.join(', ')}.`;
  }

  private buildRotationHandoffSnapshot(
    generation: number,
    activeBusinessTasks: readonly BusinessTask[],
    openDecisions: readonly ProjectDecision[],
    hotRecords: HotRecordsSelection,
    scheduledReminderCount: number,
  ): RotationHandoffSnapshot {
    const selectedBusinessTasks = [...activeBusinessTasks]
      .reverse()
      .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)
      .slice(0, HANDOFF_MAX_BUSINESS_TASKS);
    const workerIds = selectedBusinessTasks.flatMap(bt => bt.workerTaskIds.slice(0, HANDOFF_MAX_WORKERS_PER_TASK));
    const workersById = this.store.actors.tasksByIds(workerIds);
    const handoffBusinessTasks: RotationHandoffBusinessTask[] = selectedBusinessTasks.map(bt => {
      const sliceIds = bt.workerTaskIds.slice(0, HANDOFF_MAX_WORKERS_PER_TASK);
      const workers: RotationHandoffWorkerSummary[] = [];
      for (const workerId of sliceIds) {
        const worker = workersById.get(workerId);
        if (!worker) continue;
        const ledger = this.store.actors.readCompletion(worker.id);
        const completion = ledger.lifecycle.kind === 'completed' ? ledger.lifecycle.outcome : 'open';
        workers.push({
          taskId: worker.id,
          status: worker.status,
          executionStatus: worker.executionStatus,
          completion,
          node: normalizeExecutionNode(worker.workerExecution?.profile.node ?? worker.threadNode),
        });
      }
      return {
        id: bt.id,
        title: singleLineTitle(bt.title),
        status: 'active',
        version: bt.version,
        workers,
        ...(bt.workerTaskIds.length > HANDOFF_MAX_WORKERS_PER_TASK ? { workersTruncated: true as const } : {}),
      };
    });
    const pinnedRuleKeys = hotRecords.allPinnedKeys.length > HANDOFF_MAX_PINNED_KEYS
      ? hotRecords.allPinnedKeys.slice(-HANDOFF_MAX_PINNED_KEYS)
      : hotRecords.allPinnedKeys;
    const recentOpenDecisions = openDecisions.slice(-HANDOFF_MAX_OPEN_DECISIONS);
    return {
      generation,
      activeBusinessTasks: handoffBusinessTasks,
      totalActiveBusinessTasks: activeBusinessTasks.length,
      activeBusinessTasksTruncated: activeBusinessTasks.length > HANDOFF_MAX_BUSINESS_TASKS,
      openDecisions: recentOpenDecisions.map(decision => ({
        id: decision.id,
        title: singleLineTitle(decision.title),
        businessTaskId: decision.businessTaskId,
      })),
      totalOpenDecisions: openDecisions.length,
      openDecisionsTruncated: openDecisions.length > HANDOFF_MAX_OPEN_DECISIONS,
      pinnedRuleKeys,
      loadedPinnedRuleCount: hotRecords.pinned.length,
      totalPinnedRules: hotRecords.pinnedTotalCount,
      pinnedRulesTruncated: hotRecords.pinnedTotalCount > HANDOFF_MAX_PINNED_KEYS,
      scheduledReminderCount,
      authoritativeNote: 'Authoritative database snapshot at rotated session start. Query status for complete details.',
    };
  }

  context(taskId: string): string {
    const member = this.store.actors.membership(taskId);
    if (!member) return '';
    const state = this.store.projects.project(member.projectId);
    if (!state) throw new Error('Project unavailable');
    const visible = projectView(state, taskId).records;
    const records = member.role === 'coordinator'
      ? visible.filter(record => record.scope?.kind === 'project' || record.scope?.kind === 'coordinator'
        || (record.scope?.kind === 'task' && record.scope.taskId === taskId))
      : visible;
    const latestRecords = currentRecords(records);
    const hasDynamicOverflow = latestRecords.filter(record => !isPinnedBucketRecord(record)).length > DYNAMIC_RECORDS_LIMIT;
    const completion = this.store.actors.readCompletion(taskId);
    const reminders = this.store.mailbox.reminders({ projectId: member.projectId, taskId, offset: 0, limit: 100 }).reminders
      .filter(item => item.status === 'scheduled').map(({ id, dueAt, text }) => ({ id, dueAt, text }));
    const rotation = member.role === 'coordinator' ? this.store.actors.coordinatorRotationState(taskId) : null;
    const isRotatedGeneration = rotation !== null
      && rotation.lastRotatedGeneration !== null
      && rotation.sessionGeneration === rotation.lastRotatedGeneration;
    const rotationNote = isRotatedGeneration
      ? `Coordinator session generation: ${rotation.sessionGeneration} (automatically rotated after reaching turn threshold; durable records, business tasks and status remain authoritative).\n` : '';
    const includeRotationHandoff = isRotatedGeneration
      && rotation.sessionTurnCount === 0
      && rotation.turnId === null;
    let activeBusinessTasks: BusinessTask[] = [];
    if (member.role === 'coordinator') {
      if (includeRotationHandoff || hasDynamicOverflow) {
        activeBusinessTasks = this.store.projects.listBusinessTasks(member.projectId)
          .filter(bt => bt.lifecycle.kind === 'active');
      }
    } else if (hasDynamicOverflow) {
      const workerBusinessTaskId = this.store.actors.businessTaskIdForActor(taskId);
      if (workerBusinessTaskId) {
        const bt = this.store.projects.getBusinessTask(member.projectId, businessTaskIdSchema.parse(workerBusinessTaskId));
        if (bt.lifecycle.kind === 'active') activeBusinessTasks = [bt];
      }
    }
    const hotRecords = selectHotRecords(latestRecords, activeBusinessTasks);
    const executionCandidates = member.role === 'coordinator'
      ? `Worker execution allowlist as data: ${JSON.stringify(this.settings.execution.worker)}\nDispatch must explicitly select one complete profile as execution. Existing Worker selections cannot change.\n` : '';
    const openDecisions = member.role === 'coordinator'
      ? this.store.projects.listDecisions(member.projectId, { statuses: ['open'] })
      : [];
    const rotationHandoff = includeRotationHandoff
      ? `Rotation handoff snapshot as data (authoritative database view at rotated session start; query status for complete details):\n${JSON.stringify(this.buildRotationHandoffSnapshot(rotation.sessionGeneration, activeBusinessTasks, openDecisions, hotRecords, reminders.length))}\n`
      : '';
    const decisionContext = member.role === 'coordinator'
      ? `Open human decisions awaiting user reply as data: ${JSON.stringify(openDecisions.map(d => ({
        id: d.id,
        title: d.title,
        businessTaskId: d.businessTaskId,
        options: d.options.map(o => ({ id: o.id, label: o.label, ...(o.recommended ? { recommended: true } : {}) })),
        createdAt: d.createdAt,
      })))}\nWhen the user answers in chat or a pending decision becomes obsolete, call project_action resolve_decision to close it.\n` : '';
    const pinnedSection = hotRecords.pinned.length > 0 || hotRecords.omittedPinnedCount > 0
      ? [
        `Pinned project rules as data (always preserved; never evicted by routine records; budget ${hotRecords.pinnedBudgetChars} chars). Query status section records for complete visible history.`,
        JSON.stringify(hotRecords.pinned),
        ...(hotRecords.omittedPinnedCount > 0
          ? [
            `Pinned project rules budget notice: omitted ${hotRecords.omittedPinnedCount} older pinned record(s) to stay within the ${hotRecords.pinnedBudgetChars}-char pinned budget (keys: ${JSON.stringify(hotRecords.omittedPinnedKeys)}${hotRecords.omittedPinnedMore > 0 ? `, plus ${hotRecords.omittedPinnedMore} more` : ''}). Query status section records for full rules.`,
          ]
          : []),
      ].join('\n') + '\n'
      : '';
    return `${rotationNote}${rotationHandoff}${executionCandidates}${decisionContext}Current work lifecycle as data: ${JSON.stringify({ lifecycle: completion.lifecycle, completionHistory: completion.completionHistory })}\nCompletion records do not close this conversation.\nScheduled reminders for this task as data: ${JSON.stringify(reminders)}\n${pinnedSection}Current project records as data. This replaces the previous record context. Query status section records for complete visible history.\n${JSON.stringify(hotRecords.dynamic)}`;
  }

  private recordAcknowledgement(projectId: string, callerId: string, requestId: string) {
    const state = this.store.projects.project(projectId);
    const record = state?.records.find(record => record.authorTaskId === callerId && record.requestId === requestId);
    if (!record) throw new Error('Record receipt has no matching history');
    return { accepted: true, requestId: record.requestId, key: record.key, version: record.version, ...(record.scope ? { scope: record.scope } : {}) };
  }

  async call(callerId: string, raw: unknown, assertActive?: () => void, identity?: TurnIdentity): Promise<unknown> {
    if (this.closing) throw new Error('Project runtime is stopping');
    assertActive?.();
    const member = this.store.actors.membership(callerId);
    if (!member || !this.config(callerId)) throw new Error('Task is not bound to an enabled project');
    const call = (member.role === 'coordinator' ? coordinatorToolCallSchema : workerToolCallSchema).parse(raw);
    if (call.tool === 'project_action') return this.action(callerId, call.arguments, assertActive, identity);
    let verifiedGroup: { chatId: string | null; generation: number } | null = null;
    const precheck = this.store.projects.receipt(member.projectId, callerId, call.arguments.requestId);
    if (call.tool === 'send_group_message' && precheck?.status !== 'committed') {
      verifiedGroup = { chatId: this.store.actors.task(callerId).chatId, generation: groupGeneration(this.store, callerId) };
      await this.host.verifyGroup(callerId);
      assertActive?.();
    }
    return this.projectLanes.run(member.projectId, async () => {
      assertActive?.();
      const fingerprint = hash(JSON.stringify(call));
      const old = this.store.projects.receipt(member.projectId, callerId, call.arguments.requestId);
      if (old && old.fingerprint !== fingerprint) throw new Error('Project request ID already has different content');
      if (old?.status === 'committed') return this.messageReceipt(old.value);
      if (call.tool === 'send_group_message' && (!verifiedGroup || verifiedGroup.chatId !== this.store.actors.task(callerId).chatId
        || verifiedGroup.generation !== groupGeneration(this.store, callerId))) {
        throw new Error('Task group binding changed');
      }
      return this.store.transaction(() => {
        assertActive?.();
        const receipt = call.tool === 'send_agent_message'
          ? this.acceptAgentMessage(callerId, member, call.arguments)
          : this.acceptGroupMessage(callerId, member.projectId, call.arguments);
        this.store.projects.saveReceipt(member.projectId, callerId, call.arguments.requestId, fingerprint, receipt, call.tool, null);
        return this.messageReceipt(receipt);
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

  private acceptGroupMessage(callerId: string, projectId: string, args: Extract<ProjectToolCall, { tool: 'send_group_message' }>['arguments']) {
    const task = this.store.actors.task(callerId);
    if (!task.chatId) throw new Error('Task group is unavailable; use open_group first');
    const outputId = this.store.outbox.enqueueGroupMessage(callerId, args.text, {
      project_id: projectId, request_id: args.requestId, chat_id: task.chatId, generation: groupGeneration(this.store, callerId),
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

  async action(callerId: string, raw: unknown, assertActive?: () => void, _identity?: TurnIdentity): Promise<unknown> {
    if (this.closing) throw new Error('Project runtime is stopping');
    assertActive?.();
    const member = this.store.actors.membership(callerId);
    if (!member || !this.config(callerId)) throw new Error('Task is not bound to an enabled project');
    const action = (member.role === 'coordinator' ? coordinatorActionSchema : workerActionSchema).parse(raw);
    if (action.action === 'status') return this.status(member.projectId, callerId, action);
    const perform = async () => {
      assertActive?.();
      const fingerprint = hash(JSON.stringify(action));
      const old = this.store.projects.receipt(member.projectId, callerId, action.requestId);
      if (old && old.fingerprint !== fingerprint) {
        throw new Error('Project request ID already has different content');
      }
      if (old?.status === 'committed') {
        if (action.action === 'schedule_reminder' || action.action === 'cancel_reminder') {
          const current = this.store.mailbox.reminder({
            projectId: member.projectId, taskId: callerId,
            reminderId: action.action === 'schedule_reminder' ? reminderId(member.projectId, callerId, action.requestId) : action.reminderId,
          });
          if (!current) throw new Error('Reminder receipt has no matching reminder');
          return { accepted: true, reminder: current };
        }
        if (action.action === 'record') return this.recordAcknowledgement(member.projectId, callerId, action.requestId);
        if (action.action === 'open_group') return this.performOpenGroup(callerId, member, action);
        return old.value;
      }
      if (action.action === 'schedule_reminder' || action.action === 'cancel_reminder') {
        return this.store.transaction(() => {
          const owner = { projectId: member.projectId, taskId: callerId };
          const reminder = action.action === 'schedule_reminder'
            ? this.store.mailbox.scheduleReminder({
              ...owner, id: reminderId(member.projectId, callerId, action.requestId), requestId: action.requestId,
              dueAt: action.dueAt, text: action.text, createdAt: Date.now(), status: 'scheduled',
            })
            : this.store.mailbox.cancelReminder({ ...owner, reminderId: action.reminderId }, Date.now());
          const result = { accepted: true, reminder };
          this.store.projects.saveReceipt(member.projectId, callerId, action.requestId, fingerprint, result, 'project_action', action.action);
          return result;
        });
      }
      if (action.action === 'set_business_task_lifecycle') {
        return this.store.transaction(() => {
          if (member.role !== 'coordinator') throw new Error('Only the coordinator can manage business tasks');
          const state = this.store.projects.project(member.projectId);
          if (!state) throw new Error('Project unavailable');
          const businessTask = this.store.projects.setBusinessTaskLifecycle(state.id, action.businessTaskId, action.expectedVersion, action.lifecycle, callerId);
          const result = { businessTask };
          this.store.projects.saveReceipt(state.id, callerId, action.requestId, fingerprint, result, 'project_action', action.action);
          return result;
        });
      }
      if (action.action === 'dispatch' && (action.businessTaskId || action.source)) {
        if (member.role !== 'coordinator') throw new Error('Only the coordinator can dispatch workers');
        return this.dispatchBusiness(callerId, member.projectId, action, fingerprint);
      }
      if (action.action === 'open_group') {
        this.store.projects.recordIntent(member.projectId, callerId, action.requestId, 'project_action', action.action, fingerprint);
        const result = await this.performOpenGroup(callerId, member, action);
        this.store.projects.saveReceipt(member.projectId, callerId, action.requestId, fingerprint, result, 'project_action', action.action);
        return result;
      }
      if (action.action === 'dispatch') {
        const prepared = this.prepareDirectDispatch(callerId, member, action);
        this.store.projects.recordIntent(member.projectId, callerId, action.requestId, 'project_action', action.action, fingerprint);
        const result = this.commitDirectDispatch(callerId, member.projectId, action, prepared);
        this.store.projects.saveReceipt(member.projectId, callerId, action.requestId, fingerprint, result, 'project_action', action.action);
        return result;
      }
      return this.store.transaction(() => {
        const result = this.performLocal(callerId, member, action);
        this.store.projects.saveReceipt(member.projectId, callerId, action.requestId, fingerprint, result, 'project_action', action.action);
        return result;
      });
    };
    return action.action === 'open_group'
      ? this.taskActionLanes.run(JSON.stringify([member.projectId, callerId, action.requestId]), perform)
      : this.projectLanes.run(member.projectId, perform);
  }

  private businessSource(state: ProjectState, selector: BusinessSourceSelector): BusinessSource {
    if (selector.kind === 'issue') {
      const issue = state.issues.find(item => item.id === selector.issueId);
      if (!issue) throw new Error('Issue is not owned by this project');
      return businessSourceSchema.parse({ kind: 'issue', issueId: issue.id, repository: issue.repository, number: issue.number, url: issue.url, title: issue.title });
    }
    if (selector.kind === 'project-record') {
      const record = state.records.find(item => item.version === selector.version && (selector.key === undefined || item.key === selector.key));
      if (!record || record.authorTaskId !== state.coordinatorTaskId) throw new Error('Goal requires an exact coordinator-authored project record');
      return businessSourceSchema.parse({
        kind: 'coordinator-goal', coordinatorTaskId: state.coordinatorTaskId, version: record.version,
        key: record.key, text: record.text, createdAt: record.createdAt,
      });
    }
    const input = this.store.mailbox.input(state.coordinatorTaskId, selector.inputId);
    if (!input || input.status === 'dropped' || input.requestId !== null) throw new Error('Business source requires an available original coordinator input');
    const provenance = input.provenance;
    if (provenance.kind === 'user' && input.origin === 'user' && provenance.message.id === input.id
      && provenance.message.senderId === this.settings.feishu.userOpenId) {
      return manualBusinessSource(provenance.message);
    }
    if (provenance.kind === 'agent_message' && provenance.projectId === state.id && provenance.toTaskId === state.coordinatorTaskId
      && state.members.some(member => member.taskId === provenance.fromTaskId && member.role === 'worker')) {
      return businessSourceSchema.parse({
        kind: 'received-goal', coordinatorTaskId: state.coordinatorTaskId, inputId: input.id,
        fromTaskId: provenance.fromTaskId, text: input.message.text, createdAt: input.message.createdAt,
      });
    }
    throw new Error('Input is not an original user request or a coordinator-received goal; use the original issue or project record');
  }

  private dispatchBusiness(
    callerId: string,
    projectId: string,
    action: Extract<CoordinatorAction, { action: 'dispatch' }>,
    fingerprint: string,
  ): unknown {
    if (!action.businessTaskId && !action.source) throw new Error('Business task source or ID is required');
    const state = this.store.projects.project(projectId);
    if (!state) throw new Error('Project unavailable');
    const resolvedSource = action.source ? this.businessSource(state, action.source) : undefined;
    const existingById = action.businessTaskId ? this.store.projects.getBusinessTask(projectId, action.businessTaskId) : undefined;
    if (existingById && resolvedSource && !sameBusinessSource(existingById.source, resolvedSource)) {
      throw new Error('Business task conflicts with supplied source');
    }
    const existingBySource = resolvedSource
      ? this.store.projects.listBusinessTasks(projectId).find(item => sameBusinessSource(item.source, resolvedSource))
      : undefined;
    const candidateBusiness = existingById ?? existingBySource;
    if (candidateBusiness && candidateBusiness.lifecycle.kind !== 'active') {
      throw new Error('Business task is historical; explicitly reopen it first');
    }
    const targetSource = existingById?.source ?? resolvedSource!;
    const issueId = targetSource.kind === 'issue' ? targetSource.issueId : undefined;
    if (action.issueId !== undefined && action.issueId !== issueId) throw new Error('Issue conflicts with business task source');
    const execution = this.workerExecutionProfile(action.execution);
    const predecessor = action.predecessorTaskId ? this.store.actors.readCompletion(action.predecessorTaskId) : undefined;
    if (predecessor && (!state.members.some(member => member.taskId === predecessor.taskId && member.role === 'worker') || predecessor.lifecycle.kind !== 'completed')) {
      throw new Error('Predecessor must be a completed Worker in this project');
    }
    const sourceId = `project:${projectId}:dispatch:${callerId}:${action.requestId}`;
    const existing = this.store.actors.taskForSource(sourceId);
    if (existing) {
      throw new Error('Dispatch conflicts with an accepted task');
    }
    const workerId = stableId(sourceId);
    return this.store.transaction(() => {
      const business = action.businessTaskId
        ? this.store.projects.getBusinessTask(projectId, action.businessTaskId)
        : this.store.projects.createBusinessTask(projectId, callerId, targetSource);
      if (business.lifecycle.kind !== 'active') throw new Error('Business task is historical; explicitly reopen it first');
      const now = Date.now();
      const task = this.store.actors.createWorker({
        id: workerId,
        projectId,
        sourceId,
        prompt: action.prompt,
        dispatchedAt: now,
        dispatchRequestId: action.requestId,
        dispatchedByActorId: callerId,
        contextDirectory: join(this.settings.dataDir, 'tasks', workerId),
        skillPath: this.settings.engineering?.skillPath ?? null,
        execution,
        issueId: issueId ?? null,
        businessTaskId: business.id,
        predecessorActorId: predecessor?.taskId ?? null,
        createdAt: now,
      });
      this.store.projects.assignBusinessTask(projectId, business.id, task.id, callerId);
      this.enqueue(
        task.id,
        'initial',
        action.prompt + (predecessor ? `\nCompleted predecessor ${predecessor.taskId}: ${JSON.stringify(predecessor.lifecycle)}.` : ''),
        { kind: 'agent', projectId, taskId: callerId, eventId: action.requestId, category: 'delegation' },
      );
      const result = { taskId: task.id, businessTaskId: business.id };
      this.store.projects.saveReceipt(projectId, callerId, action.requestId, fingerprint, result, 'project_action', 'dispatch');
      return result;
    });
  }

  private status(projectId: string, callerId: string, action: Extract<ProjectAction, { action: 'status' }>): unknown {
    const saved = this.store.projects.project(projectId);
    if (!saved) throw new Error('Project unavailable');
    const state = projectView(saved, callerId);
    const offset = action.offset ?? 0, limit = action.limit ?? 20, section = action.section ?? 'overview';
    const tasks = state.members.map(member => {
      const task = this.store.actors.task(member.taskId);
      return {
        ...member, completion: this.store.actors.readCompletion(task.id), status: task.status, executionStatus: task.executionStatus, reason: task.reason,
        chatId: task.chatId, threadId: task.threadId, threadBackend: task.threadBackend ?? null, threadNode: task.threadNode ?? null, execution: this.executionProfile(task.id),
        ...(task.workerExecution ? { executionSource: task.workerExecution.source } : {}),
        requests: task.requests.map(request => ({ id: request.id, kind: request.kind, prompt: request.prompt })),
        outputs: this.store.outbox.outputs(task.id).slice(-3).map(output => ({ id: output.id, text: output.text.slice(0, 4000), truncated: output.text.length > 4000, status: output.status })),
      };
    });
    const allDecisions = this.store.projects.listDecisions(projectId);
    const visibleDecisions = callerId === state.coordinatorTaskId
      ? allDecisions
      : (() => {
        const ownedBusinessIds = new Set(
          this.store.projects.listBusinessTasks(projectId)
            .filter(task => task.workerTaskIds.includes(callerId))
            .map(task => task.id),
        );
        return allDecisions.filter(decision => decision.businessTaskId !== null && ownedBusinessIds.has(decision.businessTaskId));
      })();
    const openDecisions = visibleDecisions.filter(decision => decision.status === 'open');
    const counts = {
      tasks: tasks.length,
      issues: state.issues.length,
      comments: state.comments.length,
      records: state.records.length,
      openDecisions: openDecisions.length,
    };
    const identity = {
      ...(callerId === state.coordinatorTaskId ? { workerExecutionProfiles: this.settings.execution.worker } : {}),
      id: state.id, name: state.name, directory: this.directoryForTask(callerId, state.id, state.directory), coordinatorTaskId: state.coordinatorTaskId, version: state.version, counts,
    };
    const page = <T>(items: T[]) => ({
      ...identity, section, offset, items: items.slice(offset, offset + limit),
      nextOffset: offset + limit < items.length ? offset + limit : null,
    });
    if (section === 'decisions') return page(visibleDecisions);
    if (section === 'business_tasks') {
      const business = this.store.projects.listBusinessTasks(projectId);
      if (callerId === state.coordinatorTaskId) return page(business);
      return page(business.filter(task => task.workerTaskIds.includes(callerId)).map(task => ({
        id: task.id, projectId: task.projectId, coordinatorTaskId: task.coordinatorTaskId,
        lifecycle: { kind: task.lifecycle.kind, ...(task.lifecycle.kind === 'historical' ? { outcome: task.lifecycle.outcome } : {}), at: task.lifecycle.at },
        version: task.version, workerTaskIds: [callerId],
      })));
    }
    if (section === 'messages') return page(this.messages(saved, callerId));
    if (section === 'tasks') return page(tasks);
    if (section === 'issues') return page(state.issues);
    if (section === 'comments') return page(state.comments);
    if (section === 'records') return page(state.records);
    return {
      ...identity,
      members: state.members.slice(offset, offset + limit),
      tasks: tasks.slice(offset, offset + limit),
      issues: state.issues.slice(offset, offset + limit).map(issue => ({ id: issue.id, repository: issue.repository, number: issue.number, title: issue.title, state: issue.state, url: issue.url })),
      records: currentRecords(state.records).slice(-limit).map(record => ({ ...record, text: record.text.slice(0, RECORD_TEXT_LIMIT), truncated: record.text.length > RECORD_TEXT_LIMIT })),
      ...(callerId === state.coordinatorTaskId ? {
        decisions: openDecisions.slice(offset, offset + limit).map(decision => ({
          id: decision.id,
          title: decision.title,
          businessTaskId: decision.businessTaskId,
          status: decision.status,
          options: decision.options.map(option => ({ id: option.id, label: option.label, ...(option.recommended ? { recommended: true } : {}) })),
          createdAt: decision.createdAt,
        })),
      } : {}),
      nextOffset: offset + limit < Math.max(tasks.length, state.issues.length) ? offset + limit : null,
      history: 'Use section issues, comments, records, tasks, messages, business_tasks or decisions with offset and limit.',
    };
  }

  private messages(state: ProjectState, callerId: string): unknown[] {
    const visible = (from: string, to: string) => callerId === state.coordinatorTaskId || callerId === from || callerId === to;
    const messages: unknown[] = [];
    for (const member of state.members) {
      for (const input of this.store.mailbox.inputs(member.taskId)) {
        const origin = input.provenance;
        const from = origin.kind === 'agent_message' ? origin.fromTaskId : origin.kind === 'agent' ? origin.taskId : null;
        if (!from || !visible(from, member.taskId)) continue;
        messages.push({
          kind: 'agent', inputId: input.id, fromTaskId: from, toTaskId: member.taskId,
          text: input.message.text, status: input.status, error: input.error, origin,
        });
      }
      if (callerId !== state.coordinatorTaskId && callerId !== member.taskId) continue;
      for (const output of this.store.outbox.outputs(member.taskId)) {
        const delivery = this.store.outbox.groupMessage(output.id);
        if (delivery) messages.push({
          kind: 'group', outputId: output.id, fromTaskId: member.taskId, chatId: delivery.chat_id,
          text: output.text, status: output.status, error: output.error, messageId: delivery.message_id,
        });
      }
    }
    return messages;
  }

  private async performOpenGroup(
    callerId: string,
    member: { projectId: string; role: 'coordinator' | 'worker' },
    action: Extract<ProjectAction, { action: 'open_group' }>,
  ): Promise<{ taskId: string; chatId: string }> {
    const state = this.store.projects.project(member.projectId);
    if (!state) throw new Error('Project unavailable');
    const targetTaskId = action.taskId ?? callerId;
    if (member.role === 'worker' && targetTaskId !== callerId) throw new Error('Workers can only open their own group');
    const target = this.store.actors.membership(targetTaskId);
    if (!target || target.projectId !== state.id || target.role === 'coordinator') throw new Error('Target is not a worker in this project');
    const chatId = await this.host.openGroup(targetTaskId);
    return { taskId: targetTaskId, chatId };
  }

  private prepareDirectDispatch(
    callerId: string,
    member: { projectId: string; role: 'coordinator' | 'worker' },
    action: Extract<CoordinatorAction, { action: 'dispatch' }>,
  ): { kind: 'existing'; taskId: string } | { kind: 'create'; sourceId: string; execution: ExecutionProfile; predecessor?: TaskCompletionLedger } {
    if (member.role !== 'coordinator') throw new Error('Only the coordinator can dispatch workers');
    const state = this.store.projects.project(member.projectId);
    if (!state) throw new Error('Project unavailable');
    if (action.issueId && !state.issues.some(issue => issue.id === action.issueId)) throw new Error('Issue is not owned by this project');
    const config = this.config(callerId);
    if (!config) throw new Error('Project configuration unavailable');
    let predecessor: TaskCompletionLedger | undefined;
    if (action.predecessorTaskId) {
      const previous = this.store.actors.membership(action.predecessorTaskId);
      predecessor = this.store.actors.readCompletion(action.predecessorTaskId);
      if (!previous || previous.projectId !== state.id || predecessor.lifecycle.kind !== 'completed') {
        throw new Error('Predecessor must be a completed task in this project');
      }
    }
    const existingMember = action.issueId ? state.members.find(candidate => candidate.issueId === action.issueId && candidate.role === 'worker') : undefined;
    if (existingMember) {
      const original = this.store.actors.task(existingMember.taskId).workerExecution;
      if (!original || !sameExecutionProfile(original.profile, action.execution)) throw new Error('An existing Worker execution identity cannot change');
      return { kind: 'existing', taskId: existingMember.taskId };
    }
    const sourceId = `project:${member.projectId}:dispatch:${callerId}:${action.requestId}`;
    const existing = this.store.actors.taskForSource(sourceId);
    if (existing) {
      const saved = state.members.find(item => item.taskId === existing.id);
      if (existing.source.kind !== 'dispatch' || existing.source.prompt !== action.prompt || saved?.role !== action.role || saved.issueId !== action.issueId
        || !existing.workerExecution || !sameExecutionProfile(existing.workerExecution.profile, action.execution)) {
        throw new Error('Dispatch conflicts with an accepted task');
      }
      return { kind: 'existing', taskId: existing.id };
    }
    const execution = this.workerExecutionProfile(action.execution);
    return { kind: 'create', sourceId, execution, ...(predecessor ? { predecessor } : {}) };
  }

  private commitDirectDispatch(
    callerId: string,
    projectId: string,
    action: Extract<CoordinatorAction, { action: 'dispatch' }>,
    prepared: ReturnType<ProjectCommandService['prepareDirectDispatch']>,
  ): { taskId: string } {
    if (prepared.kind === 'existing') return { taskId: prepared.taskId };
    const workerId = randomUUID();
    const now = Date.now();
    this.store.transaction(() => {
      const task = this.store.actors.createWorker({
        id: workerId,
        projectId,
        sourceId: prepared.sourceId,
        prompt: action.prompt,
        dispatchedAt: now,
        dispatchRequestId: action.requestId,
        dispatchedByActorId: callerId,
        contextDirectory: join(this.settings.dataDir, 'tasks', workerId),
        skillPath: this.settings.engineering?.skillPath ?? null,
        execution: prepared.execution,
        issueId: action.issueId ?? null,
        businessTaskId: null,
        predecessorActorId: prepared.predecessor?.taskId ?? null,
        createdAt: now,
      });
      this.enqueue(
        task.id,
        'initial',
        action.prompt + (prepared.predecessor ? `\nCompleted predecessor ${prepared.predecessor.taskId}: ${JSON.stringify(prepared.predecessor.lifecycle)}.` : ''),
        { kind: 'agent', projectId, taskId: callerId, eventId: action.requestId, category: 'delegation' },
      );
    });
    return { taskId: workerId };
  }

  private performLocal(
    callerId: string,
    member: { projectId: string; role: 'coordinator' | 'worker' },
    action: Extract<ProjectAction, { action: 'complete_task' | 'record' | 'request_decision' | 'resolve_decision' }>,
  ): unknown {
    const state = this.store.projects.project(member.projectId);
    if (!state) throw new Error('Project unavailable');
    switch (action.action) {
      case 'complete_task': {
        if (member.role !== 'coordinator') throw new Error('Only the coordinator can complete tasks');
        const target = this.store.actors.membership(action.taskId);
        if (!target || target.projectId !== state.id || target.role === 'coordinator') throw new Error('Target is not a worker in this project');
        return this.store.actors.recordCompletion({
          taskId: action.taskId,
          callerId,
          projectId: state.id,
          requestId: action.requestId,
          outcome: action.outcome,
          summary: action.summary,
          deliveryReferences: action.deliveryReferences,
          inboxSequence: this.store.mailbox.inputSequence(action.taskId),
          pendingInputIds: this.store.mailbox.pendingForActor(action.taskId)
            .filter(input => isContinuationProvenance(input.provenance))
            .map(item => item.id),
        });
      }
      case 'request_decision': {
        if (member.role !== 'coordinator') throw new Error('Only the coordinator can manage human decisions');
        const decision = this.store.projects.createDecision({
          projectId: state.id,
          coordinatorTaskId: callerId,
          businessTaskId: action.businessTaskId ?? null,
          requestId: action.requestId,
          title: action.title,
          summary: action.summary,
          options: action.options,
        });
        const coordinatorTask = this.store.actors.task(callerId);
        let mirrored = false;
        if (action.mirrorToFeishu && coordinatorTask.chatId) {
          this.store.outbox.enqueue(callerId, formatDecisionFeishuNotice(decision), `decision-request:${decision.id}`);
          mirrored = true;
        }
        return { accepted: true, decision, mirrored };
      }
      case 'resolve_decision': {
        if (member.role !== 'coordinator') throw new Error('Only the coordinator can manage human decisions');
        if (action.outcome === 'dismissed' && action.selectedOptionId !== undefined) {
          throw new Error('Dismissed decision cannot specify selectedOptionId');
        }
        const at = Date.now();
        const resolution: DecisionResolution = action.outcome === 'resolved'
          ? {
            kind: 'resolved',
            channel: 'coordinator',
            ...(action.selectedOptionId !== undefined ? { selectedOptionId: action.selectedOptionId } : {}),
            note: action.note,
            actor: callerId,
            at,
          }
          : {
            kind: 'dismissed',
            channel: 'coordinator',
            reason: action.note,
            actor: callerId,
            at,
          };
        const { decision } = this.store.projects.resolveDecision({
          projectId: state.id,
          decisionId: action.decisionId,
          resolution,
          responseIdempotencyKey: `coord:${action.requestId}`,
          now: at,
        });
        return { accepted: true, decision };
      }
      case 'record': {
        this.store.projects.record(state.id, {
          requestId: action.requestId, key: action.key, text: action.text,
          expectedVersion: action.expectedVersion, authorTaskId: callerId, ...(action.scope ? { scope: action.scope } : {}),
        });
        return this.recordAcknowledgement(state.id, callerId, action.requestId);
      }
      default: { const exhaustive: never = action; return exhaustive; }
    }
  }

  recordCompletedTurn(taskId: string, turnId: string | null): void {
    if (!turnId || this.store.actors.membership(taskId)?.role !== 'coordinator') return;
    this.store.actors.recordCoordinatorCompletedTurn(taskId, turnId);
  }

  rotateIfThresholdReached(task: Task): boolean {
    if (!task.threadId || this.store.actors.membership(task.id)?.role !== 'coordinator' || task.status !== 'idle' || task.requests.length
      || this.store.outbox.approvals(task.id).some(item => ['pending', 'processing', 'uncertain'].includes(item.status))
      || this.store.mailbox.hasInputs(task.id, { statuses: ['pending', 'delivering', 'uncertain', 'held'] })) return false;
    const completedTurns = this.store.actors.coordinatorTurnCount(task.id);
    if (completedTurns < this.coordinatorTurnLimit) return false;
    const archivedThreadId = task.threadId;
    if (!task.threadBackend || !isSupportedExecutionBackend(task.threadBackend)) {
      throw new Error(`Thread ${archivedThreadId} on task ${task.id} is missing persisted threadBackend`);
    }
    this.store.actors.rotateCoordinatorSession(task.id, archivedThreadId, { backend: task.threadBackend, node: normalizeExecutionNode(task.threadNode) });
    task.threadId = null;
    task.threadBackend = null;
    task.threadNode = null;
    task.turnId = null;
    task.lastHandledTurnId = null;
    task.executionStatus = 'completed';
    task.updatedAt = Date.now();
    return true;
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled([this.projectLanes.drain(), this.taskActionLanes.drain()]);
  }
}
