import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_EXECUTION_NODE, normalizeExecutionNode } from '../execution.js';
import { resolveUserHome } from '../process-utils.js';

export interface SessionTokenMetrics {
  readonly currentContextTokens: number;
  readonly lastInputTokens: number;
  readonly lastCacheReadTokens: number;
  readonly lastOutputTokens: number;
  readonly compactions: number;
  readonly model: string | null;
}

export interface SessionTokenMetricsQuery {
  readonly backend: string;
  readonly node?: string | null;
  readonly threadId: string;
}

export type SessionTokenMetricsReader = (query: SessionTokenMetricsQuery) => SessionTokenMetrics | null;

const SAFE_CONVERSATION_ID_PATTERN = /^[A-Za-z0-9_-]+$/;
const TAIL_READ_BYTES = 512 * 1024;
const SCAN_CHUNK_BYTES = 256 * 1024;
const MAX_COMPACTION_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 128;

interface CachedEntry {
  mtimeMs: number;
  size: number;
  metrics: SessionTokenMetrics | null;
}

function asNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function parseTailLatestUsage(tailText: string, startsMidFile: boolean): Omit<SessionTokenMetrics, 'compactions'> | null {
  const lines = tailText.split(/\r?\n/);
  const startIndex = startsMidFile ? 1 : 0;
  for (let i = lines.length - 1; i >= startIndex; i--) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    if (!raw.includes('"input_tokens"') && !raw.includes('"PLANNER_RESPONSE"')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (obj.type !== 'PLANNER_RESPONSE' && !('input_tokens' in obj)) continue;
    const lastInputTokens = asNonNegativeInt(obj.input_tokens);
    const lastCacheReadTokens = asNonNegativeInt(obj.cache_read_tokens);
    const currentContextTokens = lastInputTokens + lastCacheReadTokens;
    if (currentContextTokens <= 0) continue;
    const lastOutputTokens = asNonNegativeInt(obj.output_tokens);
    const model = typeof obj.model === 'string' && obj.model.trim() ? obj.model.trim() : null;
    return {
      currentContextTokens,
      lastInputTokens,
      lastCacheReadTokens,
      lastOutputTokens,
      model,
    };
  }
  return null;
}

function countCheckpointsInFile(fd: number, size: number): number {
  const scanSize = Math.min(size, MAX_COMPACTION_SCAN_BYTES);
  const startOffset = size - scanSize;
  const buf = Buffer.allocUnsafe(Math.min(SCAN_CHUNK_BYTES, Math.max(1, scanSize)));
  let offset = startOffset;
  let leftover = '';
  let compactions = 0;

  const inspectLine = (line: string) => {
    if (!line.includes('"CHECKPOINT"') || !line.includes('"type"')) return;
    try {
      const parsed = JSON.parse(line) as { type?: unknown };
      if (parsed && parsed.type === 'CHECKPOINT') compactions++;
    } catch {
      // Ignore partial or malformed lines.
    }
  };

  while (offset < size) {
    const toRead = Math.min(buf.length, size - offset);
    const bytesRead = readSync(fd, buf, 0, toRead, offset);
    if (bytesRead <= 0) break;
    offset += bytesRead;
    const chunk = leftover + buf.subarray(0, bytesRead).toString('utf8');
    const parts = chunk.split(/\r?\n/);
    leftover = parts.pop() ?? '';
    const firstIndex = startOffset > 0 && offset - bytesRead === startOffset ? 1 : 0;
    for (let i = firstIndex; i < parts.length; i++) {
      inspectLine(parts[i]!);
    }
  }
  if (leftover.trim()) inspectLine(leftover);
  return compactions;
}

export function readAgyTranscriptTokenMetrics(transcriptPath: string): SessionTokenMetrics | null {
  let fd: number | null = null;
  try {
    const stat = statSync(transcriptPath);
    if (!stat.isFile() || stat.size <= 0) return null;
    fd = openSync(transcriptPath, 'r');
    const tailSize = Math.min(stat.size, TAIL_READ_BYTES);
    const tailOffset = stat.size - tailSize;
    const tailBuf = Buffer.allocUnsafe(tailSize);
    const tailRead = readSync(fd, tailBuf, 0, tailSize, tailOffset);
    if (tailRead <= 0) return null;
    const tailText = tailBuf.subarray(0, tailRead).toString('utf8');
    const usage = parseTailLatestUsage(tailText, tailOffset > 0);
    const compactions = countCheckpointsInFile(fd, stat.size);
    if (!usage && compactions === 0) return null;
    return {
      currentContextTokens: usage?.currentContextTokens ?? 0,
      lastInputTokens: usage?.lastInputTokens ?? 0,
      lastCacheReadTokens: usage?.lastCacheReadTokens ?? 0,
      lastOutputTokens: usage?.lastOutputTokens ?? 0,
      compactions,
      model: usage?.model ?? null,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function resolveLocalAgyTranscriptPath(
  threadId: string,
  options?: { appDataDir?: string | undefined; geminiRootDir?: string | undefined },
): string | null {
  if (!SAFE_CONVERSATION_ID_PATTERN.test(threadId)) return null;
  const geminiRoot = options?.geminiRootDir ?? join(resolveUserHome() ?? homedir(), '.gemini');
  const appDir = options?.appDataDir?.trim() || 'antigravity-cli';
  return join(geminiRoot, appDir, 'brain', threadId, '.system_generated', 'logs', 'transcript.jsonl');
}

export function createLocalAgyTokenMetricsReader(options?: {
  getAppDataDir?: () => string | undefined;
  geminiRootDir?: string;
}): SessionTokenMetricsReader {
  const cache = new Map<string, CachedEntry>();

  return (query: SessionTokenMetricsQuery): SessionTokenMetrics | null => {
    if (query.backend !== 'agy') return null;
    if (normalizeExecutionNode(query.node) !== DEFAULT_EXECUTION_NODE) return null;
    const transcriptPath = resolveLocalAgyTranscriptPath(query.threadId, {
      appDataDir: options?.getAppDataDir?.(),
      geminiRootDir: options?.geminiRootDir,
    });
    if (!transcriptPath) return null;

    try {
      const stat = statSync(transcriptPath);
      if (!stat.isFile() || stat.size <= 0) {
        cache.delete(transcriptPath);
        return null;
      }
      const cached = cache.get(transcriptPath);
      if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
        return cached.metrics;
      }
      const metrics = readAgyTranscriptTokenMetrics(transcriptPath);
      if (cache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey !== undefined) cache.delete(oldestKey);
      }
      cache.set(transcriptPath, { mtimeMs: stat.mtimeMs, size: stat.size, metrics });
      return metrics;
    } catch {
      cache.delete(transcriptPath);
      return null;
    }
  };
}
