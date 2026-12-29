import type { Config } from '../config.js';
import type { Task } from '../domain.js';
import {
  executionRouteKey,
  resolveWorkerSlotLimit,
  type ExecutionRoute,
} from '../execution.js';

export type WorkerSlotPriority = 'user_followup' | 'normal';

export interface WorkerSlotQueuedEntry {
  readonly taskId: string;
  readonly routeKey: string;
  readonly priority: WorkerSlotPriority;
  readonly queuedAt: number;
  readonly activeCount: number;
  readonly limit: number;
}

export interface WorkerRouteSlotSnapshot {
  readonly routeKey: string;
  readonly limit: number | null;
  readonly runningTaskIds: readonly string[];
  readonly reservedTaskIds: readonly string[];
  readonly queued: readonly WorkerSlotQueuedEntry[];
}

export type WorkerSlotAcquireResult =
  | { readonly kind: 'acquired'; readonly routeKey: string; readonly reserved: boolean }
  | {
      readonly kind: 'queued';
      readonly routeKey: string;
      readonly activeCount: number;
      readonly limit: number;
      readonly priority: WorkerSlotPriority;
      readonly preemptedByUserFollowUp: boolean;
    };

export interface WorkerSlotCheckContext {
  readonly runningTaskIds: ReadonlySet<string>;
  readonly pendingUserFollowUpTaskIds: ReadonlySet<string>;
  readonly now: number;
}

export class WorkerSlotScheduler {
  private readonly reservedByRoute = new Map<string, Set<string>>();
  private readonly queuedByTaskId = new Map<string, WorkerSlotQueuedEntry>();
  private rev = 0;

  constructor(private readonly config: Config) {}

  revision(): number {
    return this.rev;
  }

  limitFor(route: ExecutionRoute): number | null {
    return resolveWorkerSlotLimit(this.config.execution, route);
  }

  reservedFor(routeKey: string): ReadonlySet<string> {
    return this.reservedByRoute.get(routeKey) ?? new Set<string>();
  }

  isReserved(routeKey: string, taskId: string): boolean {
    return this.reservedByRoute.get(routeKey)?.has(taskId) ?? false;
  }

  queuedEntry(taskId: string): WorkerSlotQueuedEntry | null {
    return this.queuedByTaskId.get(taskId) ?? null;
  }

  hasQueuedForRoute(routeKey: string): boolean {
    for (const entry of this.queuedByTaskId.values()) {
      if (entry.routeKey === routeKey) return true;
    }
    return false;
  }

  hasAnyQueued(): boolean {
    return this.queuedByTaskId.size > 0;
  }

  queuedTaskIds(): string[] {
    return [...this.queuedByTaskId.keys()];
  }

  queuedRouteKeys(): string[] {
    const keys = new Set<string>();
    for (const entry of this.queuedByTaskId.values()) {
      keys.add(entry.routeKey);
    }
    return [...keys];
  }

  queuedEntries(routeKey?: string): WorkerSlotQueuedEntry[] {
    const entries: WorkerSlotQueuedEntry[] = [];
    for (const entry of this.queuedByTaskId.values()) {
      if (routeKey === undefined || entry.routeKey === routeKey) {
        entries.push({ ...entry });
      }
    }
    entries.sort((left, right) => {
      const leftRank = left.priority === 'user_followup' ? 0 : 1;
      const rightRank = right.priority === 'user_followup' ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      if (left.queuedAt !== right.queuedAt) return left.queuedAt - right.queuedAt;
      return left.taskId.localeCompare(right.taskId);
    });
    return entries;
  }

  tryAcquire(
    taskId: string,
    route: ExecutionRoute,
    priority: WorkerSlotPriority,
    context: WorkerSlotCheckContext,
  ): WorkerSlotAcquireResult {
    const routeKey = executionRouteKey(route.backend, route.node);
    const limit = this.limitFor(route);
    if (limit === null) {
      if (this.queuedByTaskId.delete(taskId)) this.rev++;
      return { kind: 'acquired', routeKey, reserved: false };
    }

    const reserved = this.reservedByRoute.get(routeKey);
    if (context.runningTaskIds.has(taskId) || reserved?.has(taskId)) {
      if (this.queuedByTaskId.delete(taskId)) this.rev++;
      return { kind: 'acquired', routeKey, reserved: false };
    }

    const active = new Set<string>(context.runningTaskIds);
    if (reserved) {
      for (const id of reserved) active.add(id);
    }
    active.delete(taskId);
    const activeCount = active.size;

    const effectiveLimit = priority === 'user_followup' ? limit + 1 : limit;
    let preemptedByUserFollowUp = false;

    if (priority === 'normal' && activeCount < limit) {
      let pendingUserFollowUps = 0;
      for (const candidateId of context.pendingUserFollowUpTaskIds) {
        if (candidateId === taskId || active.has(candidateId)) continue;
        pendingUserFollowUps += 1;
      }
      if (activeCount + pendingUserFollowUps >= limit) {
        preemptedByUserFollowUp = true;
      }
    }

    if (preemptedByUserFollowUp || activeCount >= effectiveLimit) {
      const existing = this.queuedByTaskId.get(taskId);
      const entry: WorkerSlotQueuedEntry = {
        taskId,
        routeKey,
        priority,
        queuedAt: existing && existing.routeKey === routeKey ? existing.queuedAt : context.now,
        activeCount,
        limit,
      };
      if (
        !existing
        || existing.routeKey !== entry.routeKey
        || existing.priority !== entry.priority
        || existing.activeCount !== entry.activeCount
        || existing.limit !== entry.limit
      ) {
        this.rev++;
      }
      this.queuedByTaskId.set(taskId, entry);
      return {
        kind: 'queued',
        routeKey,
        activeCount,
        limit,
        priority,
        preemptedByUserFollowUp,
      };
    }

    let nextReserved = this.reservedByRoute.get(routeKey);
    if (!nextReserved) {
      nextReserved = new Set<string>();
      this.reservedByRoute.set(routeKey, nextReserved);
    }
    const addedReservation = !nextReserved.has(taskId);
    nextReserved.add(taskId);
    const removedQueue = this.queuedByTaskId.delete(taskId);
    if (addedReservation || removedQueue) this.rev++;
    return { kind: 'acquired', routeKey, reserved: true };
  }

  releaseReservation(routeKey: string, taskId: string): void {
    const set = this.reservedByRoute.get(routeKey);
    if (!set) return;
    if (set.delete(taskId)) this.rev++;
    if (set.size === 0) {
      this.reservedByRoute.delete(routeKey);
    }
  }

  clearQueued(taskId: string): void {
    if (this.queuedByTaskId.delete(taskId)) this.rev++;
  }

  pruneMissing(existingTaskIds: ReadonlySet<string>): void {
    for (const taskId of [...this.queuedByTaskId.keys()]) {
      if (!existingTaskIds.has(taskId)) {
        if (this.queuedByTaskId.delete(taskId)) this.rev++;
      }
    }
  }

  snapshotFromSummary(
    routes: readonly ExecutionRoute[],
    runningWorkers: ReadonlyArray<{ id: string; route: ExecutionRoute }>,
  ): WorkerRouteSlotSnapshot[] {
    const routeByKey = new Map<string, ExecutionRoute>();
    const runningByKey = new Map<string, string[]>();

    for (const route of routes) {
      routeByKey.set(executionRouteKey(route.backend, route.node), route);
    }
    for (const worker of runningWorkers) {
      const key = executionRouteKey(worker.route.backend, worker.route.node);
      routeByKey.set(key, worker.route);
      const list = runningByKey.get(key) ?? [];
      list.push(worker.id);
      runningByKey.set(key, list);
    }

    for (const key of this.reservedByRoute.keys()) {
      if (!runningByKey.has(key)) runningByKey.set(key, []);
    }
    for (const entry of this.queuedByTaskId.values()) {
      if (!runningByKey.has(entry.routeKey)) runningByKey.set(entry.routeKey, []);
    }

    const keys = [...new Set([...routeByKey.keys(), ...runningByKey.keys()])].sort();
    return keys.map(routeKey => {
      const route = routeByKey.get(routeKey);
      return {
        routeKey,
        limit: route ? this.limitFor(route) : null,
        runningTaskIds: runningByKey.get(routeKey) ?? [],
        reservedTaskIds: [...(this.reservedByRoute.get(routeKey) ?? [])],
        queued: this.queuedEntries(routeKey),
      };
    });
  }

  snapshot(
    tasks: readonly Task[],
    memberships: ReadonlyMap<string, { projectId: string; role: 'coordinator' | 'worker'; issueId?: string }>,
    resolveRoute: (task: Task) => ExecutionRoute | null,
  ): WorkerRouteSlotSnapshot[] {
    const routes: ExecutionRoute[] = [];
    const runningWorkers: Array<{ id: string; route: ExecutionRoute }> = [];

    for (const task of tasks) {
      if (memberships.get(task.id)?.role !== 'worker') continue;
      const route = resolveRoute(task);
      if (!route) continue;
      routes.push(route);
      if (task.status === 'running' && task.executionStatus === 'running') {
        runningWorkers.push({ id: task.id, route });
      }
    }

    return this.snapshotFromSummary(routes, runningWorkers);
  }
}
