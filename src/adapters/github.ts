import { z } from 'zod';
import {
  GitHubRateLimitError,
  type GitHubCommentsOptions,
  type GitHubListOptions,
  type GitHubPort,
  type GitHubRepositoryComment,
} from '../ports.js';
import type { CollectionRepository, Source, SourceComment } from '../domain.js';

export interface GitHubOptions {
  token: string;
  apiUrl?: string;
  requestTimeoutMs?: number;
  now?: () => number;
  cacheLimit?: number;
}

interface ConditionalCacheEntry {
  etag: string | null;
  lastModified: string | null;
  payload: unknown;
  nextUrl: string | null;
}

const DEFAULT_CACHE_LIMIT = 128;
const MIN_RATE_LIMIT_COOLDOWN_MS = 1_000;
const FALLBACK_RATE_LIMIT_COOLDOWN_MS = 60_000;

const issueSchema = z.object({
  node_id: z.string().min(1),
  number: z.number().int().positive(),
  html_url: z.string().url(),
  title: z.string(),
  body: z.string().nullable(),
  state: z.enum(['open', 'closed']),
  assignees: z.array(z.object({ login: z.string() })),
  labels: z.array(z.union([z.string(), z.object({ name: z.string() })])),
  type: z.object({ name: z.string() }).nullish(),
  updated_at: z.string(),
  draft: z.boolean().nullish(),
  pull_request: z.object({
    merged_at: z.string().nullable().optional(),
  }).optional(),
});

const commentSchema = z.object({
  node_id: z.string().min(1),
  html_url: z.string().url(),
  body: z.string(),
  user: z.object({ login: z.string().min(1) }).nullable(),
  created_at: z.string(),
  updated_at: z.string(),
});

const repositoryCommentSchema = commentSchema.extend({
  issue_url: z.string().url(),
});

function source(raw: z.infer<typeof issueSchema>, repository: string): Source {
  return {
    id: raw.node_id,
    repository,
    number: raw.number,
    url: raw.html_url,
    title: raw.title,
    body: raw.body ?? '',
    state: raw.state,
    assignees: raw.assignees.map(person => person.login),
    labels: raw.labels.map(label => typeof label === 'string' ? label : label.name),
    nativeType: raw.type?.name ?? null,
    updatedAt: raw.updated_at,
    isPullRequest: raw.pull_request !== undefined,
    draft: raw.draft ?? false,
    mergedAt: raw.pull_request?.merged_at ?? null,
  };
}

function assertApiUrl(url: URL, apiUrl: URL): void {
  if (url.origin !== apiUrl.origin || !url.pathname.startsWith(apiUrl.pathname)) {
    throw new Error('GitHub pagination escaped the configured API');
  }
}

function nextLink(response: Response, apiUrl: URL): URL | null {
  const next = response.headers.get('link')?.split(',').map(link => link.trim()).find(link => /;\s*rel="next"/.test(link));
  if (!next) return null;
  const target = /^<([^>]+)>/.exec(next)?.[1];
  if (!target) throw new Error('GitHub pagination returned an invalid next link');
  const resolved = new URL(target, apiUrl);
  assertApiUrl(resolved, apiUrl);
  return resolved;
}

function isRateLimitResponse(response: Response): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  const remaining = response.headers.get('x-ratelimit-remaining')?.trim();
  const retryAfter = response.headers.get('retry-after')?.trim();
  return remaining === '0' || Boolean(retryAfter);
}

function parseRateLimitResetMs(headers: Headers, nowMs: number): number {
  const minResetMs = nowMs + MIN_RATE_LIMIT_COOLDOWN_MS;
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    if (/^\d+(?:\.\d+)?$/.test(retryAfter)) {
      const target = nowMs + Math.ceil(Number(retryAfter) * 1_000);
      if (Number.isFinite(target)) return Math.max(minResetMs, target);
    } else {
      const parsedDate = Date.parse(retryAfter);
      if (Number.isFinite(parsedDate)) return Math.max(minResetMs, parsedDate);
    }
  }
  const resetHeader = headers.get('x-ratelimit-reset')?.trim();
  if (resetHeader && /^\d+$/.test(resetHeader)) {
    const unixSec = Number(resetHeader);
    if (Number.isFinite(unixSec) && unixSec > 0) return Math.max(minResetMs, unixSec * 1_000);
  }
  return nowMs + FALLBACK_RATE_LIMIT_COOLDOWN_MS;
}

function parseRepositoryIssueNumber(issueUrl: string, repository: string, apiUrl: URL): number {
  const parsed = new URL(issueUrl);
  if (parsed.origin !== apiUrl.origin || !parsed.pathname.startsWith(apiUrl.pathname) || parsed.search !== '' || parsed.hash !== '') {
    throw new Error(`GitHub repository comment issue_url does not match repository ${repository}`);
  }
  const relative = parsed.pathname.slice(apiUrl.pathname.length);
  const match = /^repos\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/.exec(relative);
  if (!match || match[1]!.toLowerCase() !== repository.toLowerCase()) {
    throw new Error(`GitHub repository comment issue_url does not belong to ${repository}`);
  }
  const issueNumber = Number(match[2]);
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new Error('GitHub repository comment has an invalid issue number');
  }
  return issueNumber;
}

export class GitHubAdapter implements GitHubPort {
  private readonly apiUrl: URL;
  private readonly now: () => number;
  private readonly cacheLimit: number;
  private readonly cache = new Map<string, ConditionalCacheEntry>();
  private rateLimitedUntilMs = 0;
  private rateLimitStatus = 429;

  constructor(private readonly options: GitHubOptions, private readonly fetcher: typeof fetch = fetch) {
    this.apiUrl = new URL(`${(options.apiUrl ?? 'https://api.github.com').replace(/\/$/, '')}/`);
    this.now = options.now ?? (() => Date.now());
    this.cacheLimit = options.cacheLimit !== undefined && Number.isFinite(options.cacheLimit)
      ? Math.max(0, Math.floor(options.cacheLimit))
      : DEFAULT_CACHE_LIMIT;
  }

  private setCache(key: string, entry: ConditionalCacheEntry): void {
    if (this.cacheLimit <= 0) return;
    this.cache.delete(key);
    this.cache.set(key, entry);
    while (this.cache.size > this.cacheLimit) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  private async requestJson<T>(
    scope: string,
    url: URL,
    parse: (raw: unknown) => T,
    seen?: Set<string>,
  ): Promise<{ data: T; nextUrl: URL | null }> {
    assertApiUrl(url, this.apiUrl);
    if (this.now() < this.rateLimitedUntilMs) {
      throw new GitHubRateLimitError(this.rateLimitStatus, this.rateLimitedUntilMs);
    }
    const cacheKey = `${scope}:${url.href}`;
    const cached = this.cacheLimit > 0 ? this.cache.get(cacheKey) : undefined;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.options.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (cached?.etag) headers['If-None-Match'] = cached.etag;
    else if (cached?.lastModified) headers['If-Modified-Since'] = cached.lastModified;

    const response = await this.fetcher(url, {
      headers,
      signal: AbortSignal.timeout(this.options.requestTimeoutMs ?? 30_000),
      redirect: 'error',
    });

    if (response.status === 304 && cached) {
      const refreshed: ConditionalCacheEntry = {
        etag: response.headers.get('etag')?.trim() || cached.etag,
        lastModified: response.headers.get('last-modified')?.trim() || cached.lastModified,
        payload: cached.payload,
        nextUrl: cached.nextUrl,
      };
      this.setCache(cacheKey, refreshed);
      return {
        data: cached.payload as T,
        nextUrl: cached.nextUrl ? new URL(cached.nextUrl) : null,
      };
    }

    if (!response.ok) {
      if (isRateLimitResponse(response)) {
        const resetAtMs = parseRateLimitResetMs(response.headers, this.now());
        this.rateLimitedUntilMs = Math.max(this.rateLimitedUntilMs, resetAtMs);
        this.rateLimitStatus = response.status;
        throw new GitHubRateLimitError(response.status, this.rateLimitedUntilMs);
      }
      throw new Error(`GitHub request failed with HTTP ${response.status}`);
    }

    const data = parse(await response.json());
    const nextUrl = seen ? nextLink(response, this.apiUrl) : null;
    if (nextUrl && seen?.has(nextUrl.href)) {
      throw new Error('GitHub pagination repeated a page');
    }

    const etag = response.headers.get('etag')?.trim() || null;
    const lastModified = response.headers.get('last-modified')?.trim() || null;
    if (etag || lastModified) {
      this.setCache(cacheKey, { etag, lastModified, payload: data, nextUrl: nextUrl?.href ?? null });
    } else {
      this.cache.delete(cacheKey);
    }

    return { data, nextUrl };
  }

  private async *paginate<T>(scope: string, initialUrl: URL, parse: (raw: unknown) => T): AsyncIterable<T> {
    let url: URL | null = initialUrl;
    const seen = new Set<string>();
    while (url) {
      if (seen.has(url.href)) throw new Error('GitHub pagination repeated a page');
      seen.add(url.href);
      const page: { data: T; nextUrl: URL | null } = await this.requestJson(scope, url, parse, seen);
      yield page.data;
      url = page.nextUrl;
    }
  }

  async *list(repository: CollectionRepository, options?: GitHubListOptions): AsyncIterable<Source> {
    if (repository.criteria.states.length === 0) return;
    const url = new URL(`repos/${repository.name}/issues?state=all&per_page=100&sort=updated&direction=asc`, this.apiUrl);
    if (repository.criteria.states.length === 1) url.searchParams.set('state', repository.criteria.states[0] ?? 'open');
    if (repository.criteria.assigneesAny.length === 1) url.searchParams.set('assignee', repository.criteria.assigneesAny[0] ?? '');
    if (repository.criteria.labelsAll.length) url.searchParams.set('labels', repository.criteria.labelsAll.join(','));
    if (options?.since) url.searchParams.set('since', options.since);
    for await (const issues of this.paginate('list', url, raw => z.array(issueSchema).parse(raw))) {
      for (const issue of issues) yield source(issue, repository.name);
    }
  }

  async get(repository: string, number: number): Promise<Source> {
    const page = await this.requestJson(
      'get',
      new URL(`repos/${repository}/issues/${number}`, this.apiUrl),
      raw => issueSchema.parse(raw),
    );
    return source(page.data, repository);
  }

  async *comments(repository: string, number: number, options?: GitHubCommentsOptions): AsyncIterable<SourceComment> {
    let sourceId = options?.sourceId;
    if (!sourceId) {
      const issue = await this.get(repository, number);
      sourceId = issue.id;
    }
    const url = new URL(`repos/${repository}/issues/${number}/comments?per_page=100`, this.apiUrl);
    if (options?.since) url.searchParams.set('since', options.since);
    for await (const comments of this.paginate('comments', url, raw => z.array(commentSchema).parse(raw))) {
      for (const comment of comments) {
        yield {
          id: comment.node_id,
          sourceId,
          url: comment.html_url,
          author: comment.user?.login ?? '[deleted]',
          body: comment.body,
          createdAt: comment.created_at,
          updatedAt: comment.updated_at,
        };
      }
    }
  }

  async *repositoryComments(repository: string, options: { since: string }): AsyncIterable<GitHubRepositoryComment> {
    const url = new URL(`repos/${repository}/issues/comments?per_page=100&sort=updated&direction=asc`, this.apiUrl);
    url.searchParams.set('since', options.since);
    const pages = this.paginate(
      'repo-comments',
      url,
      raw => z.array(repositoryCommentSchema).parse(raw).map(comment => ({
        comment,
        issueNumber: parseRepositoryIssueNumber(comment.issue_url, repository, this.apiUrl),
      })),
    );
    for await (const comments of pages) {
      for (const { comment, issueNumber } of comments) {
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
    }
  }
}
