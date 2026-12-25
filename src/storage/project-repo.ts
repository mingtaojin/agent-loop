import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  businessChangeSchema,
  businessDeliveryStateSchema,
  businessLifecycleChangeSchema,
  businessSourceIdentity,
  businessSourceSchema,
  businessTaskIdSchema,
  businessTaskSchema,
  businessTaskTitle,
  epochMillisecondsSchema,
  idSchema,
  ledgerCommentSchema,
  ledgerSourceSchema,
  projectConfigSchema,
  projectStateSchema,
  recordRequestBaseSchema,
  refineRecordRequest,
  sameBusinessSource,
  sourceSchema,
  trustLevelSchema,
  trustSourceSchema,
  type BusinessDeliveryState,
  type BusinessSource,
  type BusinessTask,
  type ProjectConfigInput,
  type ProjectRouting,
  type ProjectState,
  type Source,
  type SourceComment,
  type TrustLevel,
  type TrustSource,
} from '../domain.js';
import type { HostToolName } from '../tools.js';
import type { ActorRepository } from './actor-repo.js';
import type { ControlPlaneDatabase } from './database.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const issueFingerprint = (source: Source) => digest({
  ...source,
  assignees: [...new Set(source.assignees)].sort(),
  labels: [...new Set(source.labels)].sort(),
  updatedAt: undefined,
});

const commentFingerprint = (comment: SourceComment) => digest({ ...comment, updatedAt: undefined });
const older = (incoming: string, current: string) => Date.parse(incoming) < Date.parse(current);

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
  text: z.string(),
  created_at: z.number(),
  pinned: z.number().int().min(0).max(1).optional(),
  archived: z.number().int().min(0).max(1).optional(),
});

const receiptRowSchema = z.object({
  project_id: z.string(),
  caller_actor_id: z.string(),
  request_id: z.string(),
  tool_name: z.enum(['project_action', 'send_agent_message', 'send_group_message']),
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
  source_kind: z.enum(['issue', 'manual', 'received-goal', 'coordinator-goal']),
  source_identity: z.string(),
  source_json: z.string(),
  lifecycle_kind: z.enum(['active', 'historical']),
  lifecycle_outcome: z.enum(['delivered', 'terminated']).nullable(),
  lifecycle_summary: z.string(),
  lifecycle_at: z.number(),
  lifecycle_author_actor_id: z.string(),
  version: z.number(),
  trust_level: trustLevelSchema.optional(),
  trust_source: trustSourceSchema.optional(),
  trust_updated_at: z.number().nullable().optional(),
  delivery_state: businessDeliveryStateSchema.optional(),
  delivery_state_at: z.number().nullable().optional(),
  created_at: z.number(),
  updated_at: z.number(),
});

const businessEventRowSchema = z.object({
  business_task_id: z.string(),
  version: z.number(),
  event_kind: z.enum(['created', 'assigned', 'lifecycle']),
  worker_actor_id: z.string().nullable(),
  lifecycle_kind: z.enum(['active', 'historical']).nullable(),
  lifecycle_outcome: z.enum(['delivered', 'terminated']).nullable(),
  lifecycle_summary: z.string().nullable(),
  author_actor_id: z.string(),
  at: z.number(),
});

const recordInputSchema = recordRequestBaseSchema
  .extend({ authorTaskId: idSchema })
  .superRefine(refineRecordRequest);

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

export class ProjectRepository {
  constructor(private readonly db: ControlPlaneDatabase, private readonly actors: ActorRepository) {}

  ensureProjectRow(projectConfig: ProjectConfigInput): void {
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

  activeTrackedIssues(projectId: string): ActiveTrackedIssue[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT pi.issue_id, pi.repository, pi.number, pi.updated_at
      FROM project_issues pi
      WHERE pi.project_id = ?
        AND pi.match_status = 'tracked'
        AND pi.state = 'open'
        AND pi.is_pull_request = 0
        AND NOT EXISTS (
          SELECT 1
          FROM business_tasks bt
          WHERE bt.project_id = pi.project_id
            AND bt.source_kind = 'issue'
            AND bt.source_identity = json_array('issue', pi.issue_id)
            AND bt.lifecycle_kind = 'historical'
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

  trackedIssuesForSync(projectId: string): Array<{
    id: string;
    repository: string;
    number: number;
    state: 'open' | 'closed';
    updatedAt: string;
    isPullRequest: boolean;
    isHistorical: boolean;
  }> {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT
        pi.issue_id,
        pi.repository,
        pi.number,
        pi.state,
        pi.updated_at,
        pi.is_pull_request,
        EXISTS (
          SELECT 1
          FROM business_tasks bt
          WHERE bt.project_id = pi.project_id
            AND bt.source_kind = 'issue'
            AND bt.source_identity = json_array('issue', pi.issue_id)
            AND bt.lifecycle_kind = 'historical'
        ) AS is_historical
      FROM project_issues pi
      WHERE pi.project_id = ? AND pi.match_status = 'tracked'
      ORDER BY pi.first_seen_at ASC, pi.rowid ASC
    `).all(id) as Array<{
      issue_id: string;
      repository: string;
      number: number;
      state: 'open' | 'closed';
      updated_at: string;
      is_pull_request: number;
      is_historical: number;
    }>;
    return rows.map(row => ({
      id: row.issue_id,
      repository: row.repository,
      number: row.number,
      state: row.state === 'closed' ? 'closed' : 'open',
      updatedAt: row.updated_at,
      isPullRequest: Boolean(row.is_pull_request),
      isHistorical: Boolean(row.is_historical),
    }));
  }

  dashboardProject(projectId: string): {
    id: string;
    name: string;
    directory: string;
    coordinatorTaskId: string;
    members: ProjectState['members'];
    issues: { id: string; repository: string; number: number; title: string; url: string }[];
  } | null {
    if (!this.db.isAvailable()) return null;
    const project = this.db.prepare('SELECT id, name, canonical_directory FROM projects WHERE id = ?')
      .get(projectId) as { id: string; name: string; canonical_directory: string } | undefined;
    if (!project) return null;
    const coordinatorTaskId = this.actors.coordinatorIdForProject(project.id);
    if (!coordinatorTaskId) return null;
    const issues = this.db.prepare(
      "SELECT issue_id, repository, number, title, url FROM project_issues WHERE project_id = ? AND match_status = 'tracked' ORDER BY first_seen_at ASC, rowid ASC",
    ).all(project.id) as { issue_id: string; repository: string; number: number; title: string; url: string }[];
    return {
      id: project.id,
      name: project.name,
      directory: project.canonical_directory,
      coordinatorTaskId,
      members: this.actors.projectMembers(project.id),
      issues: issues.map(row => ({ id: row.issue_id, repository: row.repository, number: row.number, title: row.title, url: row.url })),
    };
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
    ).all(id).map(raw => {
      const row = recordRowSchema.parse(raw);
      const scope = row.scope_kind === 'task'
        ? { kind: 'task' as const, taskId: row.scope_actor_id! }
        : { kind: row.scope_kind };
      return {
        requestId: row.request_id,
        key: row.record_key,
        text: row.text,
        version: row.version,
        authorTaskId: row.author_actor_id,
        createdAt: row.created_at,
        scope,
        ...(row.pinned === 1 ? { pinned: true } : {}),
        ...(row.archived === 1 ? { archived: true } : {}),
      };
    });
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
    const revisions = this.db.prepare(
      "SELECT * FROM github_revisions WHERE project_id = ? AND object_kind = 'issue' AND object_id = ? ORDER BY revision_seq ASC",
    ).all(projectId, incoming.id).map(raw => revisionRowSchema.parse(raw));
    const observed = revisions.find(rev => {
      const snap = ledgerSourceSchema.parse(JSON.parse(rev.snapshot_json));
      return snap.updatedAt === incoming.updatedAt && rev.content_hash === incomingHash;
    });
    if (current && current.match_status === 'tracked' && older(incoming.updatedAt, current.updated_at)) {
      const latest = revisions.at(-1);
      if (!observed && !latest) throw new Error('Missing project issue revision');
      return { changed: false, eventId: observed?.event_id ?? latest!.event_id };
    }
    const wasTracked = current?.match_status === 'tracked';
    const changed = !wasTracked || current.content_hash !== incomingHash;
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

  issueLabelsMap(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(
      'SELECT project_id, issue_id, repository, number, labels_json FROM project_issues',
    ).all() as Array<{
      project_id: string;
      issue_id: string;
      repository: string;
      number: number;
      labels_json: string;
    }>;
    for (const row of rows) {
      let labels: string[] = [];
      try {
        const parsed: unknown = JSON.parse(row.labels_json);
        if (Array.isArray(parsed)) {
          labels = parsed.filter((item): item is string => typeof item === 'string');
        }
      } catch {
        labels = [];
      }
      const repoNumKey = `${row.repository.toLowerCase()}#${row.number}`;
      map.set(`${row.project_id.toLowerCase()}\0${repoNumKey}`, labels);
      map.set(`${row.project_id.toLowerCase()}\0${row.issue_id.toLowerCase()}`, labels);
      if (!map.has(repoNumKey)) map.set(repoNumKey, labels);
      if (!map.has(row.issue_id.toLowerCase())) map.set(row.issue_id.toLowerCase(), labels);
    }
    return map;
  }

  private requireMember(projectId: string, actorId: string): { projectId: string; role: 'coordinator' | 'worker' } {
    idSchema.parse(projectId);
    const member = this.membership(actorId);
    if (!member || member.projectId !== projectId) throw new Error('Task does not belong to this project');
    return member;
  }

  record(projectId: string, input: z.infer<typeof recordInputSchema>): ProjectState {
    const request = recordInputSchema.parse(input);
    const member = this.requireMember(projectId, request.authorTaskId);
    const scope = request.scope ?? (member.role === 'coordinator' ? { kind: 'coordinator' as const } : { kind: 'task' as const, taskId: request.authorTaskId });
    if (scope.kind === 'task') this.requireMember(projectId, scope.taskId);
    if (member.role !== 'coordinator' && (scope.kind !== 'task' || scope.taskId !== request.authorTaskId)) {
      throw new Error('Only the coordinator can publish project records or route records to another task');
    }
    const pinned = request.pinned === true;
    const archived = request.archived === true;
    if (member.role !== 'coordinator' && (pinned || archived)) {
      throw new Error('Only the coordinator can pin or archive records');
    }
    if (pinned && scope.kind === 'task') {
      throw new Error('Task-scoped records cannot be pinned; pin project or coordinator records instead');
    }
    const existingRaw = this.db.prepare(
      'SELECT * FROM project_records WHERE project_id = ? AND author_actor_id = ? AND request_id = ?',
    ).get(projectId, request.authorTaskId, request.requestId);
    if (existingRaw) {
      const existing = recordRowSchema.parse(existingRaw);
      const existingScope = existing.scope_kind === 'task'
        ? { kind: 'task' as const, taskId: existing.scope_actor_id! }
        : { kind: existing.scope_kind };
      if (
        existing.record_key !== request.key
        || existing.text !== request.text
        || existing.version !== request.expectedVersion + 1
        || !isDeepStrictEqual(existingScope, scope)
        || (existing.pinned === 1) !== pinned
        || (existing.archived === 1) !== archived
      ) {
        throw new Error('Project record request conflicts with existing history');
      }
      return this.project(projectId)!;
    }
    const currentVersion = Number(
      (this.db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM project_records WHERE project_id = ?').get(projectId) as { v: number }).v,
    );
    if (request.expectedVersion !== currentVersion) {
      throw new Error(`Project record version conflict: expected ${request.expectedVersion}, current ${currentVersion}`);
    }
    const nextVersion = currentVersion + 1;
    this.db.prepare(`
      INSERT INTO project_records (
        project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id, record_key, text, created_at, pinned, archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      projectId,
      nextVersion,
      request.requestId,
      request.authorTaskId,
      scope.kind,
      scope.kind === 'task' ? scope.taskId : null,
      request.key,
      request.text,
      Date.now(),
      pinned ? 1 : 0,
      archived ? 1 : 0,
    );
    return this.project(projectId)!;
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
    toolName: HostToolName = 'project_action',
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

  private hydrateBusinessTask(row: z.infer<typeof businessTaskRowSchema>): BusinessTask {
    const events = this.db.prepare(
      'SELECT * FROM business_task_events WHERE business_task_id = ? ORDER BY version ASC',
    ).all(row.id).map(raw => {
      const ev = businessEventRowSchema.parse(raw);
      if (ev.event_kind === 'created') {
        return businessChangeSchema.parse({ kind: 'created', version: 1, at: ev.at, authorTaskId: ev.author_actor_id });
      }
      if (ev.event_kind === 'assigned') {
        return businessChangeSchema.parse({ kind: 'assigned', version: ev.version, taskId: ev.worker_actor_id!, at: ev.at, authorTaskId: ev.author_actor_id });
      }
      const lifecycle = ev.lifecycle_kind === 'historical'
        ? { kind: 'historical' as const, outcome: ev.lifecycle_outcome!, summary: ev.lifecycle_summary!, at: ev.at, authorTaskId: ev.author_actor_id }
        : { kind: 'active' as const, summary: ev.lifecycle_summary!, at: ev.at, authorTaskId: ev.author_actor_id };
      return businessChangeSchema.parse({ kind: 'lifecycle', version: ev.version, lifecycle, at: ev.at, authorTaskId: ev.author_actor_id });
    });
    const workerTaskIds = events.flatMap(ev => ev.kind === 'assigned' ? [ev.taskId] : []);
    const lifecycle = row.lifecycle_kind === 'historical'
      ? { kind: 'historical' as const, outcome: row.lifecycle_outcome!, summary: row.lifecycle_summary, at: row.lifecycle_at, authorTaskId: row.lifecycle_author_actor_id }
      : { kind: 'active' as const, summary: row.lifecycle_summary, at: row.lifecycle_at, authorTaskId: row.lifecycle_author_actor_id };
    if (this.db.dbSchemaVersion >= 6 && (row.trust_level === undefined || row.trust_source === undefined)) {
      throw new Error(`Business task ${row.id} is missing trust columns on v6 database`);
    }
    if (this.db.dbSchemaVersion >= 8 && row.delivery_state === undefined) {
      throw new Error(`Business task ${row.id} is missing delivery_state column on v8 database`);
    }
    return businessTaskSchema.parse({
      id: row.id,
      projectId: row.project_id,
      coordinatorTaskId: row.coordinator_actor_id,
      title: row.title,
      source: businessSourceSchema.parse(JSON.parse(row.source_json)),
      workerTaskIds,
      lifecycle,
      version: row.version,
      trustLevel: row.trust_level ?? 'supervised',
      trustSource: row.trust_source ?? 'project_default',
      trustUpdatedAt: row.trust_updated_at ?? null,
      deliveryState: row.delivery_state ?? 'none',
      deliveryStateAt: row.delivery_state_at ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      history: events,
    });
  }

  listBusinessTasks(projectId: string): BusinessTask[] {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare('SELECT * FROM business_tasks WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId)
      .map(raw => this.hydrateBusinessTask(businessTaskRowSchema.parse(raw)));
  }

  activeBusinessWorkerSummaries(): Array<{
    projectId: string;
    workerId: string;
    title: string;
    deliveryState: BusinessDeliveryState;
  }> {
    if (!this.db.isAvailable()) return [];
    const deliveryColumn = this.db.dbSchemaVersion >= 8 ? 'bt.delivery_state' : "'none'";
    const rows = this.db.prepare(`
      SELECT DISTINCT e.worker_actor_id AS worker_id, bt.project_id, bt.title, ${deliveryColumn} AS delivery_state
      FROM business_tasks bt
      JOIN business_task_events e
        ON e.business_task_id = bt.id
       AND e.event_kind = 'assigned'
       AND e.worker_actor_id IS NOT NULL
      WHERE bt.lifecycle_kind = 'active'
      UNION
      SELECT a.id AS worker_id, bt.project_id, bt.title, ${deliveryColumn} AS delivery_state
      FROM actors a
      JOIN business_tasks bt ON bt.id = a.business_task_id
      WHERE bt.lifecycle_kind = 'active'
    `).all() as Array<{
      worker_id: string;
      project_id: string;
      title: string;
      delivery_state: string | null;
    }>;
    return rows.map(row => ({
      projectId: row.project_id,
      workerId: row.worker_id,
      title: row.title,
      deliveryState: businessDeliveryStateSchema.catch('none').parse(row.delivery_state ?? 'none'),
    }));
  }

  activeBusinessSummaryForWorker(
    projectId: string,
    workerActorId: string,
  ): { id: string; title: string; deliveryState: BusinessDeliveryState } | null {
    if (!this.db.isAvailable()) return null;
    const deliveryColumn = this.db.dbSchemaVersion >= 8 ? 'bt.delivery_state' : "'none'";
    const row = this.db.prepare(`
      SELECT bt.id, bt.title, ${deliveryColumn} AS delivery_state
      FROM business_tasks bt
      WHERE bt.project_id = ?
        AND bt.lifecycle_kind = 'active'
        AND (
          bt.id = (SELECT a.business_task_id FROM actors a WHERE a.id = ?)
          OR EXISTS (
            SELECT 1
            FROM business_task_events e
            WHERE e.business_task_id = bt.id
              AND e.event_kind = 'assigned'
              AND e.worker_actor_id = ?
          )
        )
      ORDER BY bt.created_at ASC, bt.rowid ASC
      LIMIT 1
    `).get(projectId, workerActorId, workerActorId) as {
      id: string;
      title: string;
      delivery_state: string | null;
    } | undefined;
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      deliveryState: businessDeliveryStateSchema.catch('none').parse(row.delivery_state ?? 'none'),
    };
  }

  getBusinessTask(projectId: string, businessTaskId: BusinessTask['id']): BusinessTask {
    const raw = this.db.prepare('SELECT * FROM business_tasks WHERE project_id = ? AND id = ?').get(projectId, businessTaskId);
    if (!raw) throw new Error('Business task is not owned by this project');
    return this.hydrateBusinessTask(businessTaskRowSchema.parse(raw));
  }

  findBusinessTask(businessTaskId: string): BusinessTask | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM business_tasks WHERE id = ?').get(businessTaskIdSchema.parse(businessTaskId));
    return raw ? this.hydrateBusinessTask(businessTaskRowSchema.parse(raw)) : null;
  }

  createBusinessTask(
    projectId: string,
    coordinatorTaskId: string,
    source: BusinessSource,
    options?: { trustLevel?: TrustLevel; trustSource?: TrustSource; trustUpdatedAt?: number | null },
  ): BusinessTask {
    const identity = JSON.stringify(businessSourceIdentity(source));
    const existingRaw = this.db.prepare('SELECT * FROM business_tasks WHERE project_id = ? AND source_identity = ?')
      .get(projectId, identity);
    if (existingRaw) {
      const existing = this.hydrateBusinessTask(businessTaskRowSchema.parse(existingRaw));
      if (sameBusinessSource(existing.source, source)) return existing;
    }
    const at = Date.now();
    const trustLevel = trustLevelSchema.parse(options?.trustLevel ?? 'supervised');
    const trustSource = trustSourceSchema.parse(options?.trustSource ?? 'project_default');
    const trustUpdatedAt = options?.trustUpdatedAt !== undefined
      ? (options.trustUpdatedAt === null ? null : epochMillisecondsSchema.parse(options.trustUpdatedAt))
      : (trustSource === 'manual_override' ? at : null);
    const title = businessTaskTitle(source);
    const id = `business:${createHash('sha256').update(JSON.stringify([projectId, ...businessSourceIdentity(source)])).digest('hex')}` as BusinessTask['id'];
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO business_tasks (
          id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
          lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
          version, trust_level, trust_source, trust_updated_at, delivery_state, delivery_state_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, 'Registered by coordinator', ?, ?, 1, ?, ?, ?, 'none', NULL, ?, ?)
      `).run(
        id, projectId, coordinatorTaskId, title, source.kind, identity, JSON.stringify(source),
        at, coordinatorTaskId, trustLevel, trustSource, trustUpdatedAt, at, at,
      );
      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
        ) VALUES (?, 1, 'created', NULL, NULL, NULL, NULL, ?, ?)
      `).run(id, coordinatorTaskId, at);
    });
    return this.getBusinessTask(projectId, id);
  }

  updateBusinessTaskTrust(
    businessTaskId: string,
    trustLevel: TrustLevel,
    trustSource: TrustSource,
    now = Date.now(),
  ): BusinessTask {
    const id = businessTaskIdSchema.parse(businessTaskId);
    const level = trustLevelSchema.parse(trustLevel);
    const source = trustSourceSchema.parse(trustSource);
    const at = epochMillisecondsSchema.parse(now);
    const result = this.db.prepare(`
      UPDATE business_tasks
      SET trust_level = ?, trust_source = ?, trust_updated_at = ?, updated_at = ?
      WHERE id = ?
    `).run(level, source, at, at, id);
    if (result.changes !== 1) {
      throw new Error(`Unknown business task: ${id}`);
    }
    const raw = this.db.prepare('SELECT * FROM business_tasks WHERE id = ?').get(id);
    if (!raw) throw new Error(`Unknown business task: ${id}`);
    return this.hydrateBusinessTask(businessTaskRowSchema.parse(raw));
  }

  assignBusinessTask(projectId: string, businessTaskId: BusinessTask['id'], workerTaskId: string, authorTaskId: string): BusinessTask {
    const task = this.getBusinessTask(projectId, businessTaskId);
    const assignedRow = this.db.prepare('SELECT business_task_id FROM actors WHERE id = ?').get(workerTaskId) as
      | { business_task_id: string | null }
      | undefined;
    if (assignedRow?.business_task_id && assignedRow.business_task_id !== task.id) {
      throw new Error('Worker is already assigned to another business task');
    }
    if (task.workerTaskIds.includes(workerTaskId)) return task;
    if (task.lifecycle.kind !== 'active') throw new Error('Business task is historical; explicitly reopen it first');
    const at = Date.now();
    const nextVersion = task.version + 1;
    this.db.transaction(() => {
      this.actors.assignBusinessTask(workerTaskId, task.id);
      const workerCompletion = this.actors.readCompletion(workerTaskId);
      const workerIsDeliveryReady =
        workerCompletion.lifecycle.kind === 'completed'
        && workerCompletion.lifecycle.outcome === 'delivered'
        && workerCompletion.lifecycle.deliveryReady;
      const hasBlockingWorker = this.db.prepare(`
        SELECT 1 FROM actors
        WHERE business_task_id = ?
          AND (
            completion_state = 'open'
            OR lifecycle_status IN ('running', 'pending', 'paused', 'failed')
            OR execution_status IN ('running', 'interrupted', 'failed')
          )
        LIMIT 1
      `).get(task.id) !== undefined;
      if (workerIsDeliveryReady && !hasBlockingWorker) {
        const readyAt = workerCompletion.lifecycle.kind === 'completed' ? workerCompletion.lifecycle.at : at;
        this.db.prepare(`
          UPDATE business_tasks
          SET version = ?, delivery_state = 'queued', delivery_state_at = ?, updated_at = ?
          WHERE id = ?
        `).run(nextVersion, readyAt, at, task.id);
      } else {
        this.db.prepare(`
          UPDATE business_tasks
          SET version = ?, delivery_state = 'none', delivery_state_at = NULL, updated_at = ?
          WHERE id = ?
        `).run(nextVersion, at, task.id);
      }
      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
        ) VALUES (?, ?, 'assigned', ?, NULL, NULL, NULL, ?, ?)
      `).run(task.id, nextVersion, workerTaskId, authorTaskId, at);
    });
    return this.getBusinessTask(projectId, task.id);
  }

  setBusinessTaskLifecycle(
    projectId: string,
    businessTaskId: BusinessTask['id'],
    expectedVersion: number,
    change: z.infer<typeof businessLifecycleChangeSchema>,
    authorTaskId: string,
  ): BusinessTask {
    const task = this.getBusinessTask(projectId, businessTaskId);
    if (task.version !== expectedVersion) throw new Error('Business task version conflict');
    const at = Date.now();
    const nextVersion = task.version + 1;
    const outcome = change.kind === 'historical' ? change.outcome : null;
    const nextDeliveryState = change.kind === 'active' ? (change.deliveryState ?? 'none') : 'none';
    const nextDeliveryStateAt = nextDeliveryState === 'none' ? null : at;
    this.db.transaction(() => {
      if (nextDeliveryState === 'queued') {
        const hasOpenDecision = this.db.prepare(
          "SELECT 1 FROM decision_interrupts WHERE business_task_id = ? AND status = 'open' LIMIT 1",
        ).get(task.id) !== undefined;
        if (hasOpenDecision) {
          throw new Error('Cannot mark business task as queued for delivery while a decision interrupt is open');
        }
        const workerCount = (this.db.prepare(
          'SELECT count(*) AS count FROM actors WHERE business_task_id = ?',
        ).get(task.id) as { count: number }).count;
        if (workerCount === 0) {
          throw new Error('Cannot mark business task as queued for delivery without a completed Worker');
        }
        const hasBlockingWorker = this.db.prepare(`
          SELECT 1 FROM actors
          WHERE business_task_id = ?
            AND (
              completion_state = 'open'
              OR lifecycle_status IN ('running', 'pending', 'paused', 'failed')
              OR execution_status IN ('running', 'interrupted', 'failed')
            )
          LIMIT 1
        `).get(task.id) !== undefined;
        if (hasBlockingWorker) {
          throw new Error('Cannot mark business task as queued for delivery while a Worker is still open or active');
        }
        const hasReadyDeliveryWorker = this.db.prepare(`
          SELECT 1 FROM actors a
          WHERE a.business_task_id = ?
            AND a.completion_state = 'delivered'
            AND EXISTS (
              SELECT 1 FROM actor_completions ac
              WHERE ac.actor_id = a.id
                AND ac.completed_at = (SELECT MAX(ac2.completed_at) FROM actor_completions ac2 WHERE ac2.actor_id = a.id)
                AND ac.outcome = 'delivered'
                AND ac.delivery_ready = 1
            )
          LIMIT 1
        `).get(task.id) !== undefined;
        if (!hasReadyDeliveryWorker) {
          throw new Error('Cannot mark business task as queued for delivery without a delivery-ready completed Worker');
        }
      }
      this.db.prepare(`
        UPDATE business_tasks
        SET lifecycle_kind = ?, lifecycle_outcome = ?, lifecycle_summary = ?,
            lifecycle_at = ?, lifecycle_author_actor_id = ?, version = ?,
            delivery_state = ?, delivery_state_at = ?, updated_at = ?
        WHERE id = ?
      `).run(change.kind, outcome, change.summary, at, authorTaskId, nextVersion, nextDeliveryState, nextDeliveryStateAt, at, task.id);
      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
        ) VALUES (?, ?, 'lifecycle', NULL, ?, ?, ?, ?, ?)
      `).run(task.id, nextVersion, change.kind, outcome, change.summary, authorTaskId, at);
    });
    return this.getBusinessTask(projectId, task.id);
  }

  markBusinessTasksDeliveryDispatched(
    projectId: string,
    businessTaskIds: readonly BusinessTask['id'][],
    at = Date.now(),
  ): void {
    if (businessTaskIds.length === 0) return;
    const timestamp = epochMillisecondsSchema.parse(at);
    this.db.transaction(() => {
      const stmt = this.db.prepare(`
        UPDATE business_tasks
        SET delivery_state = 'dispatched',
            delivery_state_at = ?,
            updated_at = CASE WHEN updated_at > ? THEN updated_at ELSE ? END
        WHERE project_id = ? AND id = ? AND lifecycle_kind = 'active'
      `);
      for (const id of businessTaskIds) {
        stmt.run(timestamp, timestamp, timestamp, projectId, id);
      }
    });
  }
}
