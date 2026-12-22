import type { Config } from '../config.js';
import { criteriaSchema } from '../domain.js';
import { GitHubRateLimitError, type GitHubPort } from '../ports.js';
import type { ControlPlaneStore } from '../storage/index.js';
import type { ProjectCommandService } from '../control/project-commands.js';

const LIST_WATERMARK_OVERLAP_MS = 60_000;
const FULL_RESYNC_INTERVAL_MS = 30 * 60_000;
const DEFAULT_RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 65 * 60_000;

interface TrackedSnapshot {
  state: 'open' | 'closed';
  updatedAt: string;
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
  private rateLimitedUntilMs = 0;

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly github: GitHubPort,
    private readonly projects: ProjectCommandService,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly now: () => number = () => Date.now(),
  ) {}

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

    // Snapshot pre-poll tracked state so closed issues without updatedAt changes skip redundant comment polls.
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
        let maxUpdatedMs = 0;
        try {
          for await (const source of this.github.list(
            { name: repository.name, criteria: projectCriteria },
            useIncremental && prevSince ? { since: prevSince } : undefined,
          )) {
            observed.add(source.id);
            const parsedUpdated = Date.parse(source.updatedAt);
            if (Number.isFinite(parsedUpdated) && parsedUpdated > maxUpdatedMs) {
              maxUpdatedMs = parsedUpdated;
            }
            await this.projects.recordGitHubIssue(source, project);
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
      const issues = this.store.projects.trackedIssuesForSync(config.id);
      if (issues.length === 0) continue;
      const beforeMap = beforeTrackedByProject.get(config.id);
      for (const issue of issues) {
        const repoKey = `${config.id}:${issue.repository.toLowerCase()}`;
        const usedIncremental = incrementalRepos.has(repoKey);
        const inObserved = observed.has(issue.id);
        const before = beforeMap?.get(issue.id);
        let currentState = issue.state;
        let currentUpdatedAt = issue.updatedAt;
        try {
          if (!inObserved && !usedIncremental && (currentState === 'open' || !before)) {
            const refreshed = await this.github.get(issue.repository, issue.number);
            currentState = refreshed.state;
            currentUpdatedAt = refreshed.updatedAt;
            await this.projects.recordGitHubIssue(refreshed, config);
          }

          if (issue.isPullRequest) continue;

          // Closed historical issues without any updatedAt/state transition need zero comment API calls.
          // If someone comments on or reopens a closed issue, GitHub bumps updated_at so list(since) catches it.
          const isUnchangedClosed = currentState === 'closed'
            && before !== undefined
            && before.state === 'closed'
            && before.updatedAt === currentUpdatedAt;
          if (isUnchangedClosed) continue;

          for await (const comment of this.github.comments(issue.repository, issue.number, { sourceId: issue.id })) {
            this.projects.recordGitHubComment(config.id, comment);
          }
        } catch (error) {
          if (this.pauseForRateLimit(error, this.now())) return;
          this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
        }
      }
      // Once a project completes refresh without rate-limiting, clear stale historical HTTP 403 rollups
      // recorded before this poll (any fresh non-rate-limit 403 written during this poll is preserved).
      this.store.clearDiagnostics(`project:${config.id}:%`, '%HTTP 403%', pollStartMs);
    }
  }

  async close(): Promise<void> {
    await this.collecting;
  }
}
