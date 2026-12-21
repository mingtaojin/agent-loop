import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  businessChangeSchema,
  businessLifecycleChangeSchema,
  businessSourceIdentity,
  businessSourceSchema,
  businessTaskIdSchema,
  businessTaskSchema,
  businessTaskTitle,
  decisionIdSchema,
  decisionResolutionSchema,
  decisionStatusSchema,
  idSchema,
  ledgerCommentSchema,
  ledgerSourceSchema,
  projectConfigSchema,
  projectDecisionSchema,
  projectStateSchema,
  recordRequestSchema,
  sameBusinessSource,
  sourceSchema,
  type BusinessSource,
  type BusinessTask,
  type DecisionOption,
  type DecisionResolution,
  type DecisionStatus,
  type ProjectConfig,
  type ProjectDecision,
  type ProjectRouting,
  type ProjectState,
  type Source,
  type SourceComment,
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

const recordInputSchema = recordRequestSchema.extend({ authorTaskId: idSchema });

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

  activeTrackedIssues(projectId: string): ActiveTrackedIssue[] {
    if (!this.db.isAvailable()) return [];
    const id = idSchema.parse(projectId);
    const rows = this.db.prepare(`
      SELECT pi.issue_id, pi.repository, pi.number, pi.updated_at
      FROM project_issues pi
      WHERE pi.project_id = ?
        AND pi.match_status = 'tracked'
        AND pi.state = 'open'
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
    const existingRaw = this.db.prepare(
      'SELECT * FROM project_records WHERE project_id = ? AND author_actor_id = ? AND request_id = ?',
    ).get(projectId, request.authorTaskId, request.requestId);
    if (existingRaw) {
      const existing = recordRowSchema.parse(existingRaw);
      const existingScope = existing.scope_kind === 'task'
        ? { kind: 'task' as const, taskId: existing.scope_actor_id! }
        : { kind: existing.scope_kind };
      if (existing.record_key !== request.key || existing.text !== request.text || existing.version !== request.expectedVersion + 1
        || !isDeepStrictEqual(existingScope, scope)) {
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
        project_id, version, request_id, author_actor_id, scope_kind, scope_actor_id, record_key, text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  private parseBusinessEventRow(raw: unknown): BusinessTask['history'][number] {
    const ev = raw as {
      business_task_id: string;
      version: number;
      event_kind: 'created' | 'assigned' | 'lifecycle';
      worker_actor_id: string | null;
      lifecycle_kind: 'active' | 'historical' | null;
      lifecycle_outcome: 'delivered' | 'terminated' | null;
      lifecycle_summary: string | null;
      author_actor_id: string;
      at: number;
    };
    if (ev.event_kind === 'created') {
      return { kind: 'created', version: 1, at: ev.at, authorTaskId: ev.author_actor_id };
    }
    if (ev.event_kind === 'assigned') {
      return { kind: 'assigned', version: ev.version, taskId: ev.worker_actor_id!, at: ev.at, authorTaskId: ev.author_actor_id };
    }
    const lifecycle = ev.lifecycle_kind === 'historical'
      ? { kind: 'historical' as const, outcome: ev.lifecycle_outcome!, summary: ev.lifecycle_summary!, at: ev.at, authorTaskId: ev.author_actor_id }
      : { kind: 'active' as const, summary: ev.lifecycle_summary!, at: ev.at, authorTaskId: ev.author_actor_id };
    return { kind: 'lifecycle', version: ev.version, lifecycle, at: ev.at, authorTaskId: ev.author_actor_id };
  }

  private hydrateBusinessTask(
    row: z.infer<typeof businessTaskRowSchema>,
    prefetchedEvents?: BusinessTask['history'],
  ): BusinessTask {
    const events = prefetchedEvents ?? this.db.prepare(
      'SELECT * FROM business_task_events WHERE business_task_id = ? ORDER BY version ASC',
    ).all(row.id).map(raw => this.parseBusinessEventRow(businessEventRowSchema.parse(raw)));
    const workerTaskIds = events.flatMap(ev => ev.kind === 'assigned' ? [ev.taskId] : []);
    const lifecycle = row.lifecycle_kind === 'historical'
      ? { kind: 'historical' as const, outcome: row.lifecycle_outcome!, summary: row.lifecycle_summary, at: row.lifecycle_at, authorTaskId: row.lifecycle_author_actor_id }
      : { kind: 'active' as const, summary: row.lifecycle_summary, at: row.lifecycle_at, authorTaskId: row.lifecycle_author_actor_id };
    return {
      id: row.id as BusinessTask['id'],
      projectId: row.project_id,
      coordinatorTaskId: row.coordinator_actor_id,
      title: row.title,
      source: JSON.parse(row.source_json) as BusinessSource,
      workerTaskIds,
      lifecycle,
      version: row.version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      history: events,
    };
  }

  listBusinessTasks(projectId: string): BusinessTask[] {
    if (!this.db.isAvailable()) return [];
    const taskRows = this.db.prepare('SELECT * FROM business_tasks WHERE project_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(projectId) as z.infer<typeof businessTaskRowSchema>[];
    if (!taskRows.length) return [];
    const eventRows = this.db.prepare(`
      SELECT e.*
      FROM business_task_events e
      JOIN business_tasks b ON b.id = e.business_task_id
      WHERE b.project_id = ?
      ORDER BY e.business_task_id ASC, e.version ASC
    `).all(projectId) as Array<{ business_task_id: string }>;
    const eventsByTask = new Map<string, BusinessTask['history']>();
    for (const raw of eventRows) {
      const parsed = this.parseBusinessEventRow(raw);
      const list = eventsByTask.get(raw.business_task_id);
      if (list) list.push(parsed);
      else eventsByTask.set(raw.business_task_id, [parsed]);
    }
    return taskRows.map(row => this.hydrateBusinessTask(row, eventsByTask.get(row.id) ?? []));
  }

  listAllBusinessTasksByProject(): Map<string, BusinessTask[]> {
    const grouped = new Map<string, BusinessTask[]>();
    if (!this.db.isAvailable()) return grouped;
    const taskRows = this.db.prepare('SELECT * FROM business_tasks ORDER BY created_at ASC, rowid ASC')
      .all() as z.infer<typeof businessTaskRowSchema>[];
    if (!taskRows.length) return grouped;
    const eventRows = this.db.prepare(
      'SELECT * FROM business_task_events ORDER BY business_task_id ASC, version ASC',
    ).all() as Array<{ business_task_id: string }>;
    const eventsByTask = new Map<string, BusinessTask['history']>();
    for (const raw of eventRows) {
      const parsed = this.parseBusinessEventRow(raw);
      const list = eventsByTask.get(raw.business_task_id);
      if (list) list.push(parsed);
      else eventsByTask.set(raw.business_task_id, [parsed]);
    }
    for (const row of taskRows) {
      const task = this.hydrateBusinessTask(row, eventsByTask.get(row.id) ?? []);
      const list = grouped.get(task.projectId);
      if (list) list.push(task);
      else grouped.set(task.projectId, [task]);
    }
    return grouped;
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

  createBusinessTask(projectId: string, coordinatorTaskId: string, source: BusinessSource): BusinessTask {
    const identity = JSON.stringify(businessSourceIdentity(source));
    const existingRaw = this.db.prepare('SELECT * FROM business_tasks WHERE project_id = ? AND source_identity = ?')
      .get(projectId, identity);
    if (existingRaw) {
      const existing = this.hydrateBusinessTask(businessTaskRowSchema.parse(existingRaw));
      if (sameBusinessSource(existing.source, source)) return existing;
    }
    const at = Date.now();
    const title = businessTaskTitle(source);
    const id = `business:${createHash('sha256').update(JSON.stringify([projectId, ...businessSourceIdentity(source)])).digest('hex')}` as BusinessTask['id'];
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO business_tasks (
          id, project_id, coordinator_actor_id, title, source_kind, source_identity, source_json,
          lifecycle_kind, lifecycle_outcome, lifecycle_summary, lifecycle_at, lifecycle_author_actor_id,
          version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', NULL, 'Registered by coordinator', ?, ?, 1, ?, ?)
      `).run(id, projectId, coordinatorTaskId, title, source.kind, identity, JSON.stringify(source), at, coordinatorTaskId, at, at);
      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
        ) VALUES (?, 1, 'created', NULL, NULL, NULL, NULL, ?, ?)
      `).run(id, coordinatorTaskId, at);
    });
    return this.getBusinessTask(projectId, id);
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
      this.db.prepare('UPDATE business_tasks SET version = ?, updated_at = ? WHERE id = ?').run(nextVersion, at, task.id);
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
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE business_tasks
        SET lifecycle_kind = ?, lifecycle_outcome = ?, lifecycle_summary = ?,
            lifecycle_at = ?, lifecycle_author_actor_id = ?, version = ?, updated_at = ?
        WHERE id = ?
      `).run(change.kind, outcome, change.summary, at, authorTaskId, nextVersion, at, task.id);
      this.db.prepare(`
        INSERT INTO business_task_events (
          business_task_id, version, event_kind, worker_actor_id, lifecycle_kind, lifecycle_outcome, lifecycle_summary, author_actor_id, at
        ) VALUES (?, ?, 'lifecycle', NULL, ?, ?, ?, ?, ?)
      `).run(task.id, nextVersion, change.kind, outcome, change.summary, authorTaskId, at);
    });
    return this.getBusinessTask(projectId, task.id);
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
}
