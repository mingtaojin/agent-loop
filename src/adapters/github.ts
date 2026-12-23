import { z } from 'zod';
import {
  GitHubRateLimitError,
  type GitHubAssignee,
  type GitHubCommentsOptions,
  type GitHubListOptions,
  type GitHubPort,
  type GitHubRepositoryComment,
} from '../ports.js';
import type { CollectionRepository, Source } from '../domain.js';

export interface GitHubOptions {
  token: string;
  apiUrl?: string;
  requestTimeoutMs?: number;
  maxEtagCacheEntries?: number;
  now?: () => number;
}
const DEFAULT_MAX_ETAG_CACHE_ENTRIES = 2000;
const MIN_RATE_LIMIT_BACKOFF_MS = 60_000;
const MAX_RATE_LIMIT_BACKOFF_MS = 65 * 60_000;
interface CachedPage {
  etag: string | null;
  lastModified: string | null;
  body: unknown;
  next: URL | null;
}
function parseRateLimitRetryAtMs(response: Response, bodyText: string, nowMs: number): number | null {
  if (response.status !== 403 && response.status !== 429) return null;
  const remaining = response.headers.get('x-ratelimit-remaining');
  const retryAfter = response.headers.get('retry-after');
  const resetHeader = response.headers.get('x-ratelimit-reset');
  const isRateLimit = response.status === 429
    || remaining === '0'
    || retryAfter !== null
    || /rate limit|secondary rate|abuse detection/i.test(bodyText);
  if (!isRateLimit) return null;
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return nowMs + Math.min(Math.max(Math.ceil(seconds * 1000), MIN_RATE_LIMIT_BACKOFF_MS), MAX_RATE_LIMIT_BACKOFF_MS);
    }
    const retryDate = Date.parse(retryAfter);
    if (Number.isFinite(retryDate) && retryDate > nowMs) {
      return Math.min(Math.max(retryDate, nowMs + MIN_RATE_LIMIT_BACKOFF_MS), nowMs + MAX_RATE_LIMIT_BACKOFF_MS);
    }
  }
  if (resetHeader) {
    const resetSec = Number(resetHeader);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      const target = resetSec * 1000 + 5_000;
      return Math.min(Math.max(target, nowMs + MIN_RATE_LIMIT_BACKOFF_MS), nowMs + MAX_RATE_LIMIT_BACKOFF_MS);
    }
  }
  return nowMs + MIN_RATE_LIMIT_BACKOFF_MS;
}
const issueSchema = z.object({
  node_id: z.string().min(1), number: z.number().int().positive(), html_url: z.string().url(),
  title: z.string(), body: z.string().nullable(), state: z.enum(['open', 'closed']),
  assignees: z.array(z.object({ login: z.string() })),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  type: z.object({ name: z.string() }).nullish(), updated_at: z.string(),
  pull_request: z.object({}).optional(),
});
function source(raw: z.infer<typeof issueSchema>, repository: string): Source {
  return {
    id: raw.node_id, repository, number: raw.number, url: raw.html_url,
    title: raw.title, body: raw.body ?? '', state: raw.state,
    assignees: raw.assignees.map(person => person.login),
    labels: raw.labels.map(label => typeof label === 'string' ? label : label.name),
    nativeType: raw.type?.name ?? null, updatedAt: raw.updated_at,
    isPullRequest: raw.pull_request !== undefined,
  };
}
const assigneeSchema = z.object({
  login: z.string().min(1),
  name: z.string().nullable().optional(),
  avatar_url: z.string().url().nullable().optional(),
});
const commentSchema = z.object({
  node_id: z.string().min(1), html_url: z.string().url(), body: z.string(),
  user: z.object({ login: z.string().min(1) }).nullable(),
  created_at: z.string(), updated_at: z.string(),
});
const repositoryCommentSchema = commentSchema.extend({
  issue_url: z.string().url(),
});
function parseIssueNumberFromUrl(issueUrl: string): number | null {
  const match = /\/issues\/(\d+)$/.exec(issueUrl);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isInteger(num) && num > 0 ? num : null;
}
function nextLink(response: Response, apiUrl: URL): URL | null {
  const next = response.headers.get('link')?.split(',').map(link => link.trim()).find(link => /;\s*rel="next"/.test(link));
  if (!next) return null;
  const target = /^<([^>]+)>/.exec(next)?.[1];
  if (!target) throw new Error('GitHub pagination returned an invalid next link');
  return new URL(target, apiUrl);
}
export class GitHubAdapter implements GitHubPort {
  private readonly apiUrl: URL;
  private readonly maxEtagCacheEntries: number;
  private readonly now: () => number;
  private readonly etagCache = new Map<string, CachedPage>();
  constructor(private readonly options: GitHubOptions, private readonly fetcher: typeof fetch = fetch) {
    this.apiUrl = new URL(`${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/`);
    this.maxEtagCacheEntries = Math.max(0, options.maxEtagCacheEntries ?? DEFAULT_MAX_ETAG_CACHE_ENTRIES);
    this.now = options.now ?? (() => Date.now());
  }
  private getCachedPage(key: string): CachedPage | undefined {
    const cached = this.etagCache.get(key);
    if (!cached) return undefined;
    // Refresh LRU order
    this.etagCache.delete(key);
    this.etagCache.set(key, cached);
    return cached;
  }
  private setCachedPage(key: string, page: CachedPage): void {
    if (this.maxEtagCacheEntries <= 0) return;
    this.etagCache.delete(key);
    this.etagCache.set(key, page);
    while (this.etagCache.size > this.maxEtagCacheEntries) {
      const oldest = this.etagCache.keys().next().value;
      if (oldest === undefined) break;
      this.etagCache.delete(oldest);
    }
  }
  private async requestJson(url: URL): Promise<{ body: unknown; next: URL | null }> {
    if (url.origin !== this.apiUrl.origin || !url.pathname.startsWith(this.apiUrl.pathname)) {
      throw new Error('GitHub pagination escaped the configured API');
    }
    const cacheKey = url.href;
    const cached = this.getCachedPage(cacheKey);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    if (cached?.lastModified) headers['If-Modified-Since'] = cached.lastModified;
    const response = await this.fetcher(url, {
      headers,
      signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000), redirect: 'error',
    });
    if (response.status === 304 && cached) {
      const refreshed: CachedPage = {
        etag: response.headers.get('etag')?.trim() || cached.etag,
        lastModified: response.headers.get('last-modified')?.trim() || cached.lastModified,
        body: cached.body,
        next: cached.next,
      };
      this.setCachedPage(cacheKey, refreshed);
      return { body: cached.body, next: cached.next };
    }
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const nowMs = this.now();
      const retryAtMs = parseRateLimitRetryAtMs(response, bodyText, nowMs);
      if (retryAtMs !== null) {
        throw new GitHubRateLimitError(response.status, retryAtMs, `retry after ${Math.ceil((retryAtMs - nowMs) / 1000)}s`);
      }
      throw new Error(`GitHub request failed with HTTP ${response.status}`);
    }
    const body = await response.json();
    const next = nextLink(response, this.apiUrl);
    const etag = response.headers.get('etag')?.trim() || null;
    const lastModified = response.headers.get('last-modified')?.trim() || null;
    if (etag || lastModified) {
      this.setCachedPage(cacheKey, { etag, lastModified, body, next });
    } else {
      this.etagCache.delete(cacheKey);
    }
    return { body, next };
  }
  async *list(repository: CollectionRepository, options?: GitHubListOptions): AsyncIterable<Source> {
    if (repository.criteria.states.length === 0) return;
    const sort = options?.since ? 'updated' : 'created';
    let url: URL | null = new URL(`repos/${repository.name}/issues?state=all&per_page=100&sort=${sort}&direction=asc`, this.apiUrl);
    if (repository.criteria.states.length === 1) url.searchParams.set('state', repository.criteria.states[0] ?? 'open');
    if (repository.criteria.assigneesAny.length === 1) url.searchParams.set('assignee', repository.criteria.assigneesAny[0] ?? '');
    if (repository.criteria.labelsAll.length) url.searchParams.set('labels', repository.criteria.labelsAll.join(','));
    if (options?.since) url.searchParams.set('since', options.since);
    const seen = new Set<string>();
    while (url) {
      if (seen.has(url.href)) throw new Error('GitHub pagination repeated a page');
      seen.add(url.href);
      const { body, next } = await this.requestJson(url);
      const issues = z.array(issueSchema).parse(body);
      for (const issue of issues) yield source(issue, repository.name);
      url = next;
    }
  }
  async get(repository: string, number: number): Promise<Source> {
    const { body } = await this.requestJson(new URL(`repos/${repository}/issues/${number}`, this.apiUrl));
    return source(issueSchema.parse(body), repository);
  }
  async *comments(repository: string, number: number, options?: GitHubCommentsOptions) {
    let sourceId = options?.sourceId;
    if (!sourceId) {
      const issue = await this.get(repository, number);
      if (issue.isPullRequest) throw new Error('GitHub comment collection only accepts Issues');
      sourceId = issue.id;
    }
    let url: URL | null = new URL(`repos/${repository}/issues/${number}/comments?per_page=100`, this.apiUrl);
    if (options?.since) url.searchParams.set('since', options.since);
    const seen = new Set<string>();
    while (url) {
      if (seen.has(url.href)) throw new Error('GitHub pagination repeated a page');
      seen.add(url.href);
      const { body, next } = await this.requestJson(url);
      for (const comment of z.array(commentSchema).parse(body)) {
        yield { id: comment.node_id, sourceId, url: comment.html_url,
          author: comment.user?.login ?? '[deleted]', body: comment.body,
          createdAt: comment.created_at, updatedAt: comment.updated_at };
      }
      url = next;
    }
  }
  async *repositoryComments(repository: string, options: { since: string }): AsyncIterable<GitHubRepositoryComment> {
    let url: URL | null = new URL(`repos/${repository}/issues/comments?per_page=100&sort=updated&direction=asc`, this.apiUrl);
    url.searchParams.set('since', options.since);
    const seen = new Set<string>();
    while (url) {
      if (seen.has(url.href)) throw new Error('GitHub pagination repeated a page');
      seen.add(url.href);
      const { body, next } = await this.requestJson(url);
      for (const comment of z.array(repositoryCommentSchema).parse(body)) {
        const issueNumber = parseIssueNumberFromUrl(comment.issue_url);
        if (issueNumber === null) continue;
        yield {
          id: comment.node_id,
          repository,
          issueNumber,
          url: comment.html_url,
          author: comment.user?.login ?? '[deleted]',
          body: comment.body,
          createdAt: comment.created_at,
          updatedAt: comment.updated_at,
        };
      }
      url = next;
    }
  }
  async listAssignees(repository: string): Promise<GitHubAssignee[]> {
    const out: GitHubAssignee[] = [];
    const seen = new Set<string>();
    const seenUrls = new Set<string>();
    let url: URL | null = new URL(`repos/${repository}/assignees?per_page=100`, this.apiUrl);
    let pages = 0;
    while (url && pages < 3) {
      if (seenUrls.has(url.href)) break;
      seenUrls.add(url.href);
      pages += 1;
      const { body, next } = await this.requestJson(url);
      for (const raw of z.array(assigneeSchema).parse(body)) {
        const key = raw.login.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          login: raw.login,
          name: raw.name ?? null,
          avatarUrl: raw.avatar_url ?? null,
        });
      }
      url = next;
    }
    return out;
  }
  async reassignIssue(repository: string, number: number, input: { assignees: string[] }): Promise<Source> {
    const url = new URL(`repos/${repository}/issues/${number}`, this.apiUrl);
    if (url.origin !== this.apiUrl.origin || !url.pathname.startsWith(this.apiUrl.pathname)) {
      throw new Error('GitHub request escaped the configured API');
    }
    const response = await this.fetcher(url, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${this.options.token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ assignees: input.assignees }),
      signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000),
      redirect: 'error',
    });
    if (!response.ok) {
      const bodyText = await response.text().catch(() => '');
      const nowMs = this.now();
      const retryAtMs = parseRateLimitRetryAtMs(response, bodyText, nowMs);
      if (retryAtMs !== null) {
        throw new GitHubRateLimitError(response.status, retryAtMs, `retry after ${Math.ceil((retryAtMs - nowMs) / 1000)}s`);
      }
      throw new Error(`GitHub reassign failed with HTTP ${response.status}`);
    }
    const body = await response.json();
    return source(issueSchema.parse(body), repository);
  }
}
