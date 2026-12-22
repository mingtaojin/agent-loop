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

const LIST_WATERMARK_OVERLAP_MS = 60_000;
const COMMENTS_INIT_BACKTRACK_MS = 60_000;
const FULL_RESYNC_INTERVAL_MS = 30 * 60_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 65 * 60_000;
const FILTERED_AUDIT_RETENTION_LIMIT = 200;
const FILTERED_DEDUPE_CACHE_LIMIT = 4_096;

export interface GitHubFilteredCommentAuditEntry {
  at: number;
  projectId: string;
  repository: string;
  issueId: string;
  commentId: string;
  author: string;
  rule: GitHubCommentNoiseRule;
  matched: string;
  url: string;
}

export interface GitHubNoiseFilterStats {
  totalFiltered: number;
  byRule: Record<GitHubCommentNoiseRule, number>;
  byRepository: Array<{
    projectId: string;
    repository: string;
    total: number;
    ignoreAuthors: number;
    ignoreCommentPatterns: number;
  }>;
  recent: GitHubFilteredCommentAuditEntry[];
}

export interface GitHubIngressOptions {
  onFilteredComment?: (entry: GitHubFilteredCommentAuditEntry) => void;
}

interface TrackedSnapshot {
  state: 'open' | 'closed';
  updatedAt: string;
}

interface RepoCommentSyncState {
  issuesHighWaterMs: number | null;
  commentsHighWaterMs: number | null;
  commentsSince: string | null;
}

function parseIsoTimestampMs(value: string): number | null {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function maxTimestamp(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function isoAt(ms: number): string {
  return new Date(Math.max(0, ms)).toISOString();
}

function issueScopeKey(projectId: string, issueId: string): string {
  return `${projectId}:${issueId}`;
}

function rateLimitRetryAt(error: unknown, nowMs: number): number | null {
  if (error instanceof GitHubRateLimitError) {
    return Math.min(Math.max(error.retryAtMs, nowMs + DEFAULT_RATE_LIMIT_BACKOFF_MS), nowMs + MAX_RATE_LIMIT_BACKOFF_MS);
  }
  if (error instanceof Error && /HTTP 429|rate limit|secondary rate/i.test(error.message)) {
    return nowMs + DEFAULT_RATE_LIMIT_BACKOFF_MS;
  }
  return null;
}

export class GitHubIngress {
  private collecting: Promise<void> | null = null;
  private readonly repoListSince = new Map<string, string>();
  private readonly repoLastFullSyncMs = new Map<string, number>();
  private readonly repoCommentState = new Map<string, RepoCommentSyncState>();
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
  private rateLimitedUntilMs = 0;

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly github: GitHubPort,
    private readonly projects: ProjectCommandService,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly now: () => number = () => Date.now(),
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

    const repoKey = `${projectId}:${repository.toLowerCase()}`;
    let repoStats = this.filteredByRepo.get(repoKey);
    if (!repoStats) {
      repoStats = { projectId, repository, total: 0, ignoreAuthors: 0, ignoreCommentPatterns: 0 };
      this.filteredByRepo.set(repoKey, repoStats);
    }
    repoStats.total += 1;
    repoStats[rule] += 1;

    const entry: GitHubFilteredCommentAuditEntry = {
      at: this.now(),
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

  private getRepoCommentState(repoKey: string): RepoCommentSyncState {
    let state = this.repoCommentState.get(repoKey);
    if (!state) {
      state = { issuesHighWaterMs: null, commentsHighWaterMs: null, commentsSince: null };
      this.repoCommentState.set(repoKey, state);
    }
    return state;
  }

  async collect(): Promise<void> {
    if (this.collecting) return this.collecting;
    const work = this.collectSources();
    this.collecting = work;
    try { await work; } finally { this.collecting = null; }
  }

  private pauseForRateLimit(error: unknown, nowMs: number): boolean {
    const retryAt = rateLimitRetryAt(error, nowMs);
    if (retryAt === null) return false;
    this.rateLimitedUntilMs = Math.max(this.rateLimitedUntilMs, retryAt);
    this.reportProblem('github:rate_limit', error);
    return true;
  }

  private async collectSources(): Promise<void> {
    const pollStartMs = this.now();
    if (pollStartMs < this.rateLimitedUntilMs) return;

    await this.projects.ensure();

    const beforeTrackedByProject = new Map<string, Map<string, TrackedSnapshot>>();
    for (const project of this.config.projects) {
      const map = new Map<string, TrackedSnapshot>();
      for (const issue of this.store.projects.trackedIssuesForSync(project.id)) {
        map.set(issue.id, { state: issue.state, updatedAt: issue.updatedAt });
      }
      beforeTrackedByProject.set(project.id, map);
    }

    const observed = new Set<string>();
    const incrementalRepos = new Set<string>();
    const projectCriteria = criteriaSchema.parse({ states: ['open', 'closed'], taskTypes: null });

    for (const project of this.config.projects) {
      for (const repository of project.repositories) {
        const repoKey = `${project.id}:${repository.name.toLowerCase()}`;
        const prevSince = this.repoListSince.get(repoKey);
        const lastFullMs = this.repoLastFullSyncMs.get(repoKey) ?? 0;
        const useIncremental = Boolean(prevSince) && (pollStartMs - lastFullMs) < FULL_RESYNC_INTERVAL_MS;
        const commentState = this.getRepoCommentState(repoKey);
        let maxUpdatedMs = 0;
        try {
          for await (const source of this.github.list(
            { name: repository.name, criteria: projectCriteria },
            useIncremental && prevSince ? { since: prevSince } : undefined,
          )) {
            observed.add(source.id);
            const parsedUpdated = parseIsoTimestampMs(source.updatedAt);
            if (parsedUpdated !== null && parsedUpdated > maxUpdatedMs) {
              maxUpdatedMs = parsedUpdated;
            }
            await this.projects.recordGitHubIssue(source, project);
          }
          if (maxUpdatedMs > 0) {
            commentState.issuesHighWaterMs = maxTimestamp(commentState.issuesHighWaterMs, maxUpdatedMs);
          }
          const anchorMs = Math.max(
            pollStartMs - LIST_WATERMARK_OVERLAP_MS,
            maxUpdatedMs > 0 ? maxUpdatedMs - LIST_WATERMARK_OVERLAP_MS : 0,
          );
          this.repoListSince.set(repoKey, new Date(anchorMs).toISOString());
          if (useIncremental) {
            incrementalRepos.add(repoKey);
          } else {
            this.repoLastFullSyncMs.set(repoKey, pollStartMs);
          }
          this.store.clearDiagnostics(`github:${repository.name}`, '%HTTP 403%', pollStartMs);
          this.store.clearDiagnostics('github:rate_limit', undefined, pollStartMs);
        } catch (error) {
          if (this.pauseForRateLimit(error, this.now())) return;
          this.reportProblem(`github:${repository.name}`, error);
        }
      }
    }
    await this.refreshTrackedIssues(observed, incrementalRepos, beforeTrackedByProject, pollStartMs);
  }

  private async refreshTrackedIssues(
    observed: Set<string>,
    incrementalRepos: Set<string>,
    beforeTrackedByProject: Map<string, Map<string, TrackedSnapshot>>,
    pollStartMs: number,
  ): Promise<void> {
    for (const config of this.config.projects) {
      const allTracked = this.store.projects.trackedIssuesForSync(config.id);
      if (allTracked.length === 0) {
        this.store.clearDiagnostics(`project:${config.id}:%`, '%HTTP 403%', pollStartMs);
        continue;
      }
      const activeIssues = this.store.projects.activeTrackedIssues(config.id);
      const beforeMap = beforeTrackedByProject.get(config.id);

      // Phase 1: Refresh state for open active tracked issues missed during full scans.
      for (const issue of activeIssues) {
        const repoKey = `${config.id}:${issue.repository.toLowerCase()}`;
        const usedIncremental = incrementalRepos.has(repoKey);
        const inObserved = observed.has(issue.id);
        const before = beforeMap?.get(issue.id);
        if (!inObserved && !usedIncremental && (!before || before.state === 'open')) {
          try {
            const refreshed = await this.github.get(issue.repository, issue.number);
            await this.projects.recordGitHubIssue(refreshed, config);
          } catch (error) {
            if (this.pauseForRateLimit(error, this.now())) return;
            this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
          }
        }
      }

      // Phase 2: Collect comments for still-open non-archived tracked issues (with repo-level aggregation)
      // plus any non-archived closed issues whose state or updatedAt changed on this poll.
      const stillActive = this.store.projects.activeTrackedIssues(config.id);
      const activeIds = new Set(stillActive.map(issue => issue.id));
      const byRepo = new Map<string, { repository: string; issues: ActiveTrackedIssue[] }>();
      for (const issue of stillActive) {
        const repoKey = `${config.id}:${issue.repository.toLowerCase()}`;
        let group = byRepo.get(repoKey);
        if (!group) {
          group = { repository: issue.repository, issues: [] };
          byRepo.set(repoKey, group);
        }
        group.issues.push(issue);
      }

      for (const [repoKey, group] of byRepo) {
        const state = this.getRepoCommentState(repoKey);
        const preHydrated = group.issues.filter(issue => this.hydratedCommentIssues.has(issueScopeKey(config.id, issue.id)));
        const unhydrated = group.issues.filter(issue => !this.hydratedCommentIssues.has(issueScopeKey(config.id, issue.id)));
        let maxHydratedCommentMs: number | null = null;
        let hydratedAny = false;

        for (const issue of unhydrated) {
          try {
            for await (const comment of this.github.comments(issue.repository, issue.number, { sourceId: issue.id })) {
              maxHydratedCommentMs = maxTimestamp(maxHydratedCommentMs, parseIsoTimestampMs(comment.updatedAt));
              this.ingestComment(config, issue.repository, comment);
            }
            this.hydratedCommentIssues.add(issueScopeKey(config.id, issue.id));
            hydratedAny = true;
          } catch (error) {
            if (this.pauseForRateLimit(error, this.now())) return;
            this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
          }
        }

        if (this.github.repositoryComments && preHydrated.length > 0 && state.commentsSince !== null) {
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
              state.commentsSince = isoAt(maxCommentMs - LIST_WATERMARK_OVERLAP_MS);
            }
          } catch (error) {
            if (this.pauseForRateLimit(error, this.now())) return;
            this.reportProblem(`github:${group.repository}:comments`, error);
          }
        } else if (preHydrated.length > 0) {
          let maxCommentMs: number | null = null;
          let allSucceeded = true;
          for (const issue of preHydrated) {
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
              if (this.pauseForRateLimit(error, this.now())) return;
              this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
            }
          }
          if (allSucceeded && maxCommentMs !== null && (state.commentsHighWaterMs === null || maxCommentMs > state.commentsHighWaterMs)) {
            state.commentsHighWaterMs = maxCommentMs;
            state.commentsSince = isoAt(maxCommentMs - LIST_WATERMARK_OVERLAP_MS);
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

      for (const issue of this.store.projects.trackedIssuesForSync(config.id)) {
        if (activeIds.has(issue.id) || issue.isPullRequest || issue.isHistorical) continue;
        const before = beforeMap?.get(issue.id);
        const isUnchangedClosed = issue.state === 'closed'
          && before !== undefined
          && before.state === 'closed'
          && before.updatedAt === issue.updatedAt;
        if (isUnchangedClosed) continue;
        try {
          for await (const comment of this.github.comments(issue.repository, issue.number, { sourceId: issue.id })) {
            this.ingestComment(config, issue.repository, comment);
          }
        } catch (error) {
          if (this.pauseForRateLimit(error, this.now())) return;
          this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
        }
      }

      this.store.clearDiagnostics(`project:${config.id}:%`, '%HTTP 403%', pollStartMs);
    }
  }

  async close(): Promise<void> {
    await this.collecting;
  }
}
