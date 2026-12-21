import type { Config } from '../config.js';
import { criteriaSchema, type ProjectConfig, type SourceComment } from '../domain.js';
import {
  matchGitHubCommentNoise,
  mergeGitHubCommentFilterRules,
  type GitHubCommentNoiseRule,
} from '../github-filter.js';
import { GitHubRateLimitError, type GitHubPort } from '../ports.js';
import type { ActiveTrackedIssue, ControlPlaneStore } from '../storage/index.js';
import type { ProjectCommandService } from '../control/project-commands.js';

export interface GitHubFilteredCommentAuditEntry {
  readonly at: number;
  readonly projectId: string;
  readonly repository: string;
  readonly issueId: string;
  readonly commentId: string;
  readonly author: string;
  readonly rule: GitHubCommentNoiseRule;
  readonly matched: string;
  readonly url: string;
}

export interface GitHubRepositoryNoiseFilterStats {
  readonly projectId: string;
  readonly repository: string;
  readonly total: number;
  readonly ignoreAuthors: number;
  readonly ignoreCommentPatterns: number;
}

export interface GitHubNoiseFilterStats {
  readonly totalFiltered: number;
  readonly byRule: Readonly<Record<GitHubCommentNoiseRule, number>>;
  readonly byRepository: readonly GitHubRepositoryNoiseFilterStats[];
  readonly recent: readonly GitHubFilteredCommentAuditEntry[];
}

export interface GitHubIngressOptions {
  readonly onFilteredComment?: (entry: GitHubFilteredCommentAuditEntry) => void;
}

const FILTERED_AUDIT_RETENTION_LIMIT = 200;
const FILTERED_DEDUPE_CACHE_LIMIT = 2_000;

interface RepoSyncState {
  issuesHighWaterMs: number | null;
  issuesSince: string | null;
  commentsHighWaterMs: number | null;
  commentsSince: string | null;
}

const INCREMENTAL_OVERLAP_MS = 2_000;
const COMMENTS_INIT_BACKTRACK_MS = 60_000;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function parseIsoTimestampMs(value: string): number | null {
  if (!ISO_TIMESTAMP_RE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isoAt(ms: number): string {
  return new Date(Math.max(0, ms)).toISOString();
}

function maxTimestamp(current: number | null, candidate: number | null): number | null {
  if (candidate === null) return current;
  return current === null || candidate > current ? candidate : current;
}

function repoScopeKey(projectId: string, repository: string): string {
  return `${projectId}\0${repository.toLowerCase()}`;
}

function issueScopeKey(projectId: string, issueId: string): string {
  return `${projectId}\0${issueId}`;
}

export class GitHubIngress {
  private collecting: Promise<void> | null = null;
  private readonly repoStates = new Map<string, RepoSyncState>();
  private readonly hydratedCommentIssues = new Set<string>();
  private readonly seenFilteredCommentKeys = new Set<string>();
  private totalFilteredComments = 0;
  private readonly filteredByRule: Record<GitHubCommentNoiseRule, number> = {
    ignoreAuthors: 0,
    ignoreCommentPatterns: 0,
  };
  private readonly filteredByRepo = new Map<string, {
    projectId: string;
    repository: string;
    total: number;
    ignoreAuthors: number;
    ignoreCommentPatterns: number;
  }>();
  private readonly recentFilteredAudit: GitHubFilteredCommentAuditEntry[] = [];

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly github: GitHubPort,
    private readonly projects: ProjectCommandService,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly options?: GitHubIngressOptions,
  ) {}

  noiseFilterStats(): GitHubNoiseFilterStats {
    return {
      totalFiltered: this.totalFilteredComments,
      byRule: { ...this.filteredByRule },
      byRepository: [...this.filteredByRepo.values()].map(entry => ({ ...entry })),
      recent: this.recentFilteredAudit.map(entry => ({ ...entry })),
    };
  }

  private recordFilteredCommentAudit(
    projectId: string,
    repository: string,
    comment: SourceComment,
    rule: GitHubCommentNoiseRule,
    matched: string,
  ): void {
    const dedupeKey = `${projectId}\0${comment.id}\0${comment.updatedAt}\0${rule}\0${matched}`;
    if (this.seenFilteredCommentKeys.has(dedupeKey)) {
      return;
    }
    if (this.seenFilteredCommentKeys.size >= FILTERED_DEDUPE_CACHE_LIMIT) {
      const oldest = this.seenFilteredCommentKeys.values().next().value;
      if (oldest !== undefined) this.seenFilteredCommentKeys.delete(oldest);
    }
    this.seenFilteredCommentKeys.add(dedupeKey);

    this.totalFilteredComments += 1;
    this.filteredByRule[rule] += 1;

    const repoKey = repoScopeKey(projectId, repository);
    let repoStats = this.filteredByRepo.get(repoKey);
    if (!repoStats) {
      repoStats = { projectId, repository, total: 0, ignoreAuthors: 0, ignoreCommentPatterns: 0 };
      this.filteredByRepo.set(repoKey, repoStats);
    }
    repoStats.total += 1;
    repoStats[rule] += 1;

    const entry: GitHubFilteredCommentAuditEntry = {
      at: Date.now(),
      projectId,
      repository,
      issueId: comment.sourceId,
      commentId: comment.id,
      author: comment.author,
      rule,
      matched,
      url: comment.url,
    };
    this.recentFilteredAudit.push(entry);
    if (this.recentFilteredAudit.length > FILTERED_AUDIT_RETENTION_LIMIT) {
      this.recentFilteredAudit.shift();
    }
    try {
      this.options?.onFilteredComment?.(entry);
    } catch (error) {
      this.reportProblem(`github-filter-audit:${projectId}`, error);
    }
  }

  private ingestComment(project: ProjectConfig, repositoryName: string, comment: SourceComment): void {
    const repo = project.repositories.find(candidate => candidate.name.toLowerCase() === repositoryName.toLowerCase());
    const rules = mergeGitHubCommentFilterRules(project.githubFilter, repo?.criteria);
    const noiseMatch = matchGitHubCommentNoise(comment, rules);
    if (noiseMatch) {
      this.recordFilteredCommentAudit(project.id, repositoryName, comment, noiseMatch.rule, noiseMatch.matched);
      return;
    }
    this.projects.recordGitHubComment(project.id, comment);
  }

  async collect(): Promise<void> {
    if (this.collecting) return this.collecting;
    const work = this.collectSources();
    this.collecting = work;
    try { await work; } finally { this.collecting = null; }
  }

  private getRepoState(key: string): RepoSyncState {
    let state = this.repoStates.get(key);
    if (!state) {
      state = {
        issuesHighWaterMs: null,
        issuesSince: null,
        commentsHighWaterMs: null,
        commentsSince: null,
      };
      this.repoStates.set(key, state);
    }
    return state;
  }

  private pruneHydratedIssues(projectId: string, retainedIds: Set<string>): void {
    const prefix = `${projectId}\0`;
    for (const key of this.hydratedCommentIssues) {
      if (key.startsWith(prefix) && !retainedIds.has(key.slice(prefix.length))) {
        this.hydratedCommentIssues.delete(key);
      }
    }
  }

  private async collectSources(): Promise<void> {
    await this.projects.ensure();
    const observed = new Set<string>();
    const cleanIncrementalRepos = new Set<string>();
    const projectCriteria = criteriaSchema.parse({ states: ['open', 'closed'], taskTypes: null });

    for (const project of this.config.projects) {
      for (const repository of project.repositories) {
        const scopeKey = repoScopeKey(project.id, repository.name);
        const state = this.getRepoState(scopeKey);
        const since = state.issuesSince;
        let maxUpdatedMs: number | null = null;
        try {
          const listOptions = since !== null ? { since } : undefined;
          for await (const source of this.github.list({ name: repository.name, criteria: projectCriteria }, listOptions)) {
            observed.add(issueScopeKey(project.id, source.id));
            maxUpdatedMs = maxTimestamp(maxUpdatedMs, parseIsoTimestampMs(source.updatedAt));
            await this.projects.recordGitHubIssue(source, project);
          }
          if (since !== null) {
            cleanIncrementalRepos.add(scopeKey);
          }
          if (maxUpdatedMs !== null && (state.issuesHighWaterMs === null || maxUpdatedMs > state.issuesHighWaterMs)) {
            state.issuesHighWaterMs = maxUpdatedMs;
            state.issuesSince = isoAt(maxUpdatedMs - INCREMENTAL_OVERLAP_MS);
          }
        } catch (error) {
          this.reportProblem(`github:${repository.name}`, error);
          if (error instanceof GitHubRateLimitError) return;
        }
      }
    }

    await this.refreshTrackedIssues(observed, cleanIncrementalRepos);
  }

  private async refreshTrackedIssues(observed: Set<string>, cleanIncrementalRepos: Set<string>): Promise<void> {
    for (const config of this.config.projects) {
      const activeIssues = this.store.projects.activeTrackedIssues(config.id);
      const retainedActiveIds = new Set(activeIssues.map(issue => issue.id));
      const stillActive: ActiveTrackedIssue[] = [];

      for (const issue of activeIssues) {
        const scopeKey = repoScopeKey(config.id, issue.repository);
        const needsFallbackGet = !observed.has(issueScopeKey(config.id, issue.id)) && !cleanIncrementalRepos.has(scopeKey);
        if (!needsFallbackGet) {
          stillActive.push(issue);
          continue;
        }
        try {
          const latest = await this.github.get(issue.repository, issue.number);
          await this.projects.recordGitHubIssue(latest, config);
          if (latest.state === 'closed') {
            retainedActiveIds.delete(issue.id);
            continue;
          }
          stillActive.push({
            id: issue.id,
            repository: issue.repository,
            number: issue.number,
            updatedAt: latest.updatedAt,
          });
        } catch (error) {
          if (error instanceof GitHubRateLimitError) {
            this.reportProblem(`github:${issue.repository}`, error);
            return;
          }
          this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
        }
      }

      this.pruneHydratedIssues(config.id, retainedActiveIds);

      const byRepo = new Map<string, { repository: string; issues: ActiveTrackedIssue[] }>();
      for (const issue of stillActive) {
        const key = repoScopeKey(config.id, issue.repository);
        let group = byRepo.get(key);
        if (!group) {
          group = { repository: issue.repository, issues: [] };
          byRepo.set(key, group);
        }
        group.issues.push(issue);
      }

      for (const [scopeKey, group] of byRepo) {
        const state = this.getRepoState(scopeKey);
        const preHydratedIssues = group.issues.filter(issue => this.hydratedCommentIssues.has(issueScopeKey(config.id, issue.id)));
        const unhydratedIssues = group.issues.filter(issue => !this.hydratedCommentIssues.has(issueScopeKey(config.id, issue.id)));
        let maxHydratedCommentMs: number | null = null;
        let hydratedAny = false;

        for (const issue of unhydratedIssues) {
          try {
            for await (const comment of this.github.comments(issue.repository, issue.number, { sourceId: issue.id })) {
              maxHydratedCommentMs = maxTimestamp(maxHydratedCommentMs, parseIsoTimestampMs(comment.updatedAt));
              this.ingestComment(config, issue.repository, comment);
            }
            this.hydratedCommentIssues.add(issueScopeKey(config.id, issue.id));
            hydratedAny = true;
          } catch (error) {
            if (error instanceof GitHubRateLimitError) {
              this.reportProblem(`github:${issue.repository}`, error);
              return;
            }
            this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
          }
        }

        if (this.github.repositoryComments && preHydratedIssues.length > 0 && state.commentsSince !== null) {
          const activeByNumber = new Map(group.issues.map(issue => [issue.number, issue]));
          let maxCommentMs: number | null = null;
          try {
            for await (const comment of this.github.repositoryComments(group.repository, { since: state.commentsSince })) {
              maxCommentMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(comment.updatedAt));
              const target = activeByNumber.get(comment.issueNumber);
              if (!target) continue;
              this.ingestComment(config, target.repository, {
                id: comment.id,
                sourceId: target.id,
                url: comment.url,
                author: comment.author,
                body: comment.body,
                createdAt: comment.createdAt,
                updatedAt: comment.updatedAt,
              });
            }
            if (maxCommentMs !== null && (state.commentsHighWaterMs === null || maxCommentMs > state.commentsHighWaterMs)) {
              state.commentsHighWaterMs = maxCommentMs;
              state.commentsSince = isoAt(maxCommentMs - INCREMENTAL_OVERLAP_MS);
            }
          } catch (error) {
            this.reportProblem(`github:${group.repository}:comments`, error);
            if (error instanceof GitHubRateLimitError) return;
          }
        } else if (preHydratedIssues.length > 0) {
          let maxCommentMs: number | null = null;
          let allSucceeded = true;
          for (const issue of preHydratedIssues) {
            try {
              const options = state.commentsSince !== null
                ? { sourceId: issue.id, since: state.commentsSince }
                : { sourceId: issue.id };
              for await (const comment of this.github.comments(issue.repository, issue.number, options)) {
                maxCommentMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(comment.updatedAt));
                this.ingestComment(config, issue.repository, comment);
              }
            } catch (error) {
              allSucceeded = false;
              if (error instanceof GitHubRateLimitError) {
                this.reportProblem(`github:${issue.repository}`, error);
                return;
              }
              this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
            }
          }
          if (allSucceeded && maxCommentMs !== null && (state.commentsHighWaterMs === null || maxCommentMs > state.commentsHighWaterMs)) {
            state.commentsHighWaterMs = maxCommentMs;
            state.commentsSince = isoAt(maxCommentMs - INCREMENTAL_OVERLAP_MS);
          }
        }

        if (state.commentsSince === null && hydratedAny) {
          let baseMs = maxTimestamp(state.issuesHighWaterMs, maxHydratedCommentMs);
          for (const issue of group.issues) {
            baseMs = maxTimestamp(baseMs, parseIsoTimestampMs(issue.updatedAt));
          }
          if (baseMs !== null) {
            state.commentsHighWaterMs = baseMs;
            state.commentsSince = isoAt(baseMs - COMMENTS_INIT_BACKTRACK_MS);
          }
        }
      }
    }
  }

  async close(): Promise<void> {
    await this.collecting;
  }
}
