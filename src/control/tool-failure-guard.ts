import type { ExecutionEvent } from '../execution-events.js';

export type ToolEndOutcome = 'failed' | 'succeeded' | 'ignored';

export interface ToolFailureGuardOptions {
  softThreshold?: number;
  hardThreshold?: number;
  maxSnippetChars?: number;
}

export interface ToolFailureGuardAlert {
  level: 'soft' | 'hard';
  taskId: string;
  turnId: string;
  bucket: string;
  consecutiveFailures: number;
  threshold: number;
  lastLabel: string;
  lastSnippet: string;
}

interface BucketFailureState {
  count: number;
  lastLabel: string;
  lastSnippet: string;
  softFired: boolean;
  hardFired: boolean;
}

interface TurnFailureState {
  turnId: string;
  buckets: Map<string, BucketFailureState>;
}

const DEFAULT_SOFT_THRESHOLD = 5;
const DEFAULT_HARD_THRESHOLD = 10;
const DEFAULT_MAX_SNIPPET_CHARS = 160;

export function classifyToolEndOutcome(event: Pick<ExecutionEvent, 'kind' | 'label' | 'text'>): ToolEndOutcome {
  if (event.kind !== 'tool_end') return 'ignored';
  const label = event.label.trim();
  if (!label) return 'ignored';
  const lower = label.toLowerCase();

  if (/\b(?:cancelled|canceled|interrupted)\b/.test(lower)) {
    return 'ignored';
  }
  if (/(?:^|[·•\s:/-])failed(?=$|[·•\s:/-])/.test(lower)) {
    return 'failed';
  }
  const exitMatch = /\bexit\s+(-?\d+)\b/.exec(lower);
  if (exitMatch) {
    const exitCode = Number.parseInt(exitMatch[1]!, 10);
    return Number.isFinite(exitCode) && exitCode !== 0 ? 'failed' : 'succeeded';
  }
  if (/(?:^|[·•\s:/-])(?:completed|succeeded|success|done)(?=$|[·•\s:/-])/.test(lower)) {
    return 'succeeded';
  }
  if (label === '搜索') {
    return 'succeeded';
  }
  return 'ignored';
}

export function normalizeToolFailureBucket(event: Pick<ExecutionEvent, 'label'>): string {
  const firstSegment = event.label
    .split(/[·•]/)
    .map(part => part.trim())
    .find(Boolean);
  if (!firstSegment) return 'tool';
  const cleaned = firstSegment
    .replace(/\s+(?:completed|failed|cancelled|canceled|interrupted|inprogress|in_progress|running|succeeded|success)$/i, '')
    .trim();
  return cleaned || 'tool';
}

function compactFailureSnippet(text: string, maxChars: number): string {
  const line = text
    .split(/\r?\n/)
    .map(item => item.replace(/\s+/g, ' ').trim())
    .find(Boolean) ?? '';
  if (!line || line.length <= maxChars) return line;
  return `${line.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

export class ConsecutiveToolFailureGuard {
  readonly softThreshold: number;
  readonly hardThreshold: number;
  private readonly maxSnippetChars: number;
  private readonly states = new Map<string, TurnFailureState>();

  constructor(options: ToolFailureGuardOptions = {}) {
    this.softThreshold = Math.max(1, options.softThreshold ?? DEFAULT_SOFT_THRESHOLD);
    this.hardThreshold = Math.max(this.softThreshold + 1, options.hardThreshold ?? DEFAULT_HARD_THRESHOLD);
    this.maxSnippetChars = Math.max(40, options.maxSnippetChars ?? DEFAULT_MAX_SNIPPET_CHARS);
  }

  recordEvent(taskId: string, event: ExecutionEvent): ToolFailureGuardAlert | null {
    if (event.kind === 'turn_end') {
      this.states.delete(taskId);
      return null;
    }
    if (event.kind === 'turn_start') {
      this.states.set(taskId, {
        turnId: event.turnId ?? `turn:${event.createdAt}`,
        buckets: new Map(),
      });
      return null;
    }
    if (event.kind !== 'tool_end') return null;

    const outcome = classifyToolEndOutcome(event);
    if (outcome === 'ignored') return null;

    const turnId = event.turnId ?? this.states.get(taskId)?.turnId ?? `turn:${event.createdAt}`;
    let turnState = this.states.get(taskId);
    if (!turnState || (event.turnId && turnState.turnId !== event.turnId)) {
      turnState = { turnId, buckets: new Map() };
      this.states.set(taskId, turnState);
    }

    const bucket = normalizeToolFailureBucket(event);
    if (outcome === 'succeeded') {
      turnState.buckets.delete(bucket);
      return null;
    }

    const prev = turnState.buckets.get(bucket);
    const next: BucketFailureState = {
      count: (prev?.count ?? 0) + 1,
      lastLabel: event.label.trim() || bucket,
      lastSnippet: compactFailureSnippet(event.text, this.maxSnippetChars),
      softFired: prev?.softFired ?? false,
      hardFired: prev?.hardFired ?? false,
    };
    turnState.buckets.set(bucket, next);

    if (!next.hardFired && next.count >= this.hardThreshold) {
      next.hardFired = true;
      next.softFired = true;
      return {
        level: 'hard',
        taskId,
        turnId: turnState.turnId,
        bucket,
        consecutiveFailures: next.count,
        threshold: this.hardThreshold,
        lastLabel: next.lastLabel,
        lastSnippet: next.lastSnippet,
      };
    }

    if (!next.softFired && next.count >= this.softThreshold) {
      next.softFired = true;
      return {
        level: 'soft',
        taskId,
        turnId: turnState.turnId,
        bucket,
        consecutiveFailures: next.count,
        threshold: this.softThreshold,
        lastLabel: next.lastLabel,
        lastSnippet: next.lastSnippet,
      };
    }

    return null;
  }

  consecutiveFailures(taskId: string, bucket: string): number {
    return this.states.get(taskId)?.buckets.get(bucket)?.count ?? 0;
  }

  clearTask(taskId: string): void {
    this.states.delete(taskId);
  }
}
