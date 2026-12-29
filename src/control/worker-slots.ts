import type { Config } from '../config.js';
import type {
  PhysicalNodeSlotInfo,
  WorkerSlotNodePressure,
  WorkerSlotPoolSnapshot,
  WorkerSlotQueuedInfo,
} from '../domain.js';
import {
  normalizeExecutionNode,
  resolvePhysicalNodeSlotLimit,
  workerSlotPriorityRank,
  type WorkerEffectiveSlotPriority,
} from '../execution.js';
import type { WorkerSlotPhysicalNodeOccupancy } from '../storage/actor-repo.js';

export interface WorkerSlotContender {
  readonly taskId: string;
  readonly priority: WorkerEffectiveSlotPriority;
  readonly queuedAt: number;
}

export interface WorkerSlotTryAcquireContext {
  readonly runningByNode: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pendingContendersByNode: ReadonlyMap<string, readonly WorkerSlotContender[]>;
  readonly now: number;
}

export interface WorkerSlotTryAcquireInput {
  readonly taskId: string;
  readonly boundNode: string | null;
  readonly candidateNodes: readonly string[];
  readonly priority: WorkerEffectiveSlotPriority;
  readonly queuedAt: number;
  readonly context: WorkerSlotTryAcquireContext;
}

export type WorkerSlotAcquireResult =
  | { readonly kind: 'acquired'; readonly node: string; readonly reserved: boolean }
  | {
      readonly kind: 'queued';
      readonly node: string | null;
      readonly candidateNodes: readonly string[];
      readonly priority: WorkerEffectiveSlotPriority;
      readonly nodeStatuses: readonly WorkerSlotNodePressure[];
      readonly preemptedByUserFollowUp: boolean;
      readonly preemptedByHigherPriority: boolean;
    };

export function compareWorkerSlotOrder(
  left: Pick<WorkerSlotContender, 'priority' | 'queuedAt' | 'taskId'>,
  right: Pick<WorkerSlotContender, 'priority' | 'queuedAt' | 'taskId'>,
): number {
  const rankDiff = workerSlotPriorityRank(left.priority) - workerSlotPriorityRank(right.priority);
  if (rankDiff !== 0) return rankDiff;
  if (left.queuedAt !== right.queuedAt) return left.queuedAt - right.queuedAt;
  return left.taskId.localeCompare(right.taskId);
}

function sameStringArray(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function sameNodeStatuses(
  left: readonly WorkerSlotNodePressure[],
  right: readonly WorkerSlotNodePressure[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i]!;
    const b = right[i]!;
    if (a.node !== b.node || a.activeCount !== b.activeCount || a.limit !== b.limit) return false;
  }
  return true;
}

function sameQueuedInfo(left: WorkerSlotQueuedInfo, right: WorkerSlotQueuedInfo): boolean {
  return left.taskId === right.taskId
    && left.node === right.node
    && left.priority === right.priority
    && left.queuedAt === right.queuedAt
    && sameStringArray(left.candidateNodes, right.candidateNodes)
    && sameNodeStatuses(left.nodeStatuses, right.nodeStatuses);
}

export class WorkerSlotScheduler {
  private readonly reservedByNode = new Map<string, Set<string>>();
  private readonly queuedByTaskId = new Map<string, WorkerSlotQueuedInfo>();
  private rev = 0;

  constructor(private readonly config: Config) {}

  revision(): number {
    return this.rev;
  }

  limitForNode(node: string): number | null {
    return resolvePhysicalNodeSlotLimit(this.config.execution, node);
  }

  reservedForNode(node: string): ReadonlySet<string> {
    return this.reservedByNode.get(normalizeExecutionNode(node)) ?? new Set<string>();
  }

  isReservedAnywhere(taskId: string): boolean {
    for (const set of this.reservedByNode.values()) {
      if (set.has(taskId)) return true;
    }
    return false;
  }

  queuedEntry(taskId: string): WorkerSlotQueuedInfo | null {
    return this.queuedByTaskId.get(taskId) ?? null;
  }

  hasQueuedForNode(node: string): boolean {
    const normalized = normalizeExecutionNode(node);
    for (const entry of this.queuedByTaskId.values()) {
      if (entry.node === normalized || (entry.node === null && entry.candidateNodes.includes(normalized))) {
        return true;
      }
    }
    return false;
  }

  hasAnyQueued(): boolean {
    return this.queuedByTaskId.size > 0;
  }

  queuedTaskIds(): string[] {
    return [...this.queuedByTaskId.keys()];
  }

  tryAcquire(input: WorkerSlotTryAcquireInput): WorkerSlotAcquireResult {
    const { taskId, priority, queuedAt, context } = input;
    const boundNode = input.boundNode !== null ? normalizeExecutionNode(input.boundNode) : null;
    const candidateNodes = input.candidateNodes.map(node => normalizeExecutionNode(node));
    const selfOrder: WorkerSlotContender = { taskId, priority, queuedAt };

    const nodeStatuses: WorkerSlotNodePressure[] = [];
    let preemptedByUserFollowUp = false;
    let preemptedByHigherPriority = false;

    for (const node of candidateNodes) {
      const runningSet = context.runningByNode.get(node);
      const reservedSet = this.reservedByNode.get(node);
      if (runningSet?.has(taskId) || reservedSet?.has(taskId)) {
        if (this.queuedByTaskId.delete(taskId)) this.rev++;
        return { kind: 'acquired', node, reserved: false };
      }

      const active = new Set<string>(runningSet ?? []);
      if (reservedSet) {
        for (const id of reservedSet) active.add(id);
      }
      active.delete(taskId);
      const activeCount = active.size;

      const limit = this.limitForNode(node);
      if (limit === null) {
        if (this.queuedByTaskId.delete(taskId)) this.rev++;
        return { kind: 'acquired', node, reserved: false };
      }

      const contenders = context.pendingContendersByNode.get(node) ?? [];

      if (priority === 'user_followup') {
        const emergencyCap = limit + 1;
        let earlierUserFollowUps = 0;
        for (const contender of contenders) {
          if (contender.taskId === taskId || active.has(contender.taskId)) continue;
          if (contender.priority === 'user_followup' && compareWorkerSlotOrder(contender, selfOrder) < 0) {
            earlierUserFollowUps += 1;
          }
        }
        if (activeCount < emergencyCap && activeCount + earlierUserFollowUps < emergencyCap) {
          this.reserve(node, taskId);
          return { kind: 'acquired', node, reserved: true };
        }
        if (activeCount < emergencyCap && earlierUserFollowUps > 0) {
          preemptedByUserFollowUp = true;
        }
        nodeStatuses.push({ node, activeCount, limit });
        continue;
      }

      if (activeCount >= limit) {
        nodeStatuses.push({ node, activeCount, limit });
        continue;
      }

      let pendingUserFollowUps = 0;
      let aheadContenders = 0;
      for (const contender of contenders) {
        if (contender.taskId === taskId || active.has(contender.taskId)) continue;
        if (contender.priority === 'user_followup') {
          pendingUserFollowUps += 1;
        }
        if (compareWorkerSlotOrder(contender, selfOrder) < 0) {
          aheadContenders += 1;
        }
      }

      if (activeCount + pendingUserFollowUps >= limit) {
        preemptedByUserFollowUp = true;
        nodeStatuses.push({ node, activeCount, limit });
        continue;
      }
      if (activeCount + aheadContenders >= limit) {
        preemptedByHigherPriority = true;
        nodeStatuses.push({ node, activeCount, limit });
        continue;
      }

      this.reserve(node, taskId);
      return { kind: 'acquired', node, reserved: true };
    }

    const entry: WorkerSlotQueuedInfo = {
      taskId,
      node: boundNode,
      candidateNodes,
      priority,
      queuedAt,
      nodeStatuses,
    };
    const existing = this.queuedByTaskId.get(taskId);
    if (!existing || !sameQueuedInfo(existing, entry)) {
      this.rev++;
    }
    this.queuedByTaskId.set(taskId, entry);

    return {
      kind: 'queued',
      node: boundNode,
      candidateNodes,
      priority,
      nodeStatuses,
      preemptedByUserFollowUp,
      preemptedByHigherPriority,
    };
  }

  private reserve(node: string, taskId: string): void {
    let set = this.reservedByNode.get(node);
    if (!set) {
      set = new Set<string>();
      this.reservedByNode.set(node, set);
    }
    const added = !set.has(taskId);
    set.add(taskId);
    const removedQueue = this.queuedByTaskId.delete(taskId);
    if (added || removedQueue) this.rev++;
  }

  releaseReservation(node: string, taskId: string): void {
    const normalized = normalizeExecutionNode(node);
    const set = this.reservedByNode.get(normalized);
    if (!set) return;
    if (set.delete(taskId)) this.rev++;
    if (set.size === 0) {
      this.reservedByNode.delete(normalized);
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

  snapshotFromOccupancy(
    configuredNodes: readonly string[],
    occupancy: WorkerSlotPhysicalNodeOccupancy,
  ): WorkerSlotPoolSnapshot {
    const orderedNodes: string[] = [];
    const seenNodes = new Set<string>();
    const addNode = (raw: string) => {
      const normalized = normalizeExecutionNode(raw);
      if (seenNodes.has(normalized)) return;
      seenNodes.add(normalized);
      orderedNodes.push(normalized);
    };

    for (const node of configuredNodes) addNode(node);

    const extraNodes = new Set<string>();
    const collectExtra = (raw: string) => {
      const normalized = normalizeExecutionNode(raw);
      if (!seenNodes.has(normalized)) extraNodes.add(normalized);
    };
    for (const worker of occupancy.runningWorkers) collectExtra(worker.node);
    for (const worker of occupancy.suspendedWorkers) collectExtra(worker.node);
    for (const node of this.reservedByNode.keys()) collectExtra(node);
    for (const entry of this.queuedByTaskId.values()) {
      if (entry.node !== null) collectExtra(entry.node);
    }
    for (const extra of [...extraNodes].sort()) addNode(extra);

    const runningIdsByNode = new Map<string, string[]>();
    const runningByProjectByNode = new Map<string, Record<string, number>>();
    for (const worker of occupancy.runningWorkers) {
      const node = normalizeExecutionNode(worker.node);
      const ids = runningIdsByNode.get(node) ?? [];
      ids.push(worker.id);
      runningIdsByNode.set(node, ids);

      const byProject = runningByProjectByNode.get(node) ?? {};
      byProject[worker.projectId] = (byProject[worker.projectId] ?? 0) + 1;
      runningByProjectByNode.set(node, byProject);
    }

    const suspendedIdsByNode = new Map<string, string[]>();
    for (const worker of occupancy.suspendedWorkers) {
      const node = normalizeExecutionNode(worker.node);
      const ids = suspendedIdsByNode.get(node) ?? [];
      ids.push(worker.id);
      suspendedIdsByNode.set(node, ids);
    }

    const boundQueuedByNode = new Map<string, WorkerSlotQueuedInfo[]>();
    const sharedQueue: WorkerSlotQueuedInfo[] = [];
    for (const entry of this.queuedByTaskId.values()) {
      const copy: WorkerSlotQueuedInfo = {
        ...entry,
        candidateNodes: [...entry.candidateNodes],
        nodeStatuses: entry.nodeStatuses.map(status => ({ ...status })),
      };
      if (entry.node === null) {
        sharedQueue.push(copy);
      } else {
        const list = boundQueuedByNode.get(entry.node) ?? [];
        list.push(copy);
        boundQueuedByNode.set(entry.node, list);
      }
    }

    sharedQueue.sort(compareWorkerSlotOrder);

    const nodes: PhysicalNodeSlotInfo[] = orderedNodes.map(node => {
      const queued = boundQueuedByNode.get(node) ?? [];
      queued.sort(compareWorkerSlotOrder);
      return {
        node,
        limit: this.limitForNode(node),
        runningTaskIds: runningIdsByNode.get(node) ?? [],
        runningByProject: runningByProjectByNode.get(node) ?? {},
        reservedTaskIds: [...(this.reservedByNode.get(node) ?? [])],
        suspendedTaskIds: suspendedIdsByNode.get(node) ?? [],
        queued,
      };
    });

    return { nodes, sharedQueue };
  }
}
