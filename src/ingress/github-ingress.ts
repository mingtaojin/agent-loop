import type { Config } from '../config.js';
import { criteriaSchema, type ProjectConfig, type Source, type SourceComment } from '../domain.js';
import {
  matchGitHubCommentNoise,
  mergeGitHubCommentFilterRules,
  type GitHubCommentNoiseRule,
} from '../github-filter.js';
import { GitHubRateLimitError, type GitHubPort, type GitHubRepositoryComment } from '../ports.js';
import type {
  ActiveTrackedIssue,
  ActiveWatchTarget,
  ControlPlaneStore,
  WatchingBusinessTaskSummary,
} from '../storage/index.js';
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
  readonly now?: () => number;
  readonly watchErrorRetryMs?: number;
}

export const WATCH_ERROR_RETRY_MS = 300_000;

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

function watchTargetScopeKey(projectId: string, repository: string, number: number): string {
  return `${projectId}\0${repository.toLowerCase()}#${number}`;
}

function commentScopeKey(projectId: string, commentId: string): string {
  return `${projectId}\0${commentId}`;
}

interface FetchedRepoCommentBatch {
  sinceMs: number | null;
  comments: GitHubRepositoryComment[];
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
  private readonly now: () => number;
  private readonly watchErrorRetryMs: number;

  constructor(
    private readonly config: Config,
    private readonly store: ControlPlaneStore,
    private readonly github: GitHubPort,
    private readonly projects: ProjectCommandService,
    private readonly reportProblem: (scope: string, error: unknown) => void,
    private readonly options?: GitHubIngressOptions,
  ) {
    this.now = options?.now ?? (() => Date.now());
    this.watchErrorRetryMs = options?.watchErrorRetryMs ?? WATCH_ERROR_RETRY_MS;
  }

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

  private ingestComment(
    project: ProjectConfig,
    repositoryName: string,
    comment: SourceComment,
    notifiedByIntakeComments: Set<string>,
  ): void {
    const repo = project.repositories.find(candidate => candidate.name.toLowerCase() === repositoryName.toLowerCase());
    const rules = mergeGitHubCommentFilterRules(project.githubFilter, repo?.criteria);
    const noiseMatch = matchGitHubCommentNoise(comment, rules);
    if (noiseMatch) {
      this.recordFilteredCommentAudit(project.id, repositoryName, comment, noiseMatch.rule, noiseMatch.matched);
      return;
    }
    if (this.projects.recordGitHubComment(project.id, comment)) {
      notifiedByIntakeComments.add(commentScopeKey(project.id, comment.id));
    }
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
    const observedSources = new Map<string, Source>();
    const cleanIncrementalRepos = new Set<string>();
    const notifiedByIntakeIssues = new Set<string>();
    const notifiedByIntakeComments = new Set<string>();
    const fetchedRepoComments = new Map<string, FetchedRepoCommentBatch>();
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
            const wKey = watchTargetScopeKey(project.id, source.repository, source.number);
            observedSources.set(wKey, source);
            maxUpdatedMs = maxTimestamp(maxUpdatedMs, parseIsoTimestampMs(source.updatedAt));
            if (await this.projects.recordGitHubIssue(source, project)) {
              notifiedByIntakeIssues.add(wKey);
            }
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

    const rateLimited = await this.refreshTrackedIssues(
      observed,
      observedSources,
      cleanIncrementalRepos,
      notifiedByIntakeIssues,
      notifiedByIntakeComments,
      fetchedRepoComments,
    );
    if (rateLimited) return;

    await this.syncExternalWatches(
      observedSources,
      cleanIncrementalRepos,
      fetchedRepoComments,
      notifiedByIntakeIssues,
      notifiedByIntakeComments,
    );
  }

  private async refreshTrackedIssues(
    observed: Set<string>,
    observedSources: Map<string, Source>,
    cleanIncrementalRepos: Set<string>,
    notifiedByIntakeIssues: Set<string>,
    notifiedByIntakeComments: Set<string>,
    fetchedRepoComments: Map<string, FetchedRepoCommentBatch>,
  ): Promise<boolean> {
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
          const wKey = watchTargetScopeKey(config.id, latest.repository, latest.number);
          observedSources.set(wKey, latest);
          if (await this.projects.recordGitHubIssue(latest, config)) {
            notifiedByIntakeIssues.add(wKey);
          }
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
            return true;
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
              this.ingestComment(config, issue.repository, comment, notifiedByIntakeComments);
            }
            this.hydratedCommentIssues.add(issueScopeKey(config.id, issue.id));
            hydratedAny = true;
          } catch (error) {
            if (error instanceof GitHubRateLimitError) {
              this.reportProblem(`github:${issue.repository}`, error);
              return true;
            }
            this.store.diagnostic(`project:${config.id}:${issue.id}`, error instanceof Error ? error.message : String(error));
          }
        }

        if (this.github.repositoryComments && preHydratedIssues.length > 0 && state.commentsSince !== null) {
          const activeByNumber = new Map(group.issues.map(issue => [issue.number, issue]));
          const requestSince = state.commentsSince;
          const repoComments: GitHubRepositoryComment[] = [];
          let maxCommentMs: number | null = null;
          try {
            for await (const comment of this.github.repositoryComments(group.repository, { since: requestSince })) {
              repoComments.push(comment);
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
              }, notifiedByIntakeComments);
            }
            fetchedRepoComments.set(scopeKey, {
              sinceMs: parseIsoTimestampMs(requestSince),
              comments: repoComments,
            });
            if (maxCommentMs !== null && (state.commentsHighWaterMs === null || maxCommentMs > state.commentsHighWaterMs)) {
              state.commentsHighWaterMs = maxCommentMs;
              state.commentsSince = isoAt(maxCommentMs - INCREMENTAL_OVERLAP_MS);
            }
          } catch (error) {
            this.reportProblem(`github:${group.repository}:comments`, error);
            if (error instanceof GitHubRateLimitError) return true;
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
                this.ingestComment(config, issue.repository, comment, notifiedByIntakeComments);
              }
            } catch (error) {
              allSucceeded = false;
              if (error instanceof GitHubRateLimitError) {
                this.reportProblem(`github:${issue.repository}`, error);
                return true;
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
    return false;
  }

  private async syncExternalWatches(
    observedSources: ReadonlyMap<string, Source>,
    cleanIncrementalRepos: ReadonlySet<string>,
    fetchedRepoComments: ReadonlyMap<string, FetchedRepoCommentBatch>,
    notifiedByIntakeIssues: ReadonlySet<string>,
    notifiedByIntakeComments: ReadonlySet<string>,
  ): Promise<void> {
    const now = this.now();

    for (const project of this.config.projects) {
      const targetMap = new Map<string, ActiveWatchTarget>();
      for (const target of this.store.projects.activeWatchTargets(project.id, now, this.watchErrorRetryMs)) {
        targetMap.set(`${target.repositoryNorm}#${target.number}`, target);
      }
      for (const terminalTarget of this.store.projects.reopenableTerminalWatchTargets(project.id)) {
        const refKey = `${terminalTarget.repositoryNorm}#${terminalTarget.number}`;
        if (targetMap.has(refKey)) continue;
        const observedSource = observedSources.get(watchTargetScopeKey(project.id, terminalTarget.repository, terminalTarget.number));
        if (observedSource && observedSource.state === 'open') {
          targetMap.set(refKey, terminalTarget);
        }
      }

      for (const target of targetMap.values()) {
        const wKey = watchTargetScopeKey(project.id, target.repository, target.number);
        const rKey = repoScopeKey(project.id, target.repository);
        const matchingRepo = project.repositories.find(candidate => candidate.name.toLowerCase() === target.repositoryNorm);
        const commentRules = mergeGitHubCommentFilterRules(project.githubFilter, matchingRepo?.criteria);

        try {
          let source: Source | null = observedSources.get(wKey) ?? null;
          if (source === null && !(target.syncStatus === 'active' && cleanIncrementalRepos.has(rKey))) {
            source = await this.github.get(target.repository, target.number);
          }

          if (target.revisionSeq === 0) {
            if (source === null) {
              source = await this.github.get(target.repository, target.number);
            }
            const baselineSource = source;
            const baselineComments: SourceComment[] = [];
            let maxCommentMs: number | null = null;
            for await (const comment of this.github.comments(baselineSource.repository, baselineSource.number, { sourceId: baselineSource.id })) {
              maxCommentMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(comment.updatedAt));
              const noiseMatch = matchGitHubCommentNoise(comment, commentRules);
              if (noiseMatch) {
                this.recordFilteredCommentAudit(project.id, baselineSource.repository, comment, noiseMatch.rule, noiseMatch.matched);
                continue;
              }
              baselineComments.push(comment);
            }
            const baseMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(baselineSource.updatedAt));
            const initialCommentsSince = baseMs !== null ? isoAt(baseMs - INCREMENTAL_OVERLAP_MS) : null;
            this.store.transaction(() => {
              const syncResult = this.store.projects.recordWatchTargetSync(project.id, baselineSource, {
                now,
                finalizeTerminal: false,
              });
              for (const comment of baselineComments) {
                this.store.projects.recordWatchComment(project.id, baselineSource.repository, baselineSource.number, comment, now);
              }
              this.store.projects.markWatchTargetCommentsHydrated(
                project.id,
                baselineSource.repository,
                baselineSource.number,
                initialCommentsSince,
                syncResult.isTerminal,
                now,
              );
              if (syncResult.isTerminal && !notifiedByIntakeIssues.has(wKey)) {
                const watchingTasks = this.store.projects.watchingActiveBusinessTasks(project.id, baselineSource.repository, baselineSource.number);
                if (watchingTasks.length > 0) {
                  this.projects.emitWatchUpdate({
                    projectId: project.id,
                    eventId: syncResult.eventId,
                    source: baselineSource,
                    kind: syncResult.kind,
                    previousRemoteState: null,
                    remoteState: syncResult.remoteState,
                    baselineTerminal: true,
                    watchingTasks,
                  });
                }
              }
            });
            continue;
          }

          let effectiveKind = target.kind;
          let effectiveRemoteState = target.remoteState;
          let effectiveRepo = target.repository;
          let effectiveNodeId = target.githubNodeId;
          let effectiveIsTerminal = false;
          let cachedWatchingTasks: WatchingBusinessTaskSummary[] | null = null;
          const getWatchingTasks = (): WatchingBusinessTaskSummary[] => (
            cachedWatchingTasks ??= this.store.projects.watchingActiveBusinessTasks(project.id, effectiveRepo, target.number)
          );

          if (source !== null) {
            const syncResult = this.store.projects.recordWatchTargetSync(project.id, source, {
              now,
              finalizeTerminal: false,
            });
            effectiveKind = syncResult.kind;
            effectiveRemoteState = syncResult.remoteState;
            effectiveRepo = source.repository;
            effectiveNodeId = source.id;
            effectiveIsTerminal = syncResult.isTerminal;
            if (syncResult.changed && !notifiedByIntakeIssues.has(wKey)) {
              const watchingTasks = getWatchingTasks();
              if (watchingTasks.length > 0) {
                this.projects.emitWatchUpdate({
                  projectId: project.id,
                  eventId: syncResult.eventId,
                  source,
                  kind: syncResult.kind,
                  previousRemoteState: syncResult.previousRemoteState,
                  remoteState: syncResult.remoteState,
                  baselineTerminal: false,
                  watchingTasks,
                });
              }
            }
          }

          if (!target.commentsHydrated) {
            let maxCommentMs: number | null = null;
            const commentOptions = effectiveNodeId ? { sourceId: effectiveNodeId } : undefined;
            for await (const comment of this.github.comments(effectiveRepo, target.number, commentOptions)) {
              maxCommentMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(comment.updatedAt));
              const noiseMatch = matchGitHubCommentNoise(comment, commentRules);
              if (noiseMatch) {
                this.recordFilteredCommentAudit(project.id, effectiveRepo, comment, noiseMatch.rule, noiseMatch.matched);
                continue;
              }
              this.store.projects.recordWatchComment(project.id, effectiveRepo, target.number, comment, now);
            }
            const baseMs = maxTimestamp(maxCommentMs, source ? parseIsoTimestampMs(source.updatedAt) : null);
            const hydratedSince = baseMs !== null ? isoAt(baseMs - INCREMENTAL_OVERLAP_MS) : null;
            this.store.projects.markWatchTargetCommentsHydrated(
              project.id,
              effectiveRepo,
              target.number,
              hydratedSince,
              effectiveIsTerminal,
              now,
            );
            continue;
          }

          const repoBatch = fetchedRepoComments.get(rKey);
          const targetSinceMs = target.commentsSince ? parseIsoTimestampMs(target.commentsSince) : null;
          const canReuseRepoBatch = repoBatch !== undefined
            && targetSinceMs !== null
            && repoBatch.sinceMs !== null
            && repoBatch.sinceMs <= targetSinceMs;

          const processComment = (comment: SourceComment): void => {
            const noiseMatch = matchGitHubCommentNoise(comment, commentRules);
            if (noiseMatch) {
              this.recordFilteredCommentAudit(project.id, effectiveRepo, comment, noiseMatch.rule, noiseMatch.matched);
              return;
            }
            const commentResult = this.store.projects.recordWatchComment(project.id, effectiveRepo, target.number, comment, now);
            if (commentResult.changed && !notifiedByIntakeComments.has(commentScopeKey(project.id, comment.id))) {
              const watchingTasks = getWatchingTasks();
              if (watchingTasks.length > 0) {
                this.projects.emitWatchComment({
                  projectId: project.id,
                  eventId: commentResult.eventId,
                  repository: effectiveRepo,
                  number: target.number,
                  kind: effectiveKind,
                  remoteState: effectiveRemoteState,
                  comment,
                  watchingTasks,
                });
              }
            }
          };

          let maxCommentMs: number | null = null;
          if (canReuseRepoBatch) {
            const fallbackSourceId = effectiveNodeId ?? `${effectiveRepo}#${target.number}`;
            for (const repoComment of repoBatch.comments) {
              if (repoComment.issueNumber !== target.number) continue;
              maxCommentMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(repoComment.updatedAt));
              processComment({
                id: repoComment.id,
                sourceId: fallbackSourceId,
                url: repoComment.url,
                author: repoComment.author,
                body: repoComment.body,
                createdAt: repoComment.createdAt,
                updatedAt: repoComment.updatedAt,
              });
            }
          } else {
            const commentOptions = {
              ...(effectiveNodeId ? { sourceId: effectiveNodeId } : {}),
              ...(target.commentsSince ? { since: target.commentsSince } : {}),
            };
            for await (const comment of this.github.comments(effectiveRepo, target.number, commentOptions)) {
              maxCommentMs = maxTimestamp(maxCommentMs, parseIsoTimestampMs(comment.updatedAt));
              processComment(comment);
            }
          }

          let nextCommentsSince: string | null = null;
          if (maxCommentMs !== null) {
            const candidateMs = Math.max(0, maxCommentMs - INCREMENTAL_OVERLAP_MS);
            if (targetSinceMs === null || candidateMs > targetSinceMs) {
              nextCommentsSince = isoAt(candidateMs);
            }
          }
          if (nextCommentsSince !== null || effectiveIsTerminal) {
            this.store.projects.markWatchTargetCommentsHydrated(
              project.id,
              effectiveRepo,
              target.number,
              nextCommentsSince,
              effectiveIsTerminal,
              now,
            );
          }
        } catch (error) {
          if (error instanceof GitHubRateLimitError) {
            this.reportProblem(`github:${target.repository}`, error);
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.store.projects.recordWatchTargetError(project.id, target.repository, target.number, message, now);
          this.store.diagnostic(`watch:${project.id}:${target.repository}#${target.number}`, message);
        }
      }
    }
  }

  async close(): Promise<void> {
    await this.collecting;
  }
}
