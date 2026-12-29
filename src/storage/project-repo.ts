import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  businessChangeKindSchema,
  businessChangeSchema,
  businessSourceSchema,
  businessTaskClosureOutcomeSchema,
  businessTaskDeclaredStatusSchema,
  businessTaskIdSchema,
  businessTaskOpenStatusSchema,
  businessTaskSchema,
  businessTaskWaitingCategorySchema,
  businessTaskWaitingSummaryInputSchema,
  decisionIdSchema,
  decisionResolutionSchema,
  decisionStatusSchema,
  defaultWatchUrl,
  deliverableInputSchema,
  deliverableSchema,
  deriveWatchRemoteState,
  externalWatchRefKey,
  externalWatchViewSchema,
  idSchema,
  ledgerCommentSchema,
  ledgerSourceSchema,
  parseExternalWatchRefInput,
  projectConfigSchema,
  projectDecisionSchema,
  projectNoteKindSchema,
  projectNoteStatusSchema,
  projectStateSchema,
  recordSchema,
  recordScopeSchema,
  sourceSchema,
  textSchema,
  uniqueDeliverables,
  uniqueExternalWatchRefs,
  watchRemoteStateSchema,
  watchSyncStatusSchema,
  watchTargetKindSchema,
  type BusinessSource,
  type BusinessTask,
  type BusinessTaskChange,
  type BusinessTaskClosureOutcome,
  type BusinessTaskDeclaredStatus,
  type BusinessTaskDependency,
  type BusinessTaskOpenStatus,
  type BusinessTaskWaitingCategory,
  type DecisionOption,
  type DecisionResolution,
  type DecisionStatus,
  type Deliverable,
  type DeliverableInput,
  type ExternalWatchRefInput,
  type ExternalWatchView,
  type ParsedExternalWatchRef,
  type ProjectConfig,
  type ProjectDecision,
  type ProjectNoteKind,
  type ProjectNoteStatus,
  type ProjectRecord,
  type ProjectRouting,
  type ProjectState,
  type RecordScope,
  type Source,
  type SourceComment,
  type WatchRemoteState,
  type WatchSyncStatus,
  type WatchTargetKind,
} from '../domain.js';
import { hostToolNames, type HostToolName } from '../tools.js';
import type { ActorRepository } from './actor-repo.js';
import type { ControlPlaneDatabase } from './database.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const issueFingerprint = (source: Source) => digest({
  id: source.id,
  repository: source.repository,
  number: source.number,
  url: source.url,
  title: source.title,
  body: source.body,
  state: source.state,
  assignees: [...new Set(source.assignees)].sort(),
  labels: [...new Set(source.labels)].sort(),
  nativeType: source.nativeType,
  isPullRequest: source.isPullRequest,
});

const legacyPr123IssueFingerprint = (source: Source) => digest({
  id: source.id,
  repository: source.repository,
  number: source.number,
  url: source.url,
  title: source.title,
  body: source.body,
  state: source.state,
  assignees: [...new Set(source.assignees)].sort(),
  labels: [...new Set(source.labels)].sort(),
  nativeType: source.nativeType,
  isPullRequest: source.isPullRequest,
  draft: source.draft ?? false,
  mergedAt: source.mergedAt ?? null,
});

const commentFingerprint = (comment: SourceComment) => digest({
  id: comment.id,
  sourceId: comment.sourceId,
  url: comment.url,
  author: comment.author,
  body: comment.body,
  createdAt: comment.createdAt,
});
const older = (incoming: string, current: string) => Date.parse(incoming) < Date.parse(current);

const NON_SELF_TRACKED_WATCH_SQL = `NOT EXISTS (
  SELECT 1
  FROM business_task_issues bti
  JOIN project_issues pi
    ON pi.project_id = bti.project_id
   AND pi.issue_id = bti.issue_id
  WHERE bti.project_id = btw.project_id
    AND bti.business_task_id = btw.business_task_id
    AND pi.match_status = 'tracked'
    AND pi.repository_norm = btw.repository_norm
    AND pi.number = btw.number
)`;

function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

function uniqueStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

const projectRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  canonical_directory: z.string(),
  created_at: z.number(),
  updated_at: z.number(),
});

const issueRowSchema = z.object({
  project_id: z.string(),
  issue_id: z.string(),
  repository: z.string(),
  repository_norm: z.string(),
  number: z.number(),
  url: z.string(),
  title: z.string(),
  body: z.string(),
  state: z.enum(['open', 'closed']),
  assignees_json: z.string(),
  labels_json: z.string(),
  native_type: z.string().nullable(),
  updated_at: z.string(),
  is_pull_request: z.number(),
  match_status: z.enum(['tracked', 'filtered']),
  match_reason: z.string(),
  content_hash: z.string(),
  revision_seq: z.number(),
  first_seen_at: z.number(),
  last_seen_at: z.number(),
});

const commentRowSchema = z.object({
  project_id: z.string(),
  comment_id: z.string(),
  issue_id: z.string(),
  url: z.string(),
  author: z.string(),
  body: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  content_hash: z.string(),
  revision_seq: z.number(),
  observed_at: z.number(),
});

const revisionRowSchema = z.object({
  event_id: z.string(),
  project_id: z.string(),
  object_kind: z.enum(['issue', 'comment']),
  object_id: z.string(),
  revision_seq: z.number(),
  content_hash: z.string(),
  snapshot_json: z.string(),
  observed_at: z.number(),
});

const recordRowSchema = z.object({
  project_id: z.string(),
  version: z.number(),
  request_id: z.string(),
  author_actor_id: z.string(),
  scope_kind: z.enum(['project', 'coordinator', 'task']),
  scope_actor_id: z.string().nullable(),
  record_key: z.string(),
  kind: projectNoteKindSchema,
  status: projectNoteStatusSchema,
  text: z.string(),
  created_at: z.number(),
});

const receiptToolNameSchema = z.enum(['project_action', ...hostToolNames]);

const receiptRowSchema = z.object({
  project_id: z.string(),
  caller_actor_id: z.string(),
  request_id: z.string(),
  tool_name: receiptToolNameSchema,
  action_name: z.string().nullable(),
  fingerprint: z.string(),
  status: z.enum(['intent', 'committed']),
  result_json: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const businessTaskRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  coordinator_actor_id: z.string(),
  title: z.string(),
  goal: z.string(),
  source_kind: z.enum(['issue', 'user_input', 'worker_report', 'manual']),
  source_json: z.string(),
  declared_status: businessTaskDeclaredStatusSchema,
  waiting_category: businessTaskWaitingCategorySchema.nullable(),
  waiting_summary: z.string(),
  status_note: z.string(),
  closure_outcome: businessTaskClosureOutcomeSchema.nullable(),
  summary: z.string(),
  deliverables_json: z.string(),
  status_updated_at: z.number(),
  status_author_actor_id: z.string(),
  version: z.number(),
  created_at: z.number(),
  updated_at: z.number(),
});

const businessEventRowSchema = z.object({
  business_task_id: z.string(),
  version: z.number(),
  event_kind: businessChangeKindSchema,
  worker_actor_id: z.string().nullable(),
  declared_status: businessTaskDeclaredStatusSchema.nullable(),
  closure_outcome: businessTaskClosureOutcomeSchema.nullable(),
  summary: z.string().nullable(),
  request_id: z.string().nullable(),
  payload_json: z.string(),
  author_actor_id: z.string(),
  at: z.number(),
});

const businessTaskDependencyRowSchema = z.object({
  business_task_id: z.string(),
  depends_on_task_id: z.string(),
  created_at: z.number(),
  satisfied_at: z.number().nullable(),
});

const watchTargetRowSchema = z.object({
  project_id: z.string(),
  repository: z.string(),
  repository_norm: z.string(),
  number: z.number(),
  github_node_id: z.string().nullable(),
  kind: watchTargetKindSchema,
  sync_status: watchSyncStatusSchema,
  remote_state: watchRemoteStateSchema.nullable(),
  url: z.string(),
  title: z.string(),
  assignees_json: z.string(),
  labels_json: z.string(),
  updated_at: z.string().nullable(),
  merged_at: z.string().nullable(),
  content_hash: z.string().nullable(),
  revision_seq: z.number(),
  comments_hydrated: z.number(),
  comments_since: z.string().nullable(),
  last_synced_at: z.number().nullable(),
  last_error: z.string().nullable(),
  created_at: z.number(),
  updated_local_at: z.number(),
});

const businessTaskWatchJoinRowSchema = z.object({
  business_task_id: z.string(),
  repository: z.string(),
  target_repository: z.string().nullable(),
  number: z.number(),
  kind: watchTargetKindSchema.nullable(),
  sync_status: watchSyncStatusSchema.nullable(),
  remote_state: watchRemoteStateSchema.nullable(),
  url: z.string().nullable(),
  title: z.string().nullable(),
  assignees_json: z.string().nullable(),
  labels_json: z.string().nullable(),
  updated_at: z.string().nullable(),
  merged_at: z.string().nullable(),
  last_synced_at: z.number().nullable(),
  last_error: z.string().nullable(),
  created_at: z.number(),
});

const watchCommentRowSchema = z.object({
  project_id: z.string(),
  repository_norm: z.string(),
  number: z.number(),
  comment_id: z.string(),
  url: z.string(),
  author: z.string(),
  body: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  content_hash: z.string(),
  revision_seq: z.number(),
  observed_at: z.number(),
});

const decisionRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  coordinator_actor_id: z.string(),
  business_task_id: z.string().nullable(),
  request_id: z.string(),
  title: z.string(),
  summary: z.string(),
  options_json: z.string(),
  status: decisionStatusSchema,
  resolution_json: z.string().nullable(),
  response_idempotency_key: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

export interface CreateBusinessTaskInput {
  projectId: string;
  coordinatorTaskId: string;
  title: string;
  goal?: string;
  status?: BusinessTaskOpenStatus;
  waitingCategory?: BusinessTaskWaitingCategory;
  waitingSummary?: string;
  statusNote?: string;
  summary?: string;
  deliverables?: readonly (Deliverable | DeliverableInput)[];
  issueIds?: readonly string[];
  watchRefs?: readonly (ExternalWatchRefInput | ParsedExternalWatchRef)[];
  waitForTaskIds?: readonly BusinessTask['id'][];
  source: BusinessSource;
  requestId?: string | null;
  now?: number;
}

export interface ExistingTasksForIssue {
  issueId: string;
  tasks: Array<{
    id: BusinessTask['id'];
    title: string;
    declaredStatus: BusinessTaskOpenStatus;
  }>;
}

export interface CreateBusinessTaskResult {
  businessTask: BusinessTask;
  existingTasksForIssues: ExistingTasksForIssue[];
}

export interface UpdateBusinessTaskInput {
  projectId: string;
  businessTaskId: BusinessTask['id'];
  authorTaskId: string;
  requestId?: string | null;
  expectedVersion?: number;
  title?: string;
  goal?: string;
  status?: BusinessTaskOpenStatus;
  waitingCategory?: BusinessTaskWaitingCategory;
  waitingSummary?: string;
  statusNote?: string;
  summary?: string;
  deliverables?: readonly (Deliverable | DeliverableInput)[];
  addDeliverables?: readonly (Deliverable | DeliverableInput)[];
  issueIds?: readonly string[];
  addIssueIds?: readonly string[];
  watchRefs?: readonly (ExternalWatchRefInput | ParsedExternalWatchRef)[];
  addWatchRefs?: readonly (ExternalWatchRefInput | ParsedExternalWatchRef)[];
  removeWatchRefs?: readonly (ExternalWatchRefInput | ParsedExternalWatchRef)[];
  waitForTaskIds?: readonly BusinessTask['id'][];
  now?: number;
}

export interface CloseBusinessTaskInput {
  projectId: string;
  businessTaskId: BusinessTask['id'];
  authorTaskId: string;
  outcome: BusinessTaskClosureOutcome;
  summary: string;
  deliverables?: readonly (Deliverable | DeliverableInput)[];
  addDeliverables?: readonly (Deliverable | DeliverableInput)[];
  requestId?: string | null;
  expectedVersion?: number;
  now?: number;
}

export interface ResolvedDependencyNotice {
  waitingTask: BusinessTask;
  resolvedDependsOnTaskIds: BusinessTask['id'][];
}

export interface CloseBusinessTaskResult {
  businessTask: BusinessTask;
  unblockedTasks: ResolvedDependencyNotice[];
}

export interface ReopenBusinessTaskInput {
  projectId: string;
  businessTaskId: BusinessTask['id'];
  authorTaskId: string;
  summary: string;
  status?: BusinessTaskOpenStatus;
  waitingCategory?: BusinessTaskWaitingCategory;
  waitingSummary?: string;
  statusNote?: string;
  watchRefs?: readonly (ExternalWatchRefInput | ParsedExternalWatchRef)[];
  waitForTaskIds?: readonly BusinessTask['id'][];
  requestId?: string | null;
  expectedVersion?: number;
  now?: number;
}

export interface RecordBusinessTaskEventInput {
  projectId: string;
  businessTaskId: BusinessTask['id'];
  kind: BusinessTaskChange['kind'];
  authorTaskId: string;
  workerTaskId?: string | null;
  declaredStatus?: BusinessTaskDeclaredStatus | null;
  closureOutcome?: BusinessTaskClosureOutcome | null;
  summary?: string | null;
  requestId?: string | null;
  payload?: Record<string, unknown>;
  now?: number;
}

export interface ListBusinessTasksFilter {
  statuses?: readonly BusinessTaskDeclaredStatus[];
  closureOutcome?: BusinessTaskClosureOutcome;
  query?: string;
  closedAfter?: number;
  orderBy?: 'created_asc' | 'updated_desc' | 'closed_desc';
}

export interface RecentlyResolvedDependency {
  businessTaskId: BusinessTask['id'];
  businessTaskTitle: string;
  summary: string | null;
  at: number;
  payload: Record<string, unknown>;
}

export interface UpsertProjectNoteInput {
  requestId: string;
  authorTaskId: string;
  key: string;
  kind: ProjectNoteKind;
  scope: RecordScope;
  text: string;
  now?: number;
}

export interface ArchiveProjectNoteInput {
  requestId: string;
  authorTaskId: string;
  key: string;
  scope: RecordScope;
  reason?: string;
  now?: number;
}

export interface ListCurrentNotesFilter {
  kind?: ProjectNoteKind;
  status?: ProjectNoteStatus;
  scopeKind?: RecordScope['kind'];
  scopeTaskId?: string;
  query?: string;
}

export interface CreateDecisionInput {
  projectId: string;
  coordinatorTaskId: string;
  businessTaskId?: string | null;
  requestId: string;
  title: string;
  summary: string;
  options: readonly DecisionOption[];
  now?: number;
}

export interface ResolveDecisionInput {
  projectId: string;
  decisionId: string;
  resolution: DecisionResolution;
  responseIdempotencyKey?: string | null;
  now?: number;
}

export interface ActionReceipt {
  fingerprint: string;
  status: 'intent' | 'committed';
  value: unknown;
}

export interface ActiveTrackedIssue {
  id: string;
  repository: string;
  number: number;
  updatedAt: string;
}

export interface DashboardProjectMeta {
  id: string;
  name: string;
  directory: string;
  coordinatorTaskId: string;
  members: ProjectState['members'];
}

export interface ProjectIssueRef {
  url: string;
  repository: string;
}

export interface ActiveWatchTarget {
  projectId: string;
  repository: string;
  repositoryNorm: string;
  number: number;
  githubNodeId: string | null;
  kind: WatchTargetKind;
  syncStatus: WatchSyncStatus;
  remoteState: WatchRemoteState | null;
  url: string;
  title: string;
  revisionSeq: number;
  commentsHydrated: boolean;
  commentsSince: string | null;
  lastSyncedAt: number | null;
  lastError: string | null;
}

export interface WatchingBusinessTaskSummary {
  id: BusinessTask['id'];
  title: string;
  declaredStatus: BusinessTaskOpenStatus;
  waitingCategory: BusinessTaskWaitingCategory | null;
  waitingSummary: string;
}

export interface WatchTargetSyncResult {
  changed: boolean;
  wasPending: boolean;
  previousRemoteState: WatchRemoteState | null;
  remoteState: WatchRemoteState;
  kind: 'issue' | 'pull_request';
  revisionSeq: number;
  eventId: string;
  isTerminal: boolean;
}

export interface WatchCommentRecordResult {
  changed: boolean;
  eventId: string;
  revisionSeq: number;
}

export interface WatchCommentView {
  commentId: string;
  url: string;
  author: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  observedAt: number;
}

const MAX_BUSINESS_TASK_WATCHES = 50;

function normalizeWatchRefList(
  raw: readonly (ExternalWatchRefInput | ParsedExternalWatchRef)[],
  max = MAX_BUSINESS_TASK_WATCHES,
): ParsedExternalWatchRef[] {
  const parsed = raw.map(item => parseExternalWatchRefInput(item));
  const deduped = uniqueExternalWatchRefs(parsed);
  if (deduped.length > max) {
    throw new Error(`Watch references limit (${max}) exceeded`);
  }
  return deduped;
}

function hydrateWatchTarget(row: z.infer<typeof watchTargetRowSchema>): ActiveWatchTarget {
  return {
    projectId: row.project_id,
    repository: row.repository,
    repositoryNorm: row.repository_norm,
    number: row.number,
    githubNodeId: row.github_node_id,
    kind: row.kind,
    syncStatus: row.sync_status,
    remoteState: row.remote_state,
    url: row.url,
    title: row.title,
    revisionSeq: row.revision_seq,
    commentsHydrated: row.comments_hydrated === 1,
    commentsSince: row.comments_since,
    lastSyncedAt: row.last_synced_at,
    lastError: row.last_error,
  };
}

function hydrateBusinessTaskWatchView(row: z.infer<typeof businessTaskWatchJoinRowSchema>): ExternalWatchView {
  const repository = row.target_repository ?? row.repository;
  const kind: WatchTargetKind = row.kind ?? 'unknown';
  return externalWatchViewSchema.parse({
    repository,
    number: row.number,
    ref: `${repository}#${row.number}`,
    kind,
    syncStatus: row.sync_status ?? 'pending',
    remoteState: row.remote_state,
    url: row.url ?? defaultWatchUrl(repository, row.number, kind),
    title: row.title ?? '',
    assignees: row.assignees_json ? z.array(z.string()).parse(JSON.parse(row.assignees_json)) : [],
    labels: row.labels_json ? z.array(z.string()).parse(JSON.parse(row.labels_json)) : [],
    updatedAt: row.updated_at,
    mergedAt: row.merged_at,
    lastSyncedAt: row.last_synced_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  });
}

function hydrateIssue(row: z.infer<typeof issueRowSchema>): Source {
  return sourceSchema.parse({
    id: row.issue_id,
    repository: row.repository,
    number: row.number,
    url: row.url,
    title: row.title,
    body: row.body,
    state: row.state,
    assignees: z.array(z.string()).parse(JSON.parse(row.assignees_json)),
    labels: z.array(z.string()).parse(JSON.parse(row.labels_json)),
    nativeType: row.native_type,
    updatedAt: row.updated_at,
    isPullRequest: row.is_pull_request === 1,
  });
}

function hydrateComment(row: z.infer<typeof commentRowSchema>): SourceComment {
  return {
    id: row.comment_id,
    sourceId: row.issue_id,
    url: row.url,
    author: row.author,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function hydrateRecord(row: z.infer<typeof recordRowSchema>): ProjectRecord {
  const scope: RecordScope = row.scope_kind === 'task'
    ? { kind: 'task', taskId: row.scope_actor_id! }
    : { kind: row.scope_kind };
  return recordSchema.parse({
    requestId: row.request_id,
    key: row.record_key,
    kind: row.kind,
    status: row.status,
    text: row.text,
    version: row.version,
    authorTaskId: row.author_actor_id,
    createdAt: row.created_at,
    scope,
  });
}

function hydrateDecision(row: z.infer<typeof decisionRowSchema>): ProjectDecision {
  return projectDecisionSchema.parse({
    id: row.id,
    projectId: row.project_id,
    coordinatorTaskId: row.coordinator_actor_id,
    businessTaskId: row.business_task_id,
    requestId: row.request_id,
    title: row.title,
    summary: row.summary,
    options: JSON.parse(row.options_json),
    status: row.status,
    resolution: row.resolution_json !== null ? JSON.parse(row.resolution_json) : null,
    responseIdempotencyKey: row.response_idempotency_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function sameResolutionPayload(existing: DecisionResolution | null, incoming: DecisionResolution): boolean {
  if (!existing || existing.kind !== incoming.kind || existing.channel !== incoming.channel) return false;
  if (existing.kind === 'resolved' && incoming.kind === 'resolved') {
    return existing.selectedOptionId === incoming.selectedOptionId && existing.note === incoming.note;
  }
  if (existing.kind === 'dismissed' && incoming.kind === 'dismissed') {
    return existing.reason === incoming.reason;
  }
  return false;
}

function parseJsonObject(raw: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

export class ProjectRepository {
  constructor(private readonly db: ControlPlaneDatabase, private readonly actors: ActorRepository) {}

  ensureProjectRow(projectConfig: ProjectConfig): void {
    const config = projectConfigSchema.parse(projectConfig);
    const existingRaw = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(config.id);
    if (existingRaw) {
      const existing = projectRowSchema.parse(existingRaw);
      if (existing.canonical_directory !== config.directory) {
        throw new Error(`Project directory identity changed: ${config.id}`);
      }
      return;
    }
    const now = Date.now();
    this.db.prepare('INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(config.id, config.name, config.directory, now, now);
  }

  projectIds(): string[] {
    if (!this.db.isAvailable()) return [];
    return (this.db.prepare('SELECT id FROM projects ORDER BY name ASC, id ASC').all() as { id: string }[]).map(row => row.id);
  }

  dashboardProjects(): Map<string, DashboardProjectMeta> {
    const map = new Map<string, DashboardProjectMeta>();
    if (!this.db.isAvailable()) return map;
    const projectRows = this.db.prepare('SELECT id, name, canonical_directory FROM projects ORDER BY name ASC, id ASC').all() as Array<{
      id: string;
      name: string;
      canonical_directory: string;
    }>;
    if (!projectRows.length) return map;
    const memberRows = this.db.prepare('SELECT id, project_id, role, issue_id FROM actors ORDER BY created_at ASC, rowid ASC').all() as Array<{
      id: string;
      project_id: string;
      role: 'coordinator' | 'worker';
      issue_id: string | null;
    }>;
    const membersByProject = new Map<string, ProjectState['members']>();
    const coordinatorByProject = new Map<string, string>();
    for (const row of memberRows) {
      if (row.role === 'coordinator') coordinatorByProject.set(row.project_id, row.id);
      const list = membersByProject.get(row.project_id) ?? [];
      list.push({
        taskId: row.id,
        role: row.role,
        ...(row.issue_id !== null ? { issueId: row.issue_id } : {}),
      });
      membersByProject.set(row.project_id, list);
    }
    for (const project of projectRows) {
      const coordinatorTaskId = coordinatorByProject.get(project.id);
      if (!coordinatorTaskId) continue;
      map.set(project.id, {
        id: project.id,
        name: project.name,
        directory: project.canonical_directory,
        coordinatorTaskId,
        members: membersByProject.get(project.id) ?? [],
      });
    }
    return map;
  }

  dashboardProject(projectId: string): DashboardProjectMeta | null {
    if (!this.db.isAvailable()) return null;
    const project = this.db.prepare('SELECT id, name, canonical_directory FROM projects WHERE id = ?').get(projectId) as
      | { id: string; name: string; canonical_directory: string }
      | undefined;
    if (!project) return null;
    const coordinatorTaskId = this.actors.coordinatorIdForProject(project.id);
    if (!coordinatorTaskId) return null;
    return {
      id: project.id,
      name: project.name,
      directory: project.canonical_directory,
      coordinatorTaskId,
      members: this.actors.projectMembers(project.id),
    };
  }

  actorLinkedIssueRefs(): Map<string, ProjectIssueRef> {
    const map = new Map<string, ProjectIssueRef>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(`
      SELECT DISTINCT pi.project_id, pi.issue_id, pi.url, pi.repository
      FROM actors a
      JOIN project_issues pi
        ON pi.project_id = a.project_id
       AND pi.issue_id = a.issue_id
      WHERE a.issue_id IS NOT NULL
        AND pi.match_status = 'tracked'
    `).all() as Array<{ project_id: string; issue_id: string; url: string; repository: string }>;
    for (const row of rows) {
      map.set(`${row.project_id}:${row.issue_id}`, { url: row.url, repository: row.repository });
    }
    return map;
  }

  issueRef(projectId: string, issueId: string): ProjectIssueRef | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare(
      "SELECT url, repository FROM project_issues WHERE project_id = ? AND issue_id = ? AND match_status = 'tracked' LIMIT 1",
    ).get(projectId, issueId) as { url: string; repository: string } | undefined;
    return row ? { url: row.url, repository: row.repository } : null;
  }

  routing(projectId: string): ProjectRouting | null {
    if (!this.db.isAvailable()) return null;
    const id = idSchema.parse(projectId);
    const projectRaw = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    if (!projectRaw) return null;
    const project = projectRowSchema.parse(projectRaw);
    const coordinatorTaskId = this.actors.coordinatorIdForProject(id);
    if (!coordinatorTaskId) return null;
    const issues = this.db.prepare(
      "SELECT issue_id, repository, number FROM project_issues WHERE project_id = ? AND match_status = 'tracked' ORDER BY first_seen_at ASC, rowid ASC",
    ).all(id) as { issue_id: string; repository: string; number: number }[];
    return {
      id: project.id,
      directory: project.canonical_directory,
      coordinatorTaskId,
      issues: issues.map(row => ({ id: row.issue_id, repository: row.repository, number: row.number })),
      members: this.actors.projectMembers(id),
    };
  }

  triageIssues(projectId: string): Source[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT pi.*
      FROM project_issues pi
      WHERE pi.project_id = ?
        AND pi.match_status = 'tracked'
        AND pi.state = 'open'
        AND NOT EXISTS (
          SELECT 1
          FROM business_task_issues bti
          WHERE bti.project_id = pi.project_id
            AND bti.issue_id = pi.issue_id
        )
      ORDER BY pi.last_seen_at DESC, pi.rowid DESC
    `).all(id);
    return rows.map(raw => hydrateIssue(issueRowSchema.parse(raw)));
  }

  activeTrackedIssues(projectId: string): ActiveTrackedIssue[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT pi.issue_id, pi.repository, pi.number, pi.updated_at
      FROM project_issues pi
      WHERE pi.project_id = ?
        AND pi.match_status = 'tracked'
        AND pi.state = 'open'
        AND NOT (
          EXISTS (
            SELECT 1
            FROM business_task_issues bti
            JOIN business_tasks bt ON bt.id = bti.business_task_id
            WHERE bti.project_id = pi.project_id
              AND bti.issue_id = pi.issue_id
              AND bt.declared_status = 'closed'
          )
          AND NOT EXISTS (
            SELECT 1
            FROM business_task_issues bti
            JOIN business_tasks bt ON bt.id = bti.business_task_id
            WHERE bti.project_id = pi.project_id
              AND bti.issue_id = pi.issue_id
              AND bt.declared_status != 'closed'
          )
        )
      ORDER BY pi.first_seen_at ASC, pi.rowid ASC
    `).all(id) as { issue_id: string; repository: string; number: number; updated_at: string }[];
    return rows.map(row => ({
      id: row.issue_id,
      repository: row.repository,
      number: row.number,
      updatedAt: row.updated_at,
    }));
  }

  project(projectId: string): ProjectState | null {
    if (!this.db.isAvailable()) return null;
    const id = idSchema.parse(projectId);
    const projectRaw = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
    if (!projectRaw) return null;
    const project = projectRowSchema.parse(projectRaw);
    const coordinatorTaskId = this.actors.coordinatorIdForProject(id);
    if (!coordinatorTaskId) return null;
    const members = this.actors.projectMembers(id);
    const issues = this.db.prepare(
      "SELECT * FROM project_issues WHERE project_id = ? AND match_status = 'tracked' ORDER BY first_seen_at ASC, rowid ASC",
    ).all(id).map(raw => hydrateIssue(issueRowSchema.parse(raw)));
    const comments = this.db.prepare(
      'SELECT * FROM project_comments WHERE project_id = ? ORDER BY observed_at ASC, rowid ASC',
    ).all(id).map(raw => hydrateComment(commentRowSchema.parse(raw)));
    const records = this.db.prepare(
      'SELECT * FROM project_records WHERE project_id = ? ORDER BY version ASC',
    ).all(id).map(raw => hydrateRecord(recordRowSchema.parse(raw)));
    return projectStateSchema.parse({
      id: project.id,
      name: project.name,
      directory: project.canonical_directory,
      coordinatorTaskId,
      members,
      issues,
      comments,
      records,
      version: records.length,
    });
  }

  membership(actorId: string): { projectId: string; role: 'coordinator' | 'worker' } | null {
    const member = this.actors.membership(idSchema.parse(actorId));
    return member ? { projectId: member.projectId, role: member.role } : null;
  }

  recordFilteredIssue(projectId: string, source: Source, reason: string): void {
    const parsed = sourceSchema.parse(source);
    const existingRaw = this.db.prepare('SELECT * FROM project_issues WHERE project_id = ? AND issue_id = ?')
      .get(projectId, parsed.id);
    if (existingRaw) {
      const existing = issueRowSchema.parse(existingRaw);
      if (existing.match_status === 'tracked') return;
    }
    const now = Date.now();
    const hash = issueFingerprint(parsed);
    this.db.prepare(`
      INSERT INTO project_issues (
        project_id, issue_id, repository, repository_norm, number, url, title, body,
        state, assignees_json, labels_json, native_type, updated_at, is_pull_request,
        match_status, match_reason, content_hash, revision_seq, first_seen_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'filtered', ?, ?, 0, ?, ?)
      ON CONFLICT(project_id, issue_id) DO UPDATE SET
        url = excluded.url,
        title = excluded.title,
        body = excluded.body,
        state = excluded.state,
        assignees_json = excluded.assignees_json,
        labels_json = excluded.labels_json,
        native_type = excluded.native_type,
        updated_at = excluded.updated_at,
        is_pull_request = excluded.is_pull_request,
        match_reason = excluded.match_reason,
        content_hash = excluded.content_hash,
        last_seen_at = excluded.last_seen_at
      WHERE project_issues.match_status = 'filtered'
    `).run(
      projectId, parsed.id, parsed.repository, parsed.repository.toLowerCase(), parsed.number,
      parsed.url, parsed.title, parsed.body, parsed.state,
      JSON.stringify(parsed.assignees), JSON.stringify(parsed.labels),
      parsed.nativeType, parsed.updatedAt, parsed.isPullRequest ? 1 : 0,
      reason, hash, now, now,
    );
  }

  issue(projectId: string, source: Source, matchReason = `project:${projectId}`): { changed: boolean; eventId: string } {
    const incoming = ledgerSourceSchema.parse(source);
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
      throw new Error(`Unknown project ${projectId}`);
    }
    const existingRaw = this.db.prepare('SELECT * FROM project_issues WHERE project_id = ? AND issue_id = ?')
      .get(projectId, incoming.id);
    const current = existingRaw ? issueRowSchema.parse(existingRaw) : null;
    if (current && (current.repository !== incoming.repository || current.number !== incoming.number)) {
      throw new Error('Project issue identity cannot change');
    }
    const incomingHash = issueFingerprint(incoming);
    const legacyPr123Hash = legacyPr123IssueFingerprint(incoming);
    const revisions = this.db.prepare(
      "SELECT * FROM github_revisions WHERE project_id = ? AND object_kind = 'issue' AND object_id = ? ORDER BY revision_seq ASC",
    ).all(projectId, incoming.id).map(raw => revisionRowSchema.parse(raw));
    const observed = revisions.find(rev => {
      const snap = ledgerSourceSchema.parse(JSON.parse(rev.snapshot_json));
      return snap.updatedAt === incoming.updatedAt
        && (rev.content_hash === incomingHash || rev.content_hash === legacyPr123Hash);
    });
    if (current && current.match_status === 'tracked' && older(incoming.updatedAt, current.updated_at)) {
      const latest = revisions.at(-1);
      if (!observed && !latest) throw new Error('Missing project issue revision');
      return { changed: false, eventId: observed?.event_id ?? latest!.event_id };
    }
    const wasTracked = current?.match_status === 'tracked';
    const matchesExistingHash = wasTracked
      && (current.content_hash === incomingHash || current.content_hash === legacyPr123Hash);
    const changed = !matchesExistingHash;
    const now = Date.now();
    const nextSeq = changed ? (current?.revision_seq ?? 0) + 1 : current!.revision_seq;
    const eventId = changed
      ? `project-issue:${digest([projectId, incoming.id, nextSeq, incomingHash])}`
      : revisions.at(-1)!.event_id;

    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO project_issues (
          project_id, issue_id, repository, repository_norm, number, url, title, body,
          state, assignees_json, labels_json, native_type, updated_at, is_pull_request,
          match_status, match_reason, content_hash, revision_seq, first_seen_at, last_seen_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'tracked', ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, issue_id) DO UPDATE SET
          url = excluded.url,
          title = excluded.title,
          body = excluded.body,
          state = excluded.state,
          assignees_json = excluded.assignees_json,
          labels_json = excluded.labels_json,
          native_type = excluded.native_type,
          updated_at = excluded.updated_at,
          is_pull_request = excluded.is_pull_request,
          match_status = 'tracked',
          match_reason = excluded.match_reason,
          content_hash = excluded.content_hash,
          revision_seq = excluded.revision_seq,
          last_seen_at = excluded.last_seen_at
      `).run(
        projectId, incoming.id, incoming.repository, incoming.repository.toLowerCase(), incoming.number,
        incoming.url, incoming.title, incoming.body, incoming.state,
        JSON.stringify(incoming.assignees), JSON.stringify(incoming.labels),
        incoming.nativeType, incoming.updatedAt, incoming.isPullRequest ? 1 : 0,
        matchReason, incomingHash, nextSeq, now, now,
      );
      if (changed) {
        this.db.prepare(`
          INSERT INTO github_revisions (
            event_id, project_id, object_kind, object_id, revision_seq, content_hash, snapshot_json, observed_at
          ) VALUES (?, ?, 'issue', ?, ?, ?, ?, ?)
        `).run(eventId, projectId, incoming.id, nextSeq, incomingHash, JSON.stringify(incoming), now);
      }
    });
    return { changed, eventId };
  }

  comment(projectId: string, comment: SourceComment): { changed: boolean; eventId: string } {
    const incoming = ledgerCommentSchema.parse(comment);
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id = ?').get(projectId)) {
      throw new Error(`Unknown project ${projectId}`);
    }
    const existingRaw = this.db.prepare('SELECT * FROM project_comments WHERE project_id = ? AND comment_id = ?')
      .get(projectId, incoming.id);
    const current = existingRaw ? commentRowSchema.parse(existingRaw) : null;
    if (current && (current.issue_id !== incoming.sourceId || current.author !== incoming.author || current.created_at !== incoming.createdAt)) {
      throw new Error('Project comment identity cannot change');
    }
    const incomingHash = commentFingerprint(incoming);
    const revisions = this.db.prepare(
      "SELECT * FROM github_revisions WHERE project_id = ? AND object_kind = 'comment' AND object_id = ? ORDER BY revision_seq ASC",
    ).all(projectId, incoming.id).map(raw => revisionRowSchema.parse(raw));
    const observed = revisions.find(rev => {
      const snap = ledgerCommentSchema.parse(JSON.parse(rev.snapshot_json));
      return snap.updatedAt === incoming.updatedAt && rev.content_hash === incomingHash;
    });
    if (current && older(incoming.updatedAt, current.updated_at)) {
      const latest = revisions.at(-1);
      if (!observed && !latest) throw new Error('Missing project comment revision');
      return { changed: false, eventId: observed?.event_id ?? latest!.event_id };
    }
    const changed = !current || current.content_hash !== incomingHash;
    const now = Date.now();
    const nextSeq = changed ? (current?.revision_seq ?? 0) + 1 : current.revision_seq;
    const eventId = changed
      ? `project-comment:${digest([projectId, incoming.id, nextSeq, incomingHash])}`
      : revisions.at(-1)!.event_id;

    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO project_comments (
          project_id, comment_id, issue_id, url, author, body, created_at, updated_at, content_hash, revision_seq, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, comment_id) DO UPDATE SET
          url = excluded.url,
          body = excluded.body,
          updated_at = excluded.updated_at,
          content_hash = excluded.content_hash,
          revision_seq = excluded.revision_seq,
          observed_at = excluded.observed_at
      `).run(
        projectId, incoming.id, incoming.sourceId, incoming.url, incoming.author, incoming.body,
        incoming.createdAt, incoming.updatedAt, incomingHash, nextSeq, now,
      );
      if (changed) {
        this.db.prepare(`
          INSERT INTO github_revisions (
            event_id, project_id, object_kind, object_id, revision_seq, content_hash, snapshot_json, observed_at
          ) VALUES (?, ?, 'comment', ?, ?, ?, ?, ?)
        `).run(eventId, projectId, incoming.id, nextSeq, incomingHash, JSON.stringify(incoming), now);
      }
    });
    return { changed, eventId };
  }

  revisions(projectId: string, objectKind: 'issue' | 'comment') {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare(
      'SELECT * FROM github_revisions WHERE project_id = ? AND object_kind = ? ORDER BY observed_at ASC, rowid ASC',
    ).all(projectId, objectKind).map(raw => {
      const row = revisionRowSchema.parse(raw);
      return {
        eventId: row.event_id,
        objectId: row.object_id,
        revisionSeq: row.revision_seq,
        snapshot: JSON.parse(row.snapshot_json),
      };
    });
  }

  sources(): { source: Source; reason: string }[] {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare('SELECT * FROM project_issues ORDER BY first_seen_at ASC, rowid ASC')
      .all()
      .map(raw => {
        const row = issueRowSchema.parse(raw);
        return { source: hydrateIssue(row), reason: row.match_reason };
      });
  }

  private requireMember(projectId: string, actorId: string): { projectId: string; role: 'coordinator' | 'worker' } {
    idSchema.parse(projectId);
    const member = this.membership(actorId);
    if (!member || member.projectId !== projectId) throw new Error('Task does not belong to this project');
    return member;
  }

  upsertProjectNote(projectId: string, input: UpsertProjectNoteInput): ProjectRecord {
    const requestId = idSchema.parse(input.requestId);
    const authorTaskId = idSchema.parse(input.authorTaskId);
    const key = idSchema.parse(input.key);
    const kind = projectNoteKindSchema.parse(input.kind);
    const scope = recordScopeSchema.parse(input.scope);
    const text = textSchema.parse(input.text);
    const member = this.requireMember(projectId, authorTaskId);
    if (scope.kind === 'task') this.requireMember(projectId, scope.taskId);
    if (member.role !== 'coordinator' && (scope.kind !== 'task' || scope.taskId !== authorTaskId)) {
      throw new Error('Only the coordinator can publish project or coordinator rules/notes');
    }

    return this.db.transaction(() => {
      const existingRaw = this.db.prepare(
        'SELECT * FROM project_records WHERE project_id = ? AND author_actor_id = ? AND request_id = ?',
      ).get(projectId, authorTaskId, requestId);
      if (existingRaw) {
        const existing = hydrateRecord(recordRowSchema.parse(existingRaw));
        if (
          existing.key !== key
          || existing.kind !== kind
          || existing.status !== 'active'
          || existing.text !== text
          || !isDeepStrictEqual(existing.scope, scope)
        ) {
          throw new Error('Project record request conflicts with existing history');
        }
        return existing;
      }

      const currentVersion = Number(
        (this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM project_records WHERE project_id = ?').get(projectId) as { v: number }).v,
      );
      const nextVersion = currentVersion + 1;
      const now = input.now ?? Date.now();
      this.db.prepare(`
        INSERT INTO project_records (
          project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id,
          record_key, kind, status, text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)
      `).run(
        projectId,
        nextVersion,
        requestId,
        authorTaskId,
        scope.kind,
        scope.kind === 'task' ? scope.taskId : null,
        key,
        kind,
        text,
        now,
      );
      const insertedRaw = this.db.prepare('SELECT * FROM project_records WHERE project_id = ? AND version = ?').get(projectId, nextVersion);
      return hydrateRecord(recordRowSchema.parse(insertedRaw));
    });
  }

  archiveProjectNote(projectId: string, input: ArchiveProjectNoteInput): ProjectRecord {
    const requestId = idSchema.parse(input.requestId);
    const authorTaskId = idSchema.parse(input.authorTaskId);
    const key = idSchema.parse(input.key);
    const scope = recordScopeSchema.parse(input.scope);
    const reason = input.reason?.trim() || undefined;
    const member = this.requireMember(projectId, authorTaskId);
    if (scope.kind === 'task') this.requireMember(projectId, scope.taskId);
    if (member.role !== 'coordinator' && (scope.kind !== 'task' || scope.taskId !== authorTaskId)) {
      throw new Error('Only the coordinator can archive project or coordinator rules/notes');
    }

    return this.db.transaction(() => {
      const existingRaw = this.db.prepare(
        'SELECT * FROM project_records WHERE project_id = ? AND author_actor_id = ? AND request_id = ?',
      ).get(projectId, authorTaskId, requestId);
      if (existingRaw) {
        const existing = hydrateRecord(recordRowSchema.parse(existingRaw));
        const reasonMatches = reason === undefined || existing.text.includes(`[归档原因] ${reason}`);
        if (
          existing.key !== key
          || existing.status !== 'archived'
          || !isDeepStrictEqual(existing.scope, scope)
          || !reasonMatches
        ) {
          throw new Error('Project archive request conflicts with existing history');
        }
        return existing;
      }

      const scopeActorId = scope.kind === 'task' ? scope.taskId : null;
      const latestRaw = this.db.prepare(`
        SELECT *
        FROM project_records
        WHERE project_id = ?
          AND scope_kind = ?
          AND scope_actor_id IS ?
          AND record_key = ?
        ORDER BY version DESC
        LIMIT 1
      `).get(projectId, scope.kind, scopeActorId, key);
      if (!latestRaw) {
        throw new Error(`Project rule/note "${key}" does not exist in scope "${scope.kind}"`);
      }
      const latest = hydrateRecord(recordRowSchema.parse(latestRaw));
      if (latest.status === 'archived') {
        throw new Error(`Project rule/note "${key}" is already archived`);
      }

      const archivedText = reason
        ? `${latest.text}\n\n[归档原因] ${reason}`.slice(0, 131_072)
        : latest.text;
      const currentVersion = Number(
        (this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM project_records WHERE project_id = ?').get(projectId) as { v: number }).v,
      );
      const nextVersion = currentVersion + 1;
      const now = input.now ?? Date.now();
      this.db.prepare(`
        INSERT INTO project_records (
          project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id,
          record_key, kind, status, text, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'archived', ?, ?)
      `).run(
        projectId,
        nextVersion,
        requestId,
        authorTaskId,
        scope.kind,
        scopeActorId,
        key,
        latest.kind,
        archivedText,
        now,
      );
      const insertedRaw = this.db.prepare('SELECT * FROM project_records WHERE project_id = ? AND version = ?').get(projectId, nextVersion);
      return hydrateRecord(recordRowSchema.parse(insertedRaw));
    });
  }

  listCurrentNotes(projectId: string, filter?: ListCurrentNotesFilter): ProjectRecord[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const clauses: string[] = [];
    const params: (string | number)[] = [id];

    if (filter?.kind !== undefined) {
      clauses.push('r.kind = ?');
      params.push(filter.kind);
    }
    if (filter?.status !== undefined) {
      clauses.push('r.status = ?');
      params.push(filter.status);
    }
    if (filter?.scopeKind !== undefined) {
      clauses.push('r.scope_kind = ?');
      params.push(filter.scopeKind);
    }
    if (filter?.scopeTaskId !== undefined) {
      clauses.push('r.scope_actor_id = ?');
      params.push(filter.scopeTaskId);
    }
    if (filter?.query?.trim()) {
      const pattern = `%${escapeLikePattern(filter.query.trim().toLowerCase())}%`;
      clauses.push("(LOWER(r.record_key) LIKE ? ESCAPE '\\' OR LOWER(r.text) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    const whereExtra = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.prepare(`
      SELECT r.*
      FROM project_records r
      INNER JOIN (
        SELECT project_id, scope_kind, COALESCE(scope_actor_id, '') AS scope_actor_norm, record_key, MAX(version) AS max_ver
        FROM project_records
        WHERE project_id = ?
        GROUP BY project_id, scope_kind, COALESCE(scope_actor_id, ''), record_key
      ) latest
        ON latest.project_id = r.project_id
       AND latest.max_ver = r.version
      ${whereExtra}
      ORDER BY r.version DESC
    `).all(...params);
    return rows.map(raw => hydrateRecord(recordRowSchema.parse(raw)));
  }

  receipt(projectId: string, callerActorId: string, requestId: string): ActionReceipt | null {
    this.requireMember(projectId, callerActorId);
    const raw = this.db.prepare(
      'SELECT * FROM action_receipts WHERE project_id = ? AND caller_actor_id = ? AND request_id = ?',
    ).get(projectId, callerActorId, idSchema.parse(requestId));
    if (!raw) return null;
    const row = receiptRowSchema.parse(raw);
    return {
      fingerprint: row.fingerprint,
      status: row.status,
      value: row.result_json !== null ? JSON.parse(row.result_json) : null,
    };
  }

  recordIntent(
    projectId: string,
    callerActorId: string,
    requestId: string,
    toolName: HostToolName,
    actionName: string | null,
    fingerprint: string,
  ): void {
    this.requireMember(projectId, callerActorId);
    const existing = this.receipt(projectId, callerActorId, requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('Project request ID already has different content');
      return;
    }
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO action_receipts (
        project_id, caller_actor_id, request_id, tool_name, action_name,
        fingerprint, status, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'intent', NULL, ?, ?)
    `).run(projectId, callerActorId, requestId, toolName, actionName, fingerprint, now, now);
  }

  saveReceipt(
    projectId: string,
    callerActorId: string,
    requestId: string,
    fingerprint: string,
    value: unknown,
    toolName: HostToolName,
    actionName: string | null = null,
  ): void {
    this.requireMember(projectId, callerActorId);
    const serialized = JSON.stringify(value);
    const parsedValue = JSON.parse(serialized);
    const existing = this.receipt(projectId, callerActorId, requestId);
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('Project request conflicts with an existing receipt');
      if (existing.status === 'committed') {
        if (!isDeepStrictEqual(existing.value, parsedValue)) throw new Error('Project request conflicts with an existing receipt');
        return;
      }
      this.db.prepare(`
        UPDATE action_receipts
        SET status = 'committed', result_json = ?, updated_at = ?
        WHERE project_id = ? AND caller_actor_id = ? AND request_id = ?
      `).run(serialized, Date.now(), projectId, callerActorId, requestId);
      return;
    }
    const now = Date.now();
    this.db.prepare(`
      INSERT INTO action_receipts (
        project_id, caller_actor_id, request_id, tool_name, action_name,
        fingerprint, status, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?)
    `).run(projectId, callerActorId, requestId, toolName, actionName, fingerprint, serialized, now, now);
  }

  private parseBusinessEventRow(raw: unknown): BusinessTaskChange {
    const ev = businessEventRowSchema.parse(raw);
    return businessChangeSchema.parse({
      version: ev.version,
      kind: ev.event_kind,
      workerTaskId: ev.worker_actor_id,
      declaredStatus: ev.declared_status,
      closureOutcome: ev.closure_outcome,
      summary: ev.summary,
      requestId: ev.request_id,
      payload: parseJsonObject(ev.payload_json),
      authorTaskId: ev.author_actor_id,
      at: ev.at,
    });
  }

  private parseBusinessDependencyRow(raw: unknown): BusinessTaskDependency {
    const dep = businessTaskDependencyRowSchema.parse(raw);
    return {
      dependsOnTaskId: businessTaskIdSchema.parse(dep.depends_on_task_id),
      createdAt: dep.created_at,
      satisfiedAt: dep.satisfied_at,
    };
  }

  private hydrateBusinessTask(
    row: z.infer<typeof businessTaskRowSchema>,
    prefetched?: {
      events?: BusinessTaskChange[];
      issueIds?: string[];
      watches?: ExternalWatchView[];
      dependencies?: BusinessTaskDependency[];
    },
  ): BusinessTask {
    const events = prefetched?.events ?? this.db.prepare(
      'SELECT * FROM business_task_events WHERE business_task_id = ? ORDER BY version ASC',
    ).all(row.id).map(raw => this.parseBusinessEventRow(raw));

    const issueIds = prefetched?.issueIds ?? (this.db.prepare(
      'SELECT issue_id FROM business_task_issues WHERE business_task_id = ? ORDER BY created_at ASC, issue_id ASC',
    ).all(row.id) as Array<{ issue_id: string }>).map(item => item.issue_id);

    const watches = prefetched?.watches ?? this.db.prepare(`
      SELECT
        btw.business_task_id,
        btw.repository,
        pwt.repository AS target_repository,
        btw.number,
        pwt.kind,
        pwt.sync_status,
        pwt.remote_state,
        pwt.url,
        pwt.title,
        pwt.assignees_json,
        pwt.labels_json,
        pwt.updated_at,
        pwt.merged_at,
        pwt.last_synced_at,
        pwt.last_error,
        btw.created_at
      FROM business_task_watches btw
      LEFT JOIN project_watch_targets pwt
        ON pwt.project_id = btw.project_id
       AND pwt.repository_norm = btw.repository_norm
       AND pwt.number = btw.number
      WHERE btw.business_task_id = ?
        AND ${NON_SELF_TRACKED_WATCH_SQL}
      ORDER BY btw.created_at ASC, btw.repository_norm ASC, btw.number ASC
    `).all(row.id).map(raw => hydrateBusinessTaskWatchView(businessTaskWatchJoinRowSchema.parse(raw)));

    const dependencies = prefetched?.dependencies ?? this.db.prepare(
      'SELECT * FROM business_task_dependencies WHERE business_task_id = ? ORDER BY created_at ASC, depends_on_task_id ASC',
    ).all(row.id).map(raw => this.parseBusinessDependencyRow(raw));

    const workerTaskIds = uniqueStrings(
      events.flatMap(ev => ev.kind === 'assigned' && ev.workerTaskId ? [ev.workerTaskId] : []),
    );
    const deliverables = z.array(deliverableSchema).parse(JSON.parse(row.deliverables_json));

    return businessTaskSchema.parse({
      id: row.id,
      projectId: row.project_id,
      coordinatorTaskId: row.coordinator_actor_id,
      title: row.title,
      goal: row.goal,
      source: businessSourceSchema.parse(JSON.parse(row.source_json)),
      declaredStatus: row.declared_status,
      waitingCategory: row.waiting_category,
      waitingSummary: row.waiting_summary,
      statusNote: row.status_note,
      closureOutcome: row.closure_outcome,
      summary: row.summary,
      deliverables,
      issueIds,
      watches,
      dependencies,
      workerTaskIds,
      statusUpdatedAt: row.status_updated_at,
      statusAuthorTaskId: row.status_author_actor_id,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      history: events,
    });
  }

  private hydrateBusinessTasksBatch(taskRows: readonly z.infer<typeof businessTaskRowSchema>[]): BusinessTask[] {
    if (!taskRows.length) return [];
    const ids = taskRows.map(row => row.id);
    const placeholders = ids.map(() => '?').join(', ');

    const eventRows = this.db.prepare(
      `SELECT * FROM business_task_events WHERE business_task_id IN (${placeholders}) ORDER BY business_task_id ASC, version ASC`,
    ).all(...ids) as Array<{ business_task_id: string }>;
    const eventsByTask = new Map<string, BusinessTaskChange[]>();
    for (const raw of eventRows) {
      const parsed = this.parseBusinessEventRow(raw);
      const list = eventsByTask.get(raw.business_task_id);
      if (list) list.push(parsed);
      else eventsByTask.set(raw.business_task_id, [parsed]);
    }

    const issueRows = this.db.prepare(
      `SELECT business_task_id, issue_id FROM business_task_issues WHERE business_task_id IN (${placeholders}) ORDER BY business_task_id ASC, created_at ASC, issue_id ASC`,
    ).all(...ids) as Array<{ business_task_id: string; issue_id: string }>;
    const issuesByTask = new Map<string, string[]>();
    for (const row of issueRows) {
      const list = issuesByTask.get(row.business_task_id);
      if (list) list.push(row.issue_id);
      else issuesByTask.set(row.business_task_id, [row.issue_id]);
    }

    const watchRows = this.db.prepare(`
      SELECT
        btw.business_task_id,
        btw.repository,
        pwt.repository AS target_repository,
        btw.number,
        pwt.kind,
        pwt.sync_status,
        pwt.remote_state,
        pwt.url,
        pwt.title,
        pwt.assignees_json,
        pwt.labels_json,
        pwt.updated_at,
        pwt.merged_at,
        pwt.last_synced_at,
        pwt.last_error,
        btw.created_at
      FROM business_task_watches btw
      LEFT JOIN project_watch_targets pwt
        ON pwt.project_id = btw.project_id
       AND pwt.repository_norm = btw.repository_norm
       AND pwt.number = btw.number
      WHERE btw.business_task_id IN (${placeholders})
        AND ${NON_SELF_TRACKED_WATCH_SQL}
      ORDER BY btw.business_task_id ASC, btw.created_at ASC, btw.repository_norm ASC, btw.number ASC
    `).all(...ids) as Array<{ business_task_id: string }>;
    const watchesByTask = new Map<string, ExternalWatchView[]>();
    for (const raw of watchRows) {
      const parsed = hydrateBusinessTaskWatchView(businessTaskWatchJoinRowSchema.parse(raw));
      const list = watchesByTask.get(raw.business_task_id);
      if (list) list.push(parsed);
      else watchesByTask.set(raw.business_task_id, [parsed]);
    }

    const depRows = this.db.prepare(
      `SELECT * FROM business_task_dependencies WHERE business_task_id IN (${placeholders}) ORDER BY business_task_id ASC, created_at ASC, depends_on_task_id ASC`,
    ).all(...ids) as Array<{ business_task_id: string }>;
    const depsByTask = new Map<string, BusinessTaskDependency[]>();
    for (const raw of depRows) {
      const parsed = this.parseBusinessDependencyRow(raw);
      const list = depsByTask.get(raw.business_task_id);
      if (list) list.push(parsed);
      else depsByTask.set(raw.business_task_id, [parsed]);
    }

    return taskRows.map(row => this.hydrateBusinessTask(row, {
      events: eventsByTask.get(row.id) ?? [],
      issueIds: issuesByTask.get(row.id) ?? [],
      watches: watchesByTask.get(row.id) ?? [],
      dependencies: depsByTask.get(row.id) ?? [],
    }));
  }

  private ensureWatchTargetRow(projectId: string, ref: ParsedExternalWatchRef, now: number): void {
    const repositoryNorm = ref.repository.toLowerCase();
    const existingRaw = this.db.prepare(`
      SELECT sync_status, remote_state, revision_seq
      FROM project_watch_targets
      WHERE project_id = ? AND repository_norm = ? AND number = ?
    `).get(projectId, repositoryNorm, ref.number) as
      | { sync_status: WatchSyncStatus; remote_state: WatchRemoteState | null; revision_seq: number }
      | undefined;

    if (!existingRaw) {
      const kind: WatchTargetKind = ref.kindHint ?? 'unknown';
      const url = defaultWatchUrl(ref.repository, ref.number, kind);
      this.db.prepare(`
        INSERT INTO project_watch_targets (
          project_id, repository, repository_norm, number, github_node_id,
          kind, sync_status, remote_state, url, title,
          assignees_json, labels_json, updated_at, merged_at, content_hash,
          revision_seq, comments_hydrated, comments_since, last_synced_at, last_error,
          created_at, updated_local_at
        ) VALUES (?, ?, ?, ?, NULL, ?, 'pending', NULL, ?, '', '[]', '[]', NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, ?, ?)
      `).run(projectId, ref.repository, repositoryNorm, ref.number, kind, url, now, now);
      return;
    }

    if (existingRaw.sync_status === 'error') {
      const nextStatus: WatchSyncStatus = existingRaw.revision_seq === 0 ? 'pending' : 'active';
      this.db.prepare(`
        UPDATE project_watch_targets
        SET sync_status = ?, last_synced_at = NULL, last_error = NULL, updated_local_at = ?
        WHERE project_id = ? AND repository_norm = ? AND number = ?
      `).run(nextStatus, now, projectId, repositoryNorm, ref.number);
      return;
    }

    if (existingRaw.sync_status === 'terminal' && existingRaw.remote_state === 'closed') {
      this.db.prepare(`
        UPDATE project_watch_targets
        SET sync_status = 'active', updated_local_at = ?
        WHERE project_id = ? AND repository_norm = ? AND number = ?
      `).run(now, projectId, repositoryNorm, ref.number);
    }
  }

  private trackedIssueWatchKeys(projectId: string, issueIds: readonly string[]): Set<string> {
    if (!issueIds.length) return new Set();
    const placeholders = issueIds.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT repository_norm, number
      FROM project_issues
      WHERE project_id = ?
        AND match_status = 'tracked'
        AND issue_id IN (${placeholders})
    `).all(projectId, ...issueIds) as Array<{ repository_norm: string; number: number }>;
    return new Set(rows.map(row => `${row.repository_norm}#${row.number}`));
  }

  private pruneSelfLinkedTrackedWatches(businessTaskId: string): boolean {
    const result = this.db.prepare(`
      DELETE FROM business_task_watches
      WHERE business_task_id = ?
        AND EXISTS (
          SELECT 1
          FROM business_task_issues bti
          JOIN project_issues pi
            ON pi.project_id = bti.project_id
           AND pi.issue_id = bti.issue_id
          WHERE bti.project_id = business_task_watches.project_id
            AND bti.business_task_id = business_task_watches.business_task_id
            AND pi.match_status = 'tracked'
            AND pi.repository_norm = business_task_watches.repository_norm
            AND pi.number = business_task_watches.number
        )
    `).run(businessTaskId);
    return Number(result.changes ?? 0) > 0;
  }

  private assertIssuesExist(projectId: string, issueIds: readonly string[]): void {
    if (!issueIds.length) return;
    const stmt = this.db.prepare('SELECT 1 FROM project_issues WHERE project_id = ? AND issue_id = ? LIMIT 1');
    for (const issueId of issueIds) {
      if (stmt.get(projectId, issueId) === undefined) {
        throw new Error(`Tracked project issue "${issueId}" does not exist in project "${projectId}"`);
      }
    }
  }

  private assertDependenciesValid(
    projectId: string,
    businessTaskId: BusinessTask['id'] | null,
    waitForTaskIds: readonly BusinessTask['id'][],
  ): void {
    if (!waitForTaskIds.length) return;
    const targetStmt = this.db.prepare(
      'SELECT id, declared_status FROM business_tasks WHERE project_id = ? AND id = ?',
    );
    for (const depId of waitForTaskIds) {
      if (businessTaskId !== null && depId === businessTaskId) {
        throw new Error('A business task cannot wait on itself');
      }
      const target = targetStmt.get(projectId, depId) as
        | { id: string; declared_status: BusinessTaskDeclaredStatus }
        | undefined;
      if (!target) {
        throw new Error(`Dependency business task "${depId}" does not exist in project "${projectId}"`);
      }
      if (target.declared_status === 'closed') {
        throw new Error(`Dependency business task "${depId}" is already closed`);
      }
    }

    if (businessTaskId === null) return;

    const outgoingStmt = this.db.prepare(
      'SELECT depends_on_task_id FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL',
    );
    const visited = new Set<string>();
    const queue: string[] = [...waitForTaskIds];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (current === businessTaskId) {
        throw new Error('Circular wait dependency detected between business tasks');
      }
      if (visited.has(current)) continue;
      visited.add(current);
      const nextRows = outgoingStmt.all(current) as Array<{ depends_on_task_id: string }>;
      for (const next of nextRows) {
        if (next.depends_on_task_id === businessTaskId) {
          throw new Error('Circular wait dependency detected between business tasks');
        }
        if (!visited.has(next.depends_on_task_id)) {
          queue.push(next.depends_on_task_id);
        }
      }
    }
  }

  listBusinessTasks(projectId: string, filter?: ListBusinessTasksFilter): BusinessTask[] {
    if (!this.db.isAvailable()) return [];
    const conditions = ['project_id = ?'];
    const params: (string | number)[] = [idSchema.parse(projectId)];

    if (filter?.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      conditions.push(`declared_status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter?.closureOutcome !== undefined) {
      conditions.push('closure_outcome = ?');
      params.push(filter.closureOutcome);
    }
    if (filter?.closedAfter !== undefined) {
      conditions.push("declared_status = 'closed' AND status_updated_at >= ?");
      params.push(filter.closedAfter);
    }
    if (filter?.query?.trim()) {
      const pattern = `%${escapeLikePattern(filter.query.trim().toLowerCase())}%`;
      conditions.push(
        "(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(goal) LIKE ? ESCAPE '\\' OR LOWER(summary) LIKE ? ESCAPE '\\' OR LOWER(waiting_summary) LIKE ? ESCAPE '\\' OR LOWER(status_note) LIKE ? ESCAPE '\\')",
      );
      params.push(pattern, pattern, pattern, pattern, pattern);
    }

    const orderBy = filter?.orderBy === 'updated_desc'
      ? 'ORDER BY updated_at DESC, id ASC'
      : filter?.orderBy === 'closed_desc'
        ? 'ORDER BY status_updated_at DESC, updated_at DESC, id ASC'
        : 'ORDER BY created_at ASC, rowid ASC';

    const taskRows = this.db.prepare(
      `SELECT * FROM business_tasks WHERE ${conditions.join(' AND ')} ${orderBy}`,
    ).all(...params).map(raw => businessTaskRowSchema.parse(raw));

    return this.hydrateBusinessTasksBatch(taskRows);
  }

  listAllBusinessTasksByProject(): Map<string, BusinessTask[]> {
    const grouped = new Map<string, BusinessTask[]>();
    if (!this.db.isAvailable()) return grouped;
    const taskRows = this.db.prepare('SELECT * FROM business_tasks ORDER BY created_at ASC, rowid ASC')
      .all()
      .map(raw => businessTaskRowSchema.parse(raw));
    const hydrated = this.hydrateBusinessTasksBatch(taskRows);
    for (const task of hydrated) {
      const list = grouped.get(task.projectId);
      if (list) list.push(task);
      else grouped.set(task.projectId, [task]);
    }
    return grouped;
  }

  listRecentlyClosedBusinessTasks(projectId: string, sinceMs: number, limit = 10): BusinessTask[] {
    if (!this.db.isAvailable() || limit <= 0) return [];
    const taskRows = this.db.prepare(`
      SELECT *
      FROM business_tasks
      WHERE project_id = ?
        AND declared_status = 'closed'
        AND status_updated_at >= ?
      ORDER BY status_updated_at DESC, updated_at DESC, id ASC
      LIMIT ?
    `).all(idSchema.parse(projectId), sinceMs, limit).map(raw => businessTaskRowSchema.parse(raw));
    return this.hydrateBusinessTasksBatch(taskRows);
  }

  listRecentlyResolvedDependencies(projectId: string, sinceMs: number, limit = 10): RecentlyResolvedDependency[] {
    if (!this.db.isAvailable() || limit <= 0) return [];
    const rows = this.db.prepare(`
      SELECT e.business_task_id, b.title AS business_task_title, e.summary, e.at, e.payload_json
      FROM business_task_events e
      JOIN business_tasks b ON b.id = e.business_task_id
      WHERE b.project_id = ?
        AND e.event_kind = 'dependency_resolved'
        AND e.at >= ?
      ORDER BY e.at DESC, e.version DESC
      LIMIT ?
    `).all(idSchema.parse(projectId), sinceMs, limit) as Array<{
      business_task_id: string;
      business_task_title: string;
      summary: string | null;
      at: number;
      payload_json: string;
    }>;
    return rows.map(row => ({
      businessTaskId: businessTaskIdSchema.parse(row.business_task_id),
      businessTaskTitle: row.business_task_title,
      summary: row.summary,
      at: row.at,
      payload: parseJsonObject(row.payload_json),
    }));
  }

  getBusinessTask(projectId: string, businessTaskId: BusinessTask['id']): BusinessTask {
    const raw = this.db.prepare('SELECT * FROM business_tasks WHERE project_id = ? AND id = ?').get(projectId, businessTaskId);
    if (!raw) throw new Error('Business task is not owned by this project');
    return this.hydrateBusinessTask(businessTaskRowSchema.parse(raw));
  }

  findBusinessTask(businessTaskId: string): BusinessTask | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM business_tasks WHERE id = ?').get(businessTaskId);
    return raw ? this.hydrateBusinessTask(businessTaskRowSchema.parse(raw)) : null;
  }

  createBusinessTask(input: CreateBusinessTaskInput): CreateBusinessTaskResult {
    const projectId = idSchema.parse(input.projectId);
    const coordinatorTaskId = idSchema.parse(input.coordinatorTaskId);
    const title = z.string().trim().min(1).max(200).parse(input.title);
    const goal = z.string().max(131_072).parse(input.goal ?? '');
    const status = businessTaskOpenStatusSchema.parse(input.status ?? 'open');
    const waitingCategory = input.waitingCategory !== undefined
      ? businessTaskWaitingCategorySchema.parse(input.waitingCategory)
      : null;
    const waitingSummary = input.waitingSummary !== undefined
      ? businessTaskWaitingSummaryInputSchema.parse(input.waitingSummary)
      : '';
    const statusNote = z.string().max(16_384).parse(input.statusNote ?? '');
    const summary = z.string().max(16_384).parse(input.summary ?? '');
    const deliverables = uniqueDeliverables(z.array(deliverableInputSchema).max(200).parse(input.deliverables ?? []));
    const source = businessSourceSchema.parse(input.source);
    const rawIssueIds = [...(input.issueIds ?? [])];
    if (source.kind === 'issue') rawIssueIds.push(source.issueId);
    const issueIds = uniqueStrings(z.array(idSchema).max(100).parse(rawIssueIds));
    const watchRefs = normalizeWatchRefList(input.watchRefs ?? []);
    const waitForTaskIds = uniqueStrings(
      z.array(businessTaskIdSchema).max(50).parse(input.waitForTaskIds ?? []),
    ) as BusinessTask['id'][];

    if (status !== 'waiting' && (waitingCategory !== null || waitingSummary.length > 0)) {
      throw new Error('waitingCategory and waitingSummary can only be set when business task status is "waiting"');
    }
    if (status === 'blocked' && statusNote.trim().length === 0) {
      throw new Error('statusNote is required when creating a business task with status "blocked"');
    }
    if (status === 'waiting') {
      if ((waitingCategory !== null) !== (waitingSummary.length > 0)) {
        throw new Error('waitingCategory and waitingSummary must be provided together');
      }
      if (waitingCategory === null && statusNote.trim().length === 0) {
        throw new Error('waitingCategory and waitingSummary are required when creating a business task with status "waiting"');
      }
    }
    if (waitForTaskIds.length > 0 && status !== 'waiting') {
      throw new Error('waitForTaskIds can only be set when business task status is "waiting"');
    }

    return this.db.transaction(() => {
      this.assertIssuesExist(projectId, issueIds);
      this.assertDependenciesValid(projectId, null, waitForTaskIds);

      const existingTasksForIssues: ExistingTasksForIssue[] = [];
      if (issueIds.length > 0) {
        const existingIssueTasksStmt = this.db.prepare(`
          SELECT bt.id, bt.title, bt.declared_status
          FROM business_task_issues bti
          JOIN business_tasks bt ON bt.id = bti.business_task_id
          WHERE bti.project_id = ?
            AND bti.issue_id = ?
            AND bt.declared_status != 'closed'
          ORDER BY bt.updated_at DESC, bt.id ASC
        `);
        for (const issueId of issueIds) {
          const rows = existingIssueTasksStmt.all(projectId, issueId) as Array<{
            id: string;
            title: string;
            declared_status: BusinessTaskOpenStatus;
          }>;
          if (rows.length > 0) {
            existingTasksForIssues.push({
              issueId,
              tasks: rows.map(row => ({
                id: businessTaskIdSchema.parse(row.id),
                title: row.title,
                declaredStatus: row.declared_status,
              })),
            });
          }
        }
      }

      const now = input.now ?? Date.now();
      const id = businessTaskIdSchema.parse(`business:${randomUUID()}`);
      const effectiveStatusNote = status === 'open' ? '' : statusNote;
      const effectiveWaitingCategory = status === 'waiting' ? waitingCategory : null;
      const effectiveWaitingSummary = status === 'waiting' ? waitingSummary : '';

      this.db.prepare(`
        INSERT INTO business_tasks (
          id, project_id, coordinator_actor_id, title, goal, source_kind, source_json,
          declared_status, waiting_category, waiting_summary, status_note, closure_outcome, summary, deliverables_json,
          status_updated_at, status_author_actor_id, version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        id,
        projectId,
        coordinatorTaskId,
        title,
        goal,
        source.kind,
        JSON.stringify(source),
        status,
        effectiveWaitingCategory,
        effectiveWaitingSummary,
        effectiveStatusNote,
        summary,
        JSON.stringify(deliverables),
        now,
        coordinatorTaskId,
        now,
        now,
      );

      if (issueIds.length > 0) {
        const insertIssue = this.db.prepare(
          'INSERT INTO business_task_issues (project_id, business_task_id, issue_id, created_at) VALUES (?, ?, ?, ?)',
        );
        for (const issueId of issueIds) {
          insertIssue.run(projectId, id, issueId, now);
        }
      }

      const selfTrackedWatchKeys = this.trackedIssueWatchKeys(projectId, issueIds);
      const effectiveWatchRefs = watchRefs.filter(ref => !selfTrackedWatchKeys.has(externalWatchRefKey(ref)));

      if (effectiveWatchRefs.length > 0) {
        const insertWatch = this.db.prepare(`
          INSERT OR IGNORE INTO business_task_watches (
            project_id, business_task_id, repository, repository_norm, number, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const ref of effectiveWatchRefs) {
          this.ensureWatchTargetRow(projectId, ref, now);
          insertWatch.run(projectId, id, ref.repository, ref.repository.toLowerCase(), ref.number, now);
        }
      }

      if (waitForTaskIds.length > 0) {
        const insertDep = this.db.prepare(
          'INSERT INTO business_task_dependencies (business_task_id, depends_on_task_id, created_at, satisfied_at) VALUES (?, ?, ?, NULL)',
        );
        for (const depId of waitForTaskIds) {
          insertDep.run(id, depId, now);
        }
      }

      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id,
          declared_status, closure_outcome, summary, request_id, payload_json,
          author_actor_id, at
        ) VALUES (?, 1, 'created', NULL, ?, NULL, ?, ?, ?, ?, ?)
      `).run(
        id,
        status,
        summary || null,
        input.requestId ?? null,
        JSON.stringify({
          title,
          status,
          ...(effectiveWaitingCategory ? { waitingCategory: effectiveWaitingCategory } : {}),
          ...(effectiveWaitingSummary ? { waitingSummary: effectiveWaitingSummary } : {}),
          ...(effectiveStatusNote ? { statusNote: effectiveStatusNote } : {}),
          ...(issueIds.length ? { issueIds } : {}),
          ...(effectiveWatchRefs.length ? { watchRefs: effectiveWatchRefs.map(r => `${r.repository}#${r.number}`) } : {}),
          ...(waitForTaskIds.length ? { waitForTaskIds } : {}),
        }),
        coordinatorTaskId,
        now,
      );

      return {
        businessTask: this.getBusinessTask(projectId, id),
        existingTasksForIssues,
      };
    });
  }

  updateBusinessTask(input: UpdateBusinessTaskInput): BusinessTask {
    const projectId = idSchema.parse(input.projectId);
    const authorTaskId = idSchema.parse(input.authorTaskId);
    if (input.deliverables !== undefined && input.addDeliverables !== undefined) {
      throw new Error('Specify either deliverables or addDeliverables, not both');
    }
    if (input.issueIds !== undefined && input.addIssueIds !== undefined) {
      throw new Error('Specify either issueIds or addIssueIds, not both');
    }
    if (input.watchRefs !== undefined && (input.addWatchRefs !== undefined || input.removeWatchRefs !== undefined)) {
      throw new Error('Specify either watchRefs or addWatchRefs/removeWatchRefs, not both');
    }

    return this.db.transaction(() => {
      const task = this.getBusinessTask(projectId, input.businessTaskId);
      if (input.expectedVersion !== undefined && task.version !== input.expectedVersion) {
        throw new Error('Business task version conflict');
      }
      if (task.declaredStatus === 'closed') {
        throw new Error('Business task is closed; explicitly reopen it first');
      }

      const nextTitle = input.title !== undefined
        ? z.string().trim().min(1).max(200).parse(input.title)
        : task.title;
      const nextGoal = input.goal !== undefined
        ? z.string().max(131_072).parse(input.goal)
        : task.goal;
      const nextStatus: BusinessTaskOpenStatus = input.status !== undefined
        ? businessTaskOpenStatusSchema.parse(input.status)
        : task.declaredStatus;

      if (nextStatus !== 'waiting' && (input.waitingCategory !== undefined || input.waitingSummary !== undefined)) {
        throw new Error('waitingCategory and waitingSummary can only be set when effective status is "waiting"');
      }

      const nextWaitingCategory: BusinessTaskWaitingCategory | null = nextStatus !== 'waiting'
        ? null
        : input.waitingCategory !== undefined
          ? businessTaskWaitingCategorySchema.parse(input.waitingCategory)
          : task.waitingCategory;

      const nextWaitingSummary: string = nextStatus !== 'waiting'
        ? ''
        : input.waitingSummary !== undefined
          ? businessTaskWaitingSummaryInputSchema.parse(input.waitingSummary)
          : task.waitingSummary;

      let nextStatusNote: string;
      if (input.statusNote !== undefined) {
        nextStatusNote = z.string().max(16_384).parse(input.statusNote);
      } else if (nextStatus === 'open' && task.declaredStatus !== 'open') {
        nextStatusNote = '';
      } else {
        nextStatusNote = task.statusNote;
      }

      if (nextStatus === 'blocked' && nextStatusNote.trim().length === 0) {
        throw new Error('statusNote is required when business task status is "blocked"');
      }
      if (nextStatus === 'waiting') {
        const hasCategory = nextWaitingCategory !== null;
        const hasWaitingSummary = nextWaitingSummary.trim().length > 0;
        if (hasCategory !== hasWaitingSummary) {
          throw new Error('waitingCategory and waitingSummary must be provided together');
        }
        if (!hasCategory && nextStatusNote.trim().length === 0) {
          throw new Error('waitingCategory and waitingSummary are required when business task status is "waiting"');
        }
      }

      const nextSummary = input.summary !== undefined
        ? z.string().max(16_384).parse(input.summary)
        : task.summary;

      let nextDeliverables = task.deliverables;
      if (input.deliverables !== undefined) {
        nextDeliverables = uniqueDeliverables(z.array(deliverableInputSchema).max(200).parse(input.deliverables));
      } else if (input.addDeliverables !== undefined) {
        const added = z.array(deliverableInputSchema).max(200).parse(input.addDeliverables);
        nextDeliverables = uniqueDeliverables([...task.deliverables, ...added]);
        if (nextDeliverables.length > 200) {
          throw new Error('Deliverables limit (200) exceeded');
        }
      }

      let nextIssueIds: string[] | null = null;
      if (input.issueIds !== undefined) {
        nextIssueIds = uniqueStrings(z.array(idSchema).max(100).parse(input.issueIds));
      } else if (input.addIssueIds !== undefined) {
        const added = z.array(idSchema).max(100).parse(input.addIssueIds);
        nextIssueIds = uniqueStrings([...task.issueIds, ...added]);
      }

      if (nextIssueIds !== null) {
        this.assertIssuesExist(projectId, nextIssueIds);
      }

      let nextWatchRefs: ParsedExternalWatchRef[] | null = null;
      if (input.watchRefs !== undefined) {
        nextWatchRefs = normalizeWatchRefList(input.watchRefs);
      } else if (input.addWatchRefs !== undefined || input.removeWatchRefs !== undefined) {
        const removeSet = new Set(
          (input.removeWatchRefs ?? []).map(item => externalWatchRefKey(parseExternalWatchRefInput(item))),
        );
        const kept: ParsedExternalWatchRef[] = task.watches
          .filter(watch => !removeSet.has(externalWatchRefKey(watch)))
          .map(watch => ({ repository: watch.repository, number: watch.number }));
        const added = (input.addWatchRefs ?? []).map(item => parseExternalWatchRefInput(item));
        nextWatchRefs = uniqueExternalWatchRefs([...kept, ...added]);
        if (nextWatchRefs.length > MAX_BUSINESS_TASK_WATCHES) {
          throw new Error(`Watch references limit (${MAX_BUSINESS_TASK_WATCHES}) exceeded`);
        }
      }

      const nextWaitForTaskIds = input.waitForTaskIds !== undefined
        ? uniqueStrings(z.array(businessTaskIdSchema).max(50).parse(input.waitForTaskIds)) as BusinessTask['id'][]
        : null;

      if (nextWaitForTaskIds !== null) {
        if (nextWaitForTaskIds.length > 0 && nextStatus !== 'waiting') {
          throw new Error('waitForTaskIds can only be set when effective status is "waiting"');
        }
        this.assertDependenciesValid(projectId, task.id, nextWaitForTaskIds);
      }

      const now = input.now ?? Date.now();
      const statusChanged = nextStatus !== task.declaredStatus
        || nextWaitingCategory !== task.waitingCategory
        || nextWaitingSummary !== task.waitingSummary
        || nextStatusNote !== task.statusNote;
      const nextStatusUpdatedAt = statusChanged ? now : task.statusUpdatedAt;
      const nextStatusAuthor = statusChanged ? authorTaskId : task.statusAuthorTaskId;
      const nextVersion = task.version + 1;

      this.db.prepare(`
        UPDATE business_tasks
        SET title = ?, goal = ?, declared_status = ?, waiting_category = ?, waiting_summary = ?, status_note = ?,
            summary = ?, deliverables_json = ?, status_updated_at = ?,
            status_author_actor_id = ?, version = ?, updated_at = ?
        WHERE id = ?
      `).run(
        nextTitle,
        nextGoal,
        nextStatus,
        nextWaitingCategory,
        nextWaitingSummary,
        nextStatusNote,
        nextSummary,
        JSON.stringify(nextDeliverables),
        nextStatusUpdatedAt,
        nextStatusAuthor,
        nextVersion,
        now,
        task.id,
      );

      if (nextIssueIds !== null) {
        const nextSet = new Set(nextIssueIds);
        const currentSet = new Set(task.issueIds);
        const deleteIssue = this.db.prepare('DELETE FROM business_task_issues WHERE business_task_id = ? AND issue_id = ?');
        for (const oldIssueId of currentSet) {
          if (!nextSet.has(oldIssueId)) {
            deleteIssue.run(task.id, oldIssueId);
          }
        }
        const insertIssue = this.db.prepare(
          'INSERT OR IGNORE INTO business_task_issues (project_id, business_task_id, issue_id, created_at) VALUES (?, ?, ?, ?)',
        );
        for (const issueId of nextIssueIds) {
          if (!currentSet.has(issueId)) {
            insertIssue.run(projectId, task.id, issueId, now);
          }
        }
      }

      const effectiveIssueIds = nextIssueIds ?? task.issueIds;
      const selfTrackedWatchKeys = this.trackedIssueWatchKeys(projectId, effectiveIssueIds);
      if (nextWatchRefs !== null && selfTrackedWatchKeys.size > 0) {
        nextWatchRefs = nextWatchRefs.filter(ref => !selfTrackedWatchKeys.has(externalWatchRefKey(ref)));
      }

      let watchesChanged = false;
      if (nextWatchRefs !== null) {
        const currentKeySet = new Set(task.watches.map(w => externalWatchRefKey(w)));
        const nextKeySet = new Set(nextWatchRefs.map(r => externalWatchRefKey(r)));
        const deleteWatch = this.db.prepare(
          'DELETE FROM business_task_watches WHERE business_task_id = ? AND repository_norm = ? AND number = ?',
        );
        for (const oldWatch of task.watches) {
          if (!nextKeySet.has(externalWatchRefKey(oldWatch))) {
            deleteWatch.run(task.id, oldWatch.repository.toLowerCase(), oldWatch.number);
            watchesChanged = true;
          }
        }
        const insertWatch = this.db.prepare(`
          INSERT OR IGNORE INTO business_task_watches (
            project_id, business_task_id, repository, repository_norm, number, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const ref of nextWatchRefs) {
          const key = externalWatchRefKey(ref);
          this.ensureWatchTargetRow(projectId, ref, now);
          if (!currentKeySet.has(key)) {
            insertWatch.run(projectId, task.id, ref.repository, ref.repository.toLowerCase(), ref.number, now);
            watchesChanged = true;
          }
        }
      }
      if (nextIssueIds !== null || nextWatchRefs !== null) {
        if (this.pruneSelfLinkedTrackedWatches(task.id)) {
          watchesChanged = true;
        }
      }

      if (nextWaitForTaskIds !== null) {
        this.db.prepare('DELETE FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL').run(task.id);
        const upsertDep = this.db.prepare(`
          INSERT INTO business_task_dependencies (business_task_id, depends_on_task_id, created_at, satisfied_at)
          VALUES (?, ?, ?, NULL)
          ON CONFLICT(business_task_id, depends_on_task_id) DO UPDATE SET
            created_at = excluded.created_at,
            satisfied_at = NULL
        `);
        for (const depId of nextWaitForTaskIds) {
          upsertDep.run(task.id, depId, now);
        }
      } else if (task.declaredStatus === 'waiting' && nextStatus !== 'waiting') {
        this.db.prepare('DELETE FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL').run(task.id);
      }

      const payload: Record<string, unknown> = {};
      if (nextTitle !== task.title) payload.title = nextTitle;
      if (nextGoal !== task.goal) payload.goalUpdated = true;
      if (nextStatus !== task.declaredStatus) payload.status = { from: task.declaredStatus, to: nextStatus };
      if (nextWaitingCategory !== task.waitingCategory) payload.waitingCategory = nextWaitingCategory;
      if (nextWaitingSummary !== task.waitingSummary) payload.waitingSummary = nextWaitingSummary;
      if (nextStatusNote !== task.statusNote) payload.statusNote = nextStatusNote;
      if (nextSummary !== task.summary) payload.summary = nextSummary;
      if (!isDeepStrictEqual(nextDeliverables, task.deliverables)) payload.deliverables = nextDeliverables;
      if (nextIssueIds !== null && !isDeepStrictEqual(nextIssueIds, task.issueIds)) payload.issueIds = nextIssueIds;
      if (nextWatchRefs !== null && watchesChanged) {
        payload.watchRefs = nextWatchRefs.map(r => `${r.repository}#${r.number}`);
      }
      if (nextWaitForTaskIds !== null) payload.waitForTaskIds = nextWaitForTaskIds;

      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id,
          declared_status, closure_outcome, summary, request_id, payload_json,
          author_actor_id, at
        ) VALUES (?, ?, 'updated', NULL, ?, NULL, ?, ?, ?, ?, ?)
      `).run(
        task.id,
        nextVersion,
        nextStatus,
        nextSummary || null,
        input.requestId ?? null,
        JSON.stringify(payload),
        authorTaskId,
        now,
      );

      return this.getBusinessTask(projectId, task.id);
    });
  }

  closeBusinessTask(input: CloseBusinessTaskInput): CloseBusinessTaskResult {
    const projectId = idSchema.parse(input.projectId);
    const authorTaskId = idSchema.parse(input.authorTaskId);
    const outcome = businessTaskClosureOutcomeSchema.parse(input.outcome);
    const summary = z.string().trim().min(1).max(16_384).parse(input.summary);
    if (input.deliverables !== undefined && input.addDeliverables !== undefined) {
      throw new Error('Specify either deliverables or addDeliverables, not both');
    }

    return this.db.transaction(() => {
      const task = this.getBusinessTask(projectId, input.businessTaskId);
      if (input.expectedVersion !== undefined && task.version !== input.expectedVersion) {
        throw new Error('Business task version conflict');
      }
      if (task.declaredStatus === 'closed') {
        throw new Error('Business task is already closed');
      }

      let nextDeliverables = task.deliverables;
      if (input.deliverables !== undefined) {
        nextDeliverables = uniqueDeliverables(z.array(deliverableInputSchema).max(200).parse(input.deliverables));
      } else if (input.addDeliverables !== undefined) {
        const added = z.array(deliverableInputSchema).max(200).parse(input.addDeliverables);
        nextDeliverables = uniqueDeliverables([...task.deliverables, ...added]);
        if (nextDeliverables.length > 200) {
          throw new Error('Deliverables limit (200) exceeded');
        }
      }

      const now = input.now ?? Date.now();
      const nextVersion = task.version + 1;

      this.db.prepare(`
        UPDATE business_tasks
        SET declared_status = 'closed',
            waiting_category = NULL,
            waiting_summary = '',
            status_note = '',
            closure_outcome = ?,
            summary = ?,
            deliverables_json = ?,
            status_updated_at = ?,
            status_author_actor_id = ?,
            version = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        outcome,
        summary,
        JSON.stringify(nextDeliverables),
        now,
        authorTaskId,
        nextVersion,
        now,
        task.id,
      );

      this.db.prepare('DELETE FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL').run(task.id);

      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id,
          declared_status, closure_outcome, summary, request_id, payload_json,
          author_actor_id, at
        ) VALUES (?, ?, 'closed', NULL, 'closed', ?, ?, ?, ?, ?, ?)
      `).run(
        task.id,
        nextVersion,
        outcome,
        summary,
        input.requestId ?? null,
        JSON.stringify({ outcome, deliverables: nextDeliverables }),
        authorTaskId,
        now,
      );

      const downstreamRows = this.db.prepare(
        'SELECT DISTINCT business_task_id FROM business_task_dependencies WHERE depends_on_task_id = ? AND satisfied_at IS NULL',
      ).all(task.id) as Array<{ business_task_id: string }>;

      const unblockedTasks: ResolvedDependencyNotice[] = [];
      if (downstreamRows.length > 0) {
        this.db.prepare(
          'UPDATE business_task_dependencies SET satisfied_at = ? WHERE depends_on_task_id = ? AND satisfied_at IS NULL',
        ).run(now, task.id);

        const remainingStmt = this.db.prepare(
          'SELECT COUNT(*) AS count FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL',
        );
        const satisfiedDepsStmt = this.db.prepare(
          'SELECT depends_on_task_id FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NOT NULL ORDER BY created_at ASC',
        );

        for (const downstream of downstreamRows) {
          const waitingId = businessTaskIdSchema.parse(downstream.business_task_id);
          const remaining = Number((remainingStmt.get(waitingId) as { count: number }).count);
          if (remaining > 0) continue;

          const waitingRow = this.db.prepare(
            'SELECT id, project_id, declared_status, version FROM business_tasks WHERE id = ?',
          ).get(waitingId) as { id: string; project_id: string; declared_status: BusinessTaskDeclaredStatus; version: number } | undefined;
          if (!waitingRow || waitingRow.project_id !== projectId || waitingRow.declared_status !== 'waiting') continue;

          const resolvedDependsOnTaskIds = (satisfiedDepsStmt.all(waitingId) as Array<{ depends_on_task_id: string }>)
            .map(item => businessTaskIdSchema.parse(item.depends_on_task_id));
          const waitingNextVersion = waitingRow.version + 1;
          const resolutionSummary = `前置任务「${task.title}」已关闭，等待条件全部满足，自动恢复为开放`;

          this.db.prepare(`
            UPDATE business_tasks
            SET declared_status = 'open',
                waiting_category = NULL,
                waiting_summary = '',
                status_note = '',
                status_updated_at = ?,
                status_author_actor_id = ?,
                version = ?,
                updated_at = ?
            WHERE id = ?
          `).run(now, authorTaskId, waitingNextVersion, now, waitingId);

          this.db.prepare(`
            INSERT INTO business_task_events (
              business_task_id, version, event_kind, worker_actor_id,
              declared_status, closure_outcome, summary, request_id, payload_json,
              author_actor_id, at
            ) VALUES (?, ?, 'dependency_resolved', NULL, 'open', NULL, ?, ?, ?, ?, ?)
          `).run(
            waitingId,
            waitingNextVersion,
            resolutionSummary,
            input.requestId ?? null,
            JSON.stringify({
              closedTaskId: task.id,
              closedTaskTitle: task.title,
              resolvedDependsOnTaskIds,
            }),
            authorTaskId,
            now,
          );

          unblockedTasks.push({
            waitingTask: this.getBusinessTask(projectId, waitingId),
            resolvedDependsOnTaskIds,
          });
        }
      }

      return {
        businessTask: this.getBusinessTask(projectId, task.id),
        unblockedTasks,
      };
    });
  }

  reopenBusinessTask(input: ReopenBusinessTaskInput): BusinessTask {
    const projectId = idSchema.parse(input.projectId);
    const authorTaskId = idSchema.parse(input.authorTaskId);
    const status = businessTaskOpenStatusSchema.parse(input.status ?? 'open');
    const summary = z.string().trim().min(1).max(16_384).parse(input.summary);
    const waitingCategory = input.waitingCategory !== undefined
      ? businessTaskWaitingCategorySchema.parse(input.waitingCategory)
      : null;
    const waitingSummary = input.waitingSummary !== undefined
      ? businessTaskWaitingSummaryInputSchema.parse(input.waitingSummary)
      : '';
    const statusNote = z.string().max(16_384).parse(input.statusNote ?? '');
    const nextWatchRefs = input.watchRefs !== undefined ? normalizeWatchRefList(input.watchRefs) : null;
    const waitForTaskIds = uniqueStrings(
      z.array(businessTaskIdSchema).max(50).parse(input.waitForTaskIds ?? []),
    ) as BusinessTask['id'][];

    if (status !== 'waiting' && (waitingCategory !== null || waitingSummary.length > 0)) {
      throw new Error('waitingCategory and waitingSummary can only be set when reopening to status "waiting"');
    }
    if (status === 'blocked' && statusNote.trim().length === 0) {
      throw new Error('statusNote is required when reopening a business task to status "blocked"');
    }
    if (status === 'waiting') {
      if ((waitingCategory !== null) !== (waitingSummary.length > 0)) {
        throw new Error('waitingCategory and waitingSummary must be provided together');
      }
      if (waitingCategory === null && statusNote.trim().length === 0) {
        throw new Error('waitingCategory and waitingSummary are required when reopening a business task to status "waiting"');
      }
    }
    if (waitForTaskIds.length > 0 && status !== 'waiting') {
      throw new Error('waitForTaskIds can only be set when reopening to status "waiting"');
    }

    return this.db.transaction(() => {
      const task = this.getBusinessTask(projectId, input.businessTaskId);
      if (input.expectedVersion !== undefined && task.version !== input.expectedVersion) {
        throw new Error('Business task version conflict');
      }
      if (task.declaredStatus !== 'closed') {
        throw new Error('Business task is not closed');
      }

      this.assertDependenciesValid(projectId, task.id, waitForTaskIds);

      const now = input.now ?? Date.now();
      const nextVersion = task.version + 1;
      const effectiveStatusNote = status === 'open' ? '' : statusNote;
      const effectiveWaitingCategory = status === 'waiting' ? waitingCategory : null;
      const effectiveWaitingSummary = status === 'waiting' ? waitingSummary : '';

      this.db.prepare(`
        UPDATE business_tasks
        SET declared_status = ?,
            waiting_category = ?,
            waiting_summary = ?,
            status_note = ?,
            closure_outcome = NULL,
            summary = ?,
            status_updated_at = ?,
            status_author_actor_id = ?,
            version = ?,
            updated_at = ?
        WHERE id = ?
      `).run(
        status,
        effectiveWaitingCategory,
        effectiveWaitingSummary,
        effectiveStatusNote,
        summary,
        now,
        authorTaskId,
        nextVersion,
        now,
        task.id,
      );

      this.db.prepare('DELETE FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL').run(task.id);
      if (waitForTaskIds.length > 0) {
        const upsertDep = this.db.prepare(`
          INSERT INTO business_task_dependencies (business_task_id, depends_on_task_id, created_at, satisfied_at)
          VALUES (?, ?, ?, NULL)
          ON CONFLICT(business_task_id, depends_on_task_id) DO UPDATE SET
            created_at = excluded.created_at,
            satisfied_at = NULL
        `);
        for (const depId of waitForTaskIds) {
          upsertDep.run(task.id, depId, now);
        }
      }

      const selfTrackedWatchKeys = this.trackedIssueWatchKeys(projectId, task.issueIds);
      const effectiveNextWatchRefs = nextWatchRefs !== null
        ? nextWatchRefs.filter(ref => !selfTrackedWatchKeys.has(externalWatchRefKey(ref)))
        : null;

      if (effectiveNextWatchRefs !== null) {
        this.db.prepare('DELETE FROM business_task_watches WHERE business_task_id = ?').run(task.id);
        const insertWatch = this.db.prepare(`
          INSERT OR IGNORE INTO business_task_watches (
            project_id, business_task_id, repository, repository_norm, number, created_at
          ) VALUES (?, ?, ?, ?, ?, ?)
        `);
        for (const ref of effectiveNextWatchRefs) {
          this.ensureWatchTargetRow(projectId, ref, now);
          insertWatch.run(projectId, task.id, ref.repository, ref.repository.toLowerCase(), ref.number, now);
        }
      } else {
        this.pruneSelfLinkedTrackedWatches(task.id);
        for (const existingWatch of task.watches) {
          this.ensureWatchTargetRow(projectId, { repository: existingWatch.repository, number: existingWatch.number }, now);
        }
      }

      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id,
          declared_status, closure_outcome, summary, request_id, payload_json,
          author_actor_id, at
        ) VALUES (?, ?, 'reopened', NULL, ?, NULL, ?, ?, ?, ?, ?)
      `).run(
        task.id,
        nextVersion,
        status,
        summary,
        input.requestId ?? null,
        JSON.stringify({
          status,
          ...(effectiveWaitingCategory ? { waitingCategory: effectiveWaitingCategory } : {}),
          ...(effectiveWaitingSummary ? { waitingSummary: effectiveWaitingSummary } : {}),
          ...(effectiveStatusNote ? { statusNote: effectiveStatusNote } : {}),
          ...(effectiveNextWatchRefs !== null ? { watchRefs: effectiveNextWatchRefs.map(r => `${r.repository}#${r.number}`) } : {}),
          ...(waitForTaskIds.length ? { waitForTaskIds } : {}),
        }),
        authorTaskId,
        now,
      );

      return this.getBusinessTask(projectId, task.id);
    });
  }

  assignBusinessTask(
    projectId: string,
    businessTaskId: BusinessTask['id'],
    workerTaskId: string,
    authorTaskId: string,
    options?: { requestId?: string | null; now?: number },
  ): BusinessTask {
    return this.db.transaction(() => {
      const task = this.getBusinessTask(projectId, businessTaskId);
      const assignedRow = this.db.prepare('SELECT business_task_id FROM actors WHERE id = ?').get(workerTaskId) as
        | { business_task_id: string | null }
        | undefined;
      if (assignedRow?.business_task_id && assignedRow.business_task_id !== task.id) {
        throw new Error('Worker is already assigned to another business task');
      }
      if (task.workerTaskIds.includes(workerTaskId)) return task;
      if (task.declaredStatus === 'closed') {
        throw new Error('Business task is closed; explicitly reopen it first');
      }

      const now = options?.now ?? Date.now();
      const nextVersion = task.version + 1;
      const wasWaiting = task.declaredStatus === 'waiting';
      const clearedDeps = wasWaiting
        ? task.dependencies.filter(dep => dep.satisfiedAt === null).map(dep => dep.dependsOnTaskId)
        : [];

      this.actors.assignBusinessTask(workerTaskId, task.id);

      if (wasWaiting) {
        this.db.prepare(`
          UPDATE business_tasks
          SET declared_status = 'open',
              waiting_category = NULL,
              waiting_summary = '',
              status_note = '',
              status_updated_at = ?,
              status_author_actor_id = ?,
              version = ?,
              updated_at = ?
          WHERE id = ?
        `).run(now, authorTaskId, nextVersion, now, task.id);
        this.db.prepare('DELETE FROM business_task_dependencies WHERE business_task_id = ? AND satisfied_at IS NULL').run(task.id);
      } else {
        this.db.prepare('UPDATE business_tasks SET version = ?, updated_at = ? WHERE id = ?').run(nextVersion, now, task.id);
      }

      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id,
          declared_status, closure_outcome, summary, request_id, payload_json,
          author_actor_id, at
        ) VALUES (?, ?, 'assigned', ?, ?, NULL, NULL, ?, ?, ?, ?)
      `).run(
        task.id,
        nextVersion,
        workerTaskId,
        wasWaiting ? 'open' : null,
        options?.requestId ?? null,
        JSON.stringify(wasWaiting
          ? { transitionedFromWaiting: true, clearedWaitForTaskIds: clearedDeps }
          : {}),
        authorTaskId,
        now,
      );

      return this.getBusinessTask(projectId, task.id);
    });
  }

  recordBusinessTaskEvent(input: RecordBusinessTaskEventInput): BusinessTask {
    const projectId = idSchema.parse(input.projectId);
    const kind = businessChangeKindSchema.parse(input.kind);
    const authorTaskId = idSchema.parse(input.authorTaskId);

    return this.db.transaction(() => {
      const task = this.getBusinessTask(projectId, input.businessTaskId);
      const now = input.now ?? Date.now();
      const nextVersion = task.version + 1;

      this.db.prepare('UPDATE business_tasks SET version = ?, updated_at = ? WHERE id = ?').run(nextVersion, now, task.id);
      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id,
          declared_status, closure_outcome, summary, request_id, payload_json,
          author_actor_id, at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.id,
        nextVersion,
        kind,
        input.workerTaskId ?? null,
        input.declaredStatus ?? null,
        input.closureOutcome ?? null,
        input.summary ?? null,
        input.requestId ?? null,
        JSON.stringify(input.payload ?? {}),
        authorTaskId,
        now,
      );

      return this.getBusinessTask(projectId, task.id);
    });
  }

  createDecision(input: CreateDecisionInput): ProjectDecision {
    const projectId = idSchema.parse(input.projectId);
    const coordinatorTaskId = idSchema.parse(input.coordinatorTaskId);
    const requestId = idSchema.parse(input.requestId);
    const title = projectDecisionSchema.shape.title.parse(input.title);
    const summary = projectDecisionSchema.shape.summary.parse(input.summary);
    const options = projectDecisionSchema.shape.options.parse(input.options);
    const businessTaskId = input.businessTaskId !== undefined && input.businessTaskId !== null
      ? businessTaskIdSchema.parse(input.businessTaskId)
      : null;
    if (businessTaskId !== null) {
      this.getBusinessTask(projectId, businessTaskId);
    }
    const existingRaw = this.db.prepare(
      'SELECT * FROM project_decisions WHERE project_id = ? AND request_id = ?',
    ).get(projectId, requestId);
    if (existingRaw) {
      const existing = hydrateDecision(decisionRowSchema.parse(existingRaw));
      if (
        existing.title === title
        && existing.summary === summary
        && existing.businessTaskId === businessTaskId
        && isDeepStrictEqual(existing.options, options)
      ) {
        return existing;
      }
      throw new Error('Decision request ID already has different content');
    }
    const id = decisionIdSchema.parse(`decision:${digest([projectId, requestId]).slice(0, 24)}`);
    const now = input.now ?? Date.now();
    this.db.prepare(`
      INSERT INTO project_decisions (
        id, project_id, coordinator_actor_id, business_task_id, request_id,
        title, summary, options_json, status, resolution_json, response_idempotency_key,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, ?, ?)
    `).run(id, projectId, coordinatorTaskId, businessTaskId, requestId, title, summary, JSON.stringify(options), now, now);
    return this.getDecision(projectId, id);
  }

  findDecision(decisionId: string): ProjectDecision | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM project_decisions WHERE id = ?').get(decisionId);
    return raw ? hydrateDecision(decisionRowSchema.parse(raw)) : null;
  }

  getDecision(projectId: string, decisionId: string): ProjectDecision {
    const raw = this.db.prepare('SELECT * FROM project_decisions WHERE project_id = ? AND id = ?').get(projectId, decisionId);
    if (!raw) throw new Error('Decision is not owned by this project');
    return hydrateDecision(decisionRowSchema.parse(raw));
  }

  listDecisions(projectId: string, filter?: { statuses?: readonly DecisionStatus[]; businessTaskId?: string }): ProjectDecision[] {
    if (!this.db.isAvailable()) return [];
    const conditions = ['project_id = ?'];
    const params: (string | number)[] = [projectId];
    if (filter?.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      conditions.push(`status IN (${filter.statuses.map(() => '?').join(', ')})`);
      params.push(...filter.statuses);
    }
    if (filter?.businessTaskId !== undefined) {
      conditions.push('business_task_id = ?');
      params.push(filter.businessTaskId);
    }
    return this.db.prepare(`SELECT * FROM project_decisions WHERE ${conditions.join(' AND ')} ORDER BY created_at ASC, id ASC`)
      .all(...params)
      .map(raw => hydrateDecision(decisionRowSchema.parse(raw)));
  }

  openDecisionsByActor(): Map<string, ProjectDecision[]> {
    const grouped = new Map<string, ProjectDecision[]>();
    if (!this.db.isAvailable()) return grouped;
    const rows = this.db.prepare("SELECT * FROM project_decisions WHERE status = 'open' ORDER BY created_at ASC, id ASC").all();
    for (const raw of rows) {
      const decision = hydrateDecision(decisionRowSchema.parse(raw));
      const list = grouped.get(decision.coordinatorTaskId);
      if (list) list.push(decision);
      else grouped.set(decision.coordinatorTaskId, [decision]);
    }
    return grouped;
  }

  openDecisionsByBusinessTask(): Map<string, ProjectDecision[]> {
    const grouped = new Map<string, ProjectDecision[]>();
    if (!this.db.isAvailable()) return grouped;
    const rows = this.db.prepare(
      "SELECT * FROM project_decisions WHERE status = 'open' AND business_task_id IS NOT NULL ORDER BY created_at ASC, id ASC",
    ).all();
    for (const raw of rows) {
      const decision = hydrateDecision(decisionRowSchema.parse(raw));
      const businessTaskId = decision.businessTaskId!;
      const list = grouped.get(businessTaskId);
      if (list) list.push(decision);
      else grouped.set(businessTaskId, [decision]);
    }
    return grouped;
  }

  resolveDecision(input: ResolveDecisionInput): { decision: ProjectDecision; duplicate: boolean } {
    const parsedResolution = decisionResolutionSchema.parse(input.resolution);
    const responseKey = input.responseIdempotencyKey !== undefined && input.responseIdempotencyKey !== null
      ? idSchema.parse(input.responseIdempotencyKey)
      : null;
    return this.db.transaction(() => {
      const existing = this.getDecision(input.projectId, input.decisionId);
      if (existing.status === 'open') {
        let normalized = parsedResolution;
        if (parsedResolution.kind === 'resolved' && parsedResolution.selectedOptionId !== undefined) {
          const option = existing.options.find(item => item.id === parsedResolution.selectedOptionId);
          if (!option) throw new Error('Selected decision option does not exist');
          if (parsedResolution.selectedOptionLabel === undefined) {
            normalized = decisionResolutionSchema.parse({
              ...parsedResolution,
              selectedOptionLabel: option.label,
            });
          }
        }
        const now = input.now ?? Date.now();
        this.db.prepare(`
          UPDATE project_decisions
          SET status = ?, resolution_json = ?, response_idempotency_key = ?, updated_at = ?
          WHERE project_id = ? AND id = ?
        `).run(normalized.kind, JSON.stringify(normalized), responseKey, now, input.projectId, existing.id);
        return { decision: this.getDecision(input.projectId, existing.id), duplicate: false };
      }
      if (responseKey !== null && existing.responseIdempotencyKey === responseKey) {
        if (sameResolutionPayload(existing.resolution, parsedResolution)) {
          return { decision: existing, duplicate: true };
        }
        throw new Error('Decision response idempotency conflict');
      }
      throw new Error('Decision is already closed');
    });
  }

  latestTaskScopedRecords(): Map<string, { key: string; text: string; createdAt: number }> {
    const map = new Map<string, { key: string; text: string; createdAt: number }>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(`
      SELECT r.scope_actor_id, r.record_key, r.text, r.created_at
      FROM project_records r
      INNER JOIN (
        SELECT project_id, scope_actor_id, MAX(version) AS max_ver
        FROM project_records
        WHERE scope_kind = 'task' AND scope_actor_id IS NOT NULL
        GROUP BY project_id, scope_actor_id
      ) latest
        ON latest.project_id = r.project_id
       AND latest.scope_actor_id = r.scope_actor_id
       AND latest.max_ver = r.version
    `).all() as Array<{ scope_actor_id: string; record_key: string; text: string; created_at: number }>;
    for (const row of rows) {
      map.set(row.scope_actor_id, { key: row.record_key, text: row.text, createdAt: row.created_at });
    }
    return map;
  }

  listTaskRecordsForActors(
    projectId: string,
    actorIds: readonly string[],
    limit = 20,
  ): Array<{ version: number; key: string; text: string; actorId: string; authorActorId: string; createdAt: number }> {
    if (!this.db.isAvailable() || actorIds.length === 0 || limit <= 0) return [];
    const unique = [...new Set(actorIds)];
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT version, record_key, text, scope_actor_id, author_actor_id, created_at
      FROM project_records
      WHERE project_id = ? AND scope_kind = 'task' AND scope_actor_id IN (${placeholders})
      ORDER BY version DESC
      LIMIT ?
    `).all(projectId, ...unique, limit) as Array<{
      version: number;
      record_key: string;
      text: string;
      scope_actor_id: string;
      author_actor_id: string;
      created_at: number;
    }>;
    return rows.reverse().map(row => ({
      version: row.version,
      key: row.record_key,
      text: row.text,
      actorId: row.scope_actor_id,
      authorActorId: row.author_actor_id,
      createdAt: row.created_at,
    }));
  }

  activeWatchTargets(projectId: string, now: number, errorRetryMs: number): ActiveWatchTarget[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT pwt.*
      FROM project_watch_targets pwt
      WHERE pwt.project_id = ?
        AND EXISTS (
          SELECT 1
          FROM business_task_watches btw
          JOIN business_tasks bt ON bt.id = btw.business_task_id
          WHERE btw.project_id = pwt.project_id
            AND btw.repository_norm = pwt.repository_norm
            AND btw.number = pwt.number
            AND bt.declared_status != 'closed'
            AND ${NON_SELF_TRACKED_WATCH_SQL}
        )
        AND (
          pwt.sync_status IN ('pending', 'active')
          OR (
            pwt.sync_status = 'error'
            AND (pwt.last_synced_at IS NULL OR ? - pwt.last_synced_at >= ?)
          )
        )
      ORDER BY pwt.created_at ASC, pwt.repository_norm ASC, pwt.number ASC
    `).all(id, now, errorRetryMs);
    return rows.map(raw => hydrateWatchTarget(watchTargetRowSchema.parse(raw)));
  }

  reopenableTerminalWatchTargets(projectId: string): ActiveWatchTarget[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT pwt.*
      FROM project_watch_targets pwt
      WHERE pwt.project_id = ?
        AND pwt.sync_status = 'terminal'
        AND pwt.remote_state = 'closed'
        AND EXISTS (
          SELECT 1
          FROM business_task_watches btw
          JOIN business_tasks bt ON bt.id = btw.business_task_id
          WHERE btw.project_id = pwt.project_id
            AND btw.repository_norm = pwt.repository_norm
            AND btw.number = pwt.number
            AND bt.declared_status != 'closed'
            AND ${NON_SELF_TRACKED_WATCH_SQL}
        )
      ORDER BY pwt.created_at ASC, pwt.repository_norm ASC, pwt.number ASC
    `).all(id);
    return rows.map(raw => hydrateWatchTarget(watchTargetRowSchema.parse(raw)));
  }

  watchingActiveBusinessTasks(projectId: string, repository: string, number: number): WatchingBusinessTaskSummary[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT bt.id, bt.title, bt.declared_status, bt.waiting_category, bt.waiting_summary
      FROM business_task_watches btw
      JOIN business_tasks bt ON bt.id = btw.business_task_id
      WHERE btw.project_id = ?
        AND btw.repository_norm = ?
        AND btw.number = ?
        AND bt.declared_status != 'closed'
        AND ${NON_SELF_TRACKED_WATCH_SQL}
      ORDER BY bt.updated_at DESC, bt.id ASC
    `).all(id, repository.toLowerCase(), number) as Array<{
      id: string;
      title: string;
      declared_status: BusinessTaskOpenStatus;
      waiting_category: BusinessTaskWaitingCategory | null;
      waiting_summary: string;
    }>;
    return rows.map(row => ({
      id: businessTaskIdSchema.parse(row.id),
      title: row.title,
      declaredStatus: row.declared_status,
      waitingCategory: row.waiting_category,
      waitingSummary: row.waiting_summary,
    }));
  }

  recordWatchTargetSync(
    projectId: string,
    source: Source,
    options: { now: number; finalizeTerminal?: boolean },
  ): WatchTargetSyncResult {
    const id = idSchema.parse(projectId);
    const parsed = sourceSchema.parse(source);
    const repositoryNorm = parsed.repository.toLowerCase();

    return this.db.transaction(() => {
      const existingRaw = this.db.prepare(
        'SELECT * FROM project_watch_targets WHERE project_id = ? AND repository_norm = ? AND number = ?',
      ).get(id, repositoryNorm, parsed.number);
      if (!existingRaw) {
        throw new Error(`Watch target ${parsed.repository}#${parsed.number} does not exist in project ${id}`);
      }
      const current = watchTargetRowSchema.parse(existingRaw);
      const derived = deriveWatchRemoteState(parsed);
      const isTerminal = derived.remoteState === 'merged' || derived.remoteState === 'closed';
      const contentHash = digest({
        state: parsed.state,
        remoteState: derived.remoteState,
        draft: Boolean(parsed.draft),
        mergedAt: parsed.mergedAt ?? null,
        title: parsed.title,
        body: parsed.body,
        assignees: [...new Set(parsed.assignees)].sort(),
        labels: [...new Set(parsed.labels)].sort(),
        nativeType: parsed.nativeType,
        isPullRequest: parsed.isPullRequest,
      });

      const wasPending = current.revision_seq === 0;
      const changed = wasPending || current.content_hash !== contentHash;
      const nextSeq = changed ? current.revision_seq + 1 : current.revision_seq;
      const nextSyncStatus: WatchSyncStatus = isTerminal && options.finalizeTerminal !== false ? 'terminal' : 'active';
      const eventId = `watch-target:${digest([id, repositoryNorm, parsed.number, nextSeq, contentHash])}`;

      this.db.prepare(`
        UPDATE project_watch_targets
        SET repository = ?,
            github_node_id = ?,
            kind = ?,
            sync_status = ?,
            remote_state = ?,
            url = ?,
            title = ?,
            assignees_json = ?,
            labels_json = ?,
            updated_at = ?,
            merged_at = ?,
            content_hash = ?,
            revision_seq = ?,
            last_synced_at = ?,
            last_error = NULL,
            updated_local_at = ?
        WHERE project_id = ? AND repository_norm = ? AND number = ?
      `).run(
        parsed.repository,
        parsed.id,
        derived.kind,
        nextSyncStatus,
        derived.remoteState,
        parsed.url,
        parsed.title,
        JSON.stringify(parsed.assignees),
        JSON.stringify(parsed.labels),
        parsed.updatedAt,
        parsed.mergedAt ?? null,
        contentHash,
        nextSeq,
        options.now,
        options.now,
        id,
        repositoryNorm,
        parsed.number,
      );

      return {
        changed,
        wasPending,
        previousRemoteState: current.remote_state,
        remoteState: derived.remoteState,
        kind: derived.kind,
        revisionSeq: nextSeq,
        eventId,
        isTerminal,
      };
    });
  }

  markWatchTargetCommentsHydrated(
    projectId: string,
    repository: string,
    number: number,
    commentsSince: string | null,
    finalizeTerminal = false,
    now = Date.now(),
  ): void {
    const id = idSchema.parse(projectId);
    const repositoryNorm = repository.toLowerCase();
    this.db.prepare(`
      UPDATE project_watch_targets
      SET comments_hydrated = 1,
          comments_since = COALESCE(?, comments_since),
          sync_status = CASE WHEN ? = 1 THEN 'terminal' ELSE sync_status END,
          updated_local_at = ?
      WHERE project_id = ? AND repository_norm = ? AND number = ?
    `).run(commentsSince, finalizeTerminal ? 1 : 0, now, id, repositoryNorm, number);
  }

  recordWatchTargetError(
    projectId: string,
    repository: string,
    number: number,
    errorText: string,
    now: number,
  ): void {
    const id = idSchema.parse(projectId);
    const repositoryNorm = repository.toLowerCase();
    const boundedError = errorText.slice(0, 1000);
    this.db.prepare(`
      UPDATE project_watch_targets
      SET sync_status = 'error',
          last_error = ?,
          last_synced_at = ?,
          updated_local_at = ?
      WHERE project_id = ? AND repository_norm = ? AND number = ?
    `).run(boundedError, now, now, id, repositoryNorm, number);
  }

  recordWatchComment(
    projectId: string,
    repository: string,
    number: number,
    comment: SourceComment,
    now: number,
  ): WatchCommentRecordResult {
    const id = idSchema.parse(projectId);
    const incoming = ledgerCommentSchema.parse(comment);
    const repositoryNorm = repository.toLowerCase();
    const contentHash = digest({
      id: incoming.id,
      url: incoming.url,
      author: incoming.author,
      body: incoming.body,
      createdAt: incoming.createdAt,
    });

    return this.db.transaction(() => {
      const existingRaw = this.db.prepare(
        'SELECT * FROM project_watch_comments WHERE project_id = ? AND comment_id = ?',
      ).get(id, incoming.id);
      const existing = existingRaw ? watchCommentRowSchema.parse(existingRaw) : null;
      if (existing && older(incoming.updatedAt, existing.updated_at)) {
        return {
          changed: false,
          eventId: `watch-comment:${digest([id, incoming.id, existing.revision_seq, existing.content_hash])}`,
          revisionSeq: existing.revision_seq,
        };
      }
      const changed = !existing || existing.content_hash !== contentHash;
      const nextSeq = changed ? (existing ? existing.revision_seq + 1 : 1) : existing.revision_seq;
      const eventId = `watch-comment:${digest([id, incoming.id, nextSeq, contentHash])}`;

      this.db.prepare(`
        INSERT INTO project_watch_comments (
          project_id, repository_norm, number, comment_id, url, author, body,
          created_at, updated_at, content_hash, revision_seq, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_id, comment_id) DO UPDATE SET
          url = excluded.url,
          body = excluded.body,
          updated_at = excluded.updated_at,
          content_hash = excluded.content_hash,
          revision_seq = excluded.revision_seq,
          observed_at = excluded.observed_at
      `).run(
        id,
        repositoryNorm,
        number,
        incoming.id,
        incoming.url,
        incoming.author,
        incoming.body,
        incoming.createdAt,
        incoming.updatedAt,
        contentHash,
        nextSeq,
        now,
      );

      return { changed, eventId, revisionSeq: nextSeq };
    });
  }

  listWatchComments(projectId: string, repository: string, number: number, limit = 10): WatchCommentView[] {
    if (!this.db.isAvailable() || limit <= 0) return [];
    const id = idSchema.parse(projectId);
    const repositoryNorm = repository.toLowerCase();
    const rows = this.db.prepare(`
      SELECT *
      FROM project_watch_comments
      WHERE project_id = ? AND repository_norm = ? AND number = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(id, repositoryNorm, number, limit).map(raw => watchCommentRowSchema.parse(raw));
    return rows.reverse().map(row => ({
      commentId: row.comment_id,
      url: row.url,
      author: row.author,
      body: row.body,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      observedAt: row.observed_at,
    }));
  }
}
