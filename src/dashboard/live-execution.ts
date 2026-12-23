import { createHash, randomUUID, type Hash } from 'node:crypto';
import { defaultExecutionCapabilities, isSupportedExecutionBackend } from '../execution.js';
import {
  boundedExecutionText,
  executionKey,
  isSummaryExecutionEvent,
  mergeStoredExecutionPlan,
  parseStoredExecutionPlan,
  planEventLabel,
  sameExecutionPlanSteps,
  serializeExecutionPlan,
  summaryExecutionEventKinds,
  type ExecutionEvent,
  type VisibleExecution,
} from '../execution-events.js';
import type { ExecutionHistoryPort } from '../ports.js';
import type { ControlPlaneStore } from '../storage/index.js';

export interface ExecutionReadOptions {
  backend?: string;
  node?: string;
  store?: ControlPlaneStore;
  includeArchived?: boolean;
}
export interface ExecutionObservation {
  cursor: string;
  canonicalTurnIds: string[];
  history: { kind: 'available' } | { kind: 'unavailable'; reason: string };
  entries: VisibleExecution[];
}
export type ExecutionChange = { cursor: string; event: VisibleExecution };
export type ExecutionNotification = ExecutionChange | { cursor: string; event: null; taskId?: string };
export interface ControlPlaneEvent {
  kind: 'decision_updated' | 'trust_updated' | 'message_queued' | 'side_thread_updated' | 'policy_updated' | 'effort_updated';
  projectId: string;
  businessTaskId?: string;
  decisionId?: string;
  taskId?: string;
  sideThreadId?: string;
  scopeKey?: string;
  at: number;
}
export type ControlPlaneEventInput = Omit<ControlPlaneEvent, 'at'> & { at?: number };
type GapCoverage = { kind: 'prefix'; length: number; hash: Hash } | { kind: 'unknown' } | { kind: 'history' };
const prefixCoverage = (text: string): GapCoverage => ({ kind: 'prefix', length: text.length, hash: createHash('sha256').update(text, 'utf16le') });
type LiveItem = { kind: 'snapshot'; event: VisibleExecution; streamText: string | null } | { kind: 'gap'; taskId: string; threadId: string; seq: number; after: number; coverage: GapCoverage; terminal: boolean };
const terminal = (kind: ExecutionEvent['kind']) => kind === 'agent_message' || kind === 'tool_end' || kind === 'turn_end';
const normalizeProjected = (event: VisibleExecution): VisibleExecution => (
  event.kind === 'agent_start' ? { ...event, kind: 'agent_delta' } : event
);

export class LiveExecution {
  private epoch = randomUUID();
  private sequence = 0;
  private floor = 0;
  private maxTaskFloor = 0;
  private readonly taskFloors = new Map<string, number>();
  private evictedGap = false;
  private readonly evictedGapTasks = new Set<string>();
  private readonly items = new Map<string, LiveItem>();
  private readonly plans = new Map<string, VisibleExecution>();
  private readonly toolStartedAt = new Map<string, number>();
  private planRev = 0;
  private readonly latestEvents = new Map<string, VisibleExecution>();
  private readonly latestSummaries = new Map<string, VisibleExecution>();
  private readonly changes: ExecutionChange[] = [];
  private readonly listeners = new Set<(change: ExecutionNotification) => void>();
  private readonly controlListeners = new Set<(event: ControlPlaneEvent) => void>();
  constructor(private readonly history?: ExecutionHistoryPort, private readonly capacity = 4096, private store?: ControlPlaneStore) {}
  setStore(store?: ControlPlaneStore): void { this.store = store; }
  get cursor(): string { return `${this.epoch}:${this.sequence}`; }
  private floorFor(taskId?: string): number {
    return Math.max(this.floor, taskId === undefined ? this.maxTaskFloor : (this.taskFloors.get(taskId) ?? 0));
  }
  private markTaskFloor(taskId: string, seq: number): void {
    const next = Math.max(this.taskFloors.get(taskId) ?? 0, seq);
    this.taskFloors.delete(taskId);
    this.taskFloors.set(taskId, next);
    this.maxTaskFloor = Math.max(this.maxTaskFloor, next);
    while (this.taskFloors.size > this.capacity) {
      const oldest = this.taskFloors.keys().next().value!;
      this.floor = Math.max(this.floor, this.taskFloors.get(oldest)!);
      this.taskFloors.delete(oldest);
    }
  }
  private notify(change: ExecutionNotification): void {
    for (const listener of this.listeners) {
      try { listener(change); } catch { this.listeners.delete(listener); }
    }
  }
  private remember(key: string, item: LiveItem): void {
    this.items.delete(key); this.items.set(key, item);
    while (this.items.size > this.capacity) {
      const oldest = this.items.keys().next().value!, evicted = this.items.get(oldest)!;
      if (evicted.kind === 'gap' && !evicted.terminal && evicted.coverage.kind !== 'history') {
        if (this.evictedGapTasks.size >= this.capacity && !this.evictedGapTasks.has(evicted.taskId)) {
          this.evictedGap = true;
        } else {
          this.evictedGapTasks.add(evicted.taskId);
        }
      }
      this.items.delete(oldest);
    }
  }
  private rememberLatest(event: VisibleExecution): void {
    const key = JSON.stringify([event.taskId, event.threadId]);
    this.latestEvents.delete(key); this.latestEvents.set(key, event);
    while (this.latestEvents.size > this.capacity) {
      this.latestEvents.delete(this.latestEvents.keys().next().value!);
    }
  }
  private rememberSummary(event: VisibleExecution): void {
    const key = JSON.stringify([event.taskId, event.threadId]);
    this.latestSummaries.delete(key); this.latestSummaries.set(key, event);
    while (this.latestSummaries.size > this.capacity) {
      this.latestSummaries.delete(this.latestSummaries.keys().next().value!);
    }
  }
  reset(): void {
    this.epoch = randomUUID(); this.sequence = 0; this.floor = 0; this.maxTaskFloor = 0; this.taskFloors.clear(); this.evictedGap = false; this.evictedGapTasks.clear(); this.items.clear(); this.plans.clear(); this.planRev++; this.latestEvents.clear(); this.latestSummaries.clear(); this.changes.length = 0;
    this.notify({ cursor: this.cursor, event: null });
  }
  publish(taskId: string, event: ExecutionEvent): void {
    if (event.kind === 'tool_output') return;
    if (event.kind === 'plan_update') {
      const incoming = parseStoredExecutionPlan(event.text);
      if (!incoming) return;
      const planMapKey = `${taskId}\0${event.threadId}`;
      const prevPlanEvent = this.plans.get(planMapKey);
      const isReconciled = Boolean(event.turnId?.startsWith('reconciled:'));
      const sameTurnOrReconciled = Boolean(
        prevPlanEvent && (prevPlanEvent.turnId === event.turnId || isReconciled),
      );
      let effectiveTurnId = event.turnId;
      let effectiveText: string;
      let effectiveLabel: string;
      if (prevPlanEvent && sameTurnOrReconciled) {
        const prevPlan = parseStoredExecutionPlan(prevPlanEvent.text);
        if (
          isReconciled
          && !prevPlanEvent.turnId?.startsWith('reconciled:')
          && prevPlan
          && sameExecutionPlanSteps(prevPlan, incoming)
        ) {
          effectiveTurnId = prevPlanEvent.turnId;
          effectiveText = prevPlanEvent.text;
          effectiveLabel = prevPlanEvent.label;
        } else if (prevPlanEvent.text === event.text && prevPlanEvent.turnId === event.turnId) {
          effectiveText = prevPlanEvent.text;
          effectiveLabel = prevPlanEvent.label;
        } else {
          const merged = mergeStoredExecutionPlan(prevPlan, incoming);
          effectiveText = serializeExecutionPlan(merged);
          effectiveLabel = planEventLabel(merged);
        }
      } else {
        effectiveText = serializeExecutionPlan(incoming);
        effectiveLabel = planEventLabel(incoming);
      }
      const effectiveEvent: ExecutionEvent = {
        ...event,
        turnId: effectiveTurnId,
        text: effectiveText,
        label: effectiveLabel,
      };
      const key = executionKey(effectiveEvent);
      const item: VisibleExecution = {
        ...effectiveEvent,
        key,
        taskId,
        seq: ++this.sequence,
      };
      if (
        !prevPlanEvent
        || prevPlanEvent.turnId !== item.turnId
        || prevPlanEvent.text !== item.text
        || prevPlanEvent.label !== item.label
      ) {
        this.plans.set(planMapKey, item);
        this.planRev++;
      }
      this.remember(key, { kind: 'snapshot', event: item, streamText: effectiveText });
      const change = { cursor: this.cursor, event: item };
      this.changes.push(change);
      while (this.changes.length > this.capacity) this.floor = Math.max(this.floor, this.changes.shift()!.event.seq);
      this.notify(change);
      return;
    }
    const key = executionKey(event), local = this.items.get(key), previous = local?.kind === 'snapshot' ? local.event : undefined;
    if ((event.kind === 'agent_delta' || event.kind === 'agent_start') && (previous?.kind === 'agent_message' || (local?.kind === 'gap' && local.terminal))) return;
    const safeText = event.kind === 'tool_start' || event.kind === 'tool_end' ? event.text.split('\n', 1)[0]! : event.text;
    const streamText = event.kind === 'agent_delta' ? local?.kind === 'snapshot' && local.streamText !== null ? local.streamText + safeText : null : safeText;
    const conflict = event.kind === 'agent_delta' && streamText !== null && previous && !streamText.startsWith(previous.text) && !previous.text.startsWith(streamText);
    if (streamText === null || streamText.length > 32768 || conflict) {
      let coverage: GapCoverage;
      if (streamText !== null) coverage = prefixCoverage(streamText);
      else if (local?.kind === 'gap' && local.coverage.kind === 'prefix') {
        coverage = { kind: 'prefix', length: local.coverage.length + safeText.length, hash: local.coverage.hash.copy().update(safeText, 'utf16le') };
      } else coverage = { kind: 'unknown' };
      this.remember(key, { kind: 'gap', taskId, threadId: event.threadId, seq: ++this.sequence,
        after: local?.kind === 'gap' ? local.after : this.sequence - 1,
        coverage, terminal: terminal(event.kind) });
      if (isSummaryExecutionEvent({ kind: event.kind, text: safeText })) {
        this.rememberSummary({ ...event, key, taskId, seq: this.sequence, text: boundedExecutionText(safeText) });
      }
      this.markTaskFloor(taskId, this.sequence);
      this.notify({ cursor: this.cursor, event: null, taskId });
      return;
    }
    const text = (event.kind === 'agent_delta' || event.kind === 'agent_start') && previous?.text.startsWith(streamText) ? previous.text : streamText;
    const item: VisibleExecution = { ...event, kind: event.kind === 'agent_start' ? 'agent_delta' : event.kind, key, taskId, seq: ++this.sequence, text };
    if (item.kind === 'tool_start' && item.createdAt !== null) {
      if (!this.toolStartedAt.has(key)) {
        this.toolStartedAt.set(key, item.createdAt);
        while (this.toolStartedAt.size > this.capacity) {
          const oldest = this.toolStartedAt.keys().next().value;
          if (oldest !== undefined) this.toolStartedAt.delete(oldest);
          else break;
        }
      }
    }
    this.remember(key, { kind: 'snapshot', event: item, streamText });
    this.rememberLatest(item);
    if (isSummaryExecutionEvent(item)) this.rememberSummary(item);
    const change = { cursor: this.cursor, event: item };
    this.changes.push(change);
    while (this.changes.length > this.capacity) this.floor = Math.max(this.floor, this.changes.shift()!.event.seq);
    this.notify(change);
  }
  subscribe(listener: (change: ExecutionNotification) => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  publishControlEvent(event: ControlPlaneEventInput): void {
    const payload: ControlPlaneEvent = { ...event, at: event.at ?? Date.now() };
    for (const listener of this.controlListeners) {
      try { listener(payload); } catch { this.controlListeners.delete(listener); }
    }
  }
  subscribeControlEvents(listener: (event: ControlPlaneEvent) => void): () => void {
    this.controlListeners.add(listener);
    return () => this.controlListeners.delete(listener);
  }
  since(cursor: string, taskId?: string): ExecutionChange[] | null {
    const [epoch, number] = cursor.split(':');
    const sequence = Number(number);
    if (epoch !== this.epoch || !Number.isSafeInteger(sequence) || sequence < this.floorFor(taskId) || sequence > this.sequence) return null;
    return this.changes.filter(change => change.event.seq > sequence);
  }
  current(taskId: string, threadId?: string | null): VisibleExecution[] {
    return [...this.items.values()].flatMap(item => item.kind === 'snapshot' && item.event.taskId === taskId && (threadId === undefined || item.event.threadId === threadId) ? [item.event] : []);
  }
  liveToolEvents(taskId: string, threadId: string): VisibleExecution[] {
    const out: VisibleExecution[] = [];
    for (const item of this.items.values()) {
      if (item.kind !== 'snapshot') continue;
      const ev = item.event;
      if (ev.taskId !== taskId || ev.threadId !== threadId) continue;
      if (ev.kind === 'tool_start') {
        out.push(ev);
      } else if (ev.kind === 'tool_end') {
        const startedAt = this.toolStartedAt.get(ev.key);
        if (startedAt !== undefined && (ev.createdAt === null || startedAt < ev.createdAt)) {
          out.push({ ...ev, kind: 'tool_start', createdAt: startedAt });
        }
        out.push(ev);
      }
    }
    return out;
  }
  planRevision(): number {
    return this.planRev;
  }
  latestLivePlan(taskId: string, threadId: string | null): VisibleExecution | null {
    if (threadId === null) return null;
    return this.plans.get(`${taskId}\0${threadId}`) ?? null;
  }
  latestLivePlansByActorThread(): Map<string, VisibleExecution> {
    return new Map(this.plans);
  }
  latestPlan(taskId: string, threadId: string | null, store?: ControlPlaneStore | null): VisibleExecution | null {
    const live = this.latestLivePlan(taskId, threadId);
    if (live) return live;
    return (store === undefined ? this.store : store)?.actors.latestPlanEvent(taskId, threadId) ?? null;
  }
  latestSummaryPublished(taskId: string, threadId: string | null, store?: ControlPlaneStore | null): VisibleExecution | null {
    if (threadId === null) return null;
    const live = this.latestSummaries.get(JSON.stringify([taskId, threadId]));
    if (live) return live;
    const persisted = (store === undefined ? this.store : store)?.actors.latestExecutionEvent(taskId, threadId, {
      kinds: summaryExecutionEventKinds,
      nonEmptyText: true,
    }) ?? null;
    return persisted ? normalizeProjected(persisted) : null;
  }
  latestPublished(taskId: string, threadId: string | null, store?: ControlPlaneStore | null): VisibleExecution | null {
    if (threadId === null) return null;
    const live = this.latestEvents.get(JSON.stringify([taskId, threadId]));
    if (live) return live;
    const persisted = (store === undefined ? this.store : store)?.actors.latestExecutionEvent(taskId, threadId) ?? null;
    return persisted ? normalizeProjected(persisted) : null;
  }
  revision(taskId: string, threadId?: string | null): number {
    return Math.max(0, ...[...this.items.values()].map(item => item.kind === 'snapshot' ? item.event : item).filter(item => item.taskId === taskId && (threadId === undefined || item.threadId === threadId)).map(item => item.seq));
  }
  async read(taskId: string, threadId: string, options?: ExecutionReadOptions): Promise<ExecutionObservation> {
    const startedAtSequence = this.sequence, startedAtCursor = this.cursor, epoch = this.epoch;
    let entries: VisibleExecution[] = [], history: ExecutionObservation['history'];
    const projectionStore = options?.store ?? this.store;
    try {
      const ownsCanonicalHistory = this.history?.ownsCanonicalHistory
        ? this.history.ownsCanonicalHistory(options?.backend)
        : (isSupportedExecutionBackend(options?.backend) ? defaultExecutionCapabilities(options.backend).ownsCanonicalHistory : true);
      const useProjection = Boolean(projectionStore && (projectionStore.actors.hasExecutionEvents(taskId, threadId) || !ownsCanonicalHistory));
      if (useProjection && projectionStore) {
        entries = projectionStore.actors.readExecutionEvents(taskId, { threadId })
          .map(event => ({ ...normalizeProjected(event), taskId, seq: startedAtSequence }));
        history = { kind: 'available' };
      } else {
        if (!this.history) throw new Error('Execution history is unavailable');
        entries = (await this.history.readHistory(threadId, { taskId, backend: options?.backend, node: options?.node }))
          .map(event => ({ ...event, taskId, seq: startedAtSequence }));
        history = { kind: 'available' };
      }
    } catch { history = { kind: 'unavailable', reason: '执行历史暂不可用' }; }
    const canonicalTurnIds = [...new Set(entries.flatMap(event => event.turnId === null ? [] : [event.turnId]))];
    const merged = new Map(entries.map(event => [event.key, event]));
    let gap = epoch !== this.epoch || startedAtSequence < this.floorFor(taskId), acknowledged = startedAtSequence;
    const unresolved = new Set<string>();
    for (const [key, local] of this.items) {
      const live = local.kind === 'snapshot' ? local.event : local;
      if (live.taskId !== taskId || live.threadId !== threadId) continue;
      const persisted = merged.get(key);
      if (local.kind === 'gap') {
        const covered = persisted && (local.coverage.kind === 'prefix'
          ? persisted.text.length >= local.coverage.length && createHash('sha256').update(persisted.text.slice(0, local.coverage.length), 'utf16le').digest('hex') === local.coverage.hash.copy().digest('hex')
          : local.coverage.kind === 'history');
        if (!persisted || local.seq > startedAtSequence || (!terminal(persisted.kind) && !covered)) {
          gap = true; unresolved.add(key); acknowledged = Math.min(acknowledged, local.after);
        }
        continue;
      }
      const event = local.event;
      if (persisted?.kind === 'agent_message' && event.kind === 'agent_delta') continue;
      if (persisted?.kind === 'agent_delta' && event.kind === 'agent_message') { merged.set(key, event); continue; }
      if (persisted?.kind === 'agent_delta' && event.kind === 'agent_delta') {
        if (persisted.text.startsWith(event.text)) continue;
        if (event.text.startsWith(persisted.text)) { merged.set(key, event); continue; }
        gap = true;
        this.remember(key, { kind: 'gap', taskId, threadId, seq: ++this.sequence, after: startedAtSequence, coverage: local.streamText === null ? { kind: 'unknown' } : prefixCoverage(local.streamText), terminal: false });
        unresolved.add(key);
        this.markTaskFloor(taskId, this.sequence);
        continue;
      }
      if (!persisted || event.seq > startedAtSequence || history.kind === 'unavailable') {
        merged.set(key, event);
      }
    }
    if (history.kind === 'available' && epoch === this.epoch) {
      for (const item of merged.values()) {
        if (unresolved.has(item.key)) continue;
        const local = this.items.get(item.key);
        if (item.text.length > 32768) {
          this.remember(item.key, { kind: 'gap', taskId, threadId, seq: item.seq, after: item.seq,
            coverage: local?.kind === 'gap' ? local.coverage : local?.streamText !== null && local?.streamText !== undefined ? prefixCoverage(local.streamText) : { kind: 'history' }, terminal: terminal(item.kind) });
        } else this.remember(item.key, { kind: 'snapshot', event: item, streamText: local?.kind === 'snapshot' ? local.streamText : null });
      }
    }
    if ((this.evictedGap || this.evictedGapTasks.has(taskId)) && (entries.some(item => item.kind === 'agent_delta') || entries.at(-1)?.kind !== 'turn_end' || entries.at(-1)?.text !== 'completed')) {
      gap = true; acknowledged = Math.min(acknowledged, this.floorFor(taskId) - 1);
    }
    if (gap) history = { kind: 'unavailable', reason: '实时记录存在缺口，正在重新读取执行历史' };
    let archived: VisibleExecution[] = [];
    if (options?.includeArchived && projectionStore) {
      try {
        archived = projectionStore.actors.readExecutionEvents(taskId)
          .filter(event => event.threadId !== threadId)
          .map(normalizeProjected);
      } catch {}
    }
    const combined = archived.length ? [...archived, ...merged.values()] : [...merged.values()];
    return { cursor: gap ? epoch === this.epoch ? `${epoch}:${acknowledged}` : startedAtCursor : this.cursor, canonicalTurnIds, history, entries: combined.map((event, index) => ({ ...event, seq: index + 1 })) };
  }
}
