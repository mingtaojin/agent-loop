import {
  DEFAULT_DELIVERY_POLICY,
  evaluateBusinessDeliveryEligibility,
  type BusinessTask,
  type DeliveryPolicy,
  type ProjectConfig,
  type TrustLevel,
} from '../domain.js';
import type { BusinessTaskCard, ProjectDashboard } from './reader.js';

export type DeliveryQueueTriggerStatus =
  | 'ready_by_count'
  | 'ready_by_wait'
  | 'accumulating'
  | 'manual_only'
  | 'per_issue';

export interface PendingDeliveryItem {
  businessTaskId: BusinessTask['id'];
  projectId: string;
  repository: string;
  issueNumber: number | null;
  title: string;
  trustLevel: TrustLevel;
  waitingSince: number;
  waitingMinutes: number;
  isUrgentException: boolean;
  matchedUrgentLabels: string[];
  latestWorkerId: string | null;
  latestWorkerSummary: string | null;
  completionSummary: string | null;
  deliveryReferences: string[];
}

export interface RepoDeliveryBatchGroup {
  projectId: string;
  coordinatorTaskId: string;
  repository: string;
  maxOpenPrs: number | null;
  triggerStatus: DeliveryQueueTriggerStatus;
  triggerReason: string;
  batchSize: number;
  maxWaitMinutes: number;
  maxIssuesPerPr: number;
  oldestWaitMinutes: number;
  items: PendingDeliveryItem[];
}

export interface ProjectDeliveryQueueSnapshot {
  projectId: string;
  projectName: string;
  coordinatorTaskId: string;
  policy: DeliveryPolicy;
  totalPendingCount: number;
  readyGroupCount: number;
  groups: RepoDeliveryBatchGroup[];
}

export interface BuildDeliveryQueuesInput {
  projects: readonly ProjectDashboard[];
  businessTasks: readonly BusinessTaskCard[];
  projectConfigs: readonly ProjectConfig[];
  issueLabelsByKey?: ReadonlyMap<string, readonly string[]>;
  nowMs?: number;
}

export function deliveryIssueLabelKey(repository: string, issueNumber: number, projectId?: string): string {
  const base = `${repository.toLowerCase()}#${issueNumber}`;
  return projectId ? `${projectId.toLowerCase()}\0${base}` : base;
}

function normalizeLabelLookup(
  raw: ReadonlyMap<string, readonly string[]> | undefined,
): Map<string, readonly string[]> {
  const map = new Map<string, readonly string[]>();
  if (!raw) return map;
  for (const [key, labels] of raw) {
    map.set(key.toLowerCase(), labels);
  }
  return map;
}

function evaluateCandidate(business: BusinessTaskCard) {
  return evaluateBusinessDeliveryEligibility({
    lifecycle: business.lifecycle,
    deliveryState: business.deliveryState ?? 'none',
    deliveryStateAt: business.deliveryStateAt ?? null,
    hasOpenDecision: business.openDecision != null,
    rollupStatus: business.rollup.status,
    workers: business.workers.map(worker => ({
      id: worker.id,
      status: worker.status,
      executionStatus: worker.executionStatus,
      formalCompletion: worker.formalCompletion,
      deliveryReady: worker.deliveryReady ?? false,
      createdAt: worker.createdAt,
      completedAt: worker.completedAt ?? null,
      updatedAt: worker.updatedAt,
      assignedInCurrentCycle: worker.assignedInCurrentCycle,
      operationalStatus: worker.operational.status,
    })),
  });
}

function resolveRepoAndIssue(business: BusinessTaskCard): { repository: string; issueNumber: number | null } {
  if (business.source.kind === 'issue') {
    return {
      repository: business.source.repository,
      issueNumber: business.source.number,
    };
  }
  return {
    repository: business.display?.delivery.issue?.repo?.trim() || '未归属仓库',
    issueNumber: business.display?.delivery.issue?.number ?? null,
  };
}

function resolveIssueLabels(
  business: BusinessTaskCard,
  normalizedLookup: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  if (business.source.kind !== 'issue') return [];
  const { projectId, source } = business;
  return (
    normalizedLookup.get(deliveryIssueLabelKey(source.repository, source.number, projectId))
    ?? normalizedLookup.get(deliveryIssueLabelKey(source.repository, source.number))
    ?? normalizedLookup.get(`${projectId.toLowerCase()}\0${source.issueId.toLowerCase()}`)
    ?? normalizedLookup.get(source.issueId.toLowerCase())
    ?? []
  );
}

function computeGroupTrigger(
  policy: DeliveryPolicy,
  items: readonly PendingDeliveryItem[],
): { triggerStatus: DeliveryQueueTriggerStatus; triggerReason: string; oldestWaitMinutes: number } {
  const nonUrgentItems = items.filter(item => !item.isUrgentException);
  const urgentCount = items.length - nonUrgentItems.length;
  const eligibleItems = nonUrgentItems.length > 0 ? nonUrgentItems : items;
  const oldestWaitMinutes = eligibleItems.reduce((max, item) => Math.max(max, item.waitingMinutes), 0);
  const urgentSuffix = urgentCount > 0 ? `（含 ${urgentCount} 项加急直通）` : '';

  if (policy.verification.mode === 'per_issue' && policy.pr.mode === 'per_issue') {
    return {
      triggerStatus: 'per_issue',
      triggerReason: `当前策略为逐单验证与逐单 PR，共 ${items.length} 项待逐单收口${urgentSuffix}`,
      oldestWaitMinutes,
    };
  }
  if (policy.verification.mode === 'manual') {
    return {
      triggerStatus: 'manual_only',
      triggerReason: `当前为手动触发模式，已积攒 ${items.length} 项待手动触发${urgentSuffix}`,
      oldestWaitMinutes,
    };
  }
  if (nonUrgentItems.length >= policy.verification.batchSize) {
    return {
      triggerStatus: 'ready_by_count',
      triggerReason: `已达批量阈值（${nonUrgentItems.length}/${policy.verification.batchSize} 项），可立即触发批量验证${urgentSuffix}`,
      oldestWaitMinutes,
    };
  }
  if (
    policy.verification.maxWaitMinutes > 0
    && nonUrgentItems.length > 0
    && oldestWaitMinutes >= policy.verification.maxWaitMinutes
  ) {
    return {
      triggerStatus: 'ready_by_wait',
      triggerReason: `最长等待已达 ${oldestWaitMinutes} 分钟（阈值 ${policy.verification.maxWaitMinutes} 分钟），可触发批量验证${urgentSuffix}`,
      oldestWaitMinutes,
    };
  }
  if (nonUrgentItems.length === 0 && urgentCount > 0) {
    return {
      triggerStatus: 'accumulating',
      triggerReason: `当前 ${urgentCount} 项均为加急直通工单，建议按加急规则单条直推验证`,
      oldestWaitMinutes,
    };
  }
  const waitPart = policy.verification.maxWaitMinutes > 0
    ? `，已等待 ${oldestWaitMinutes}/${policy.verification.maxWaitMinutes} 分钟`
    : '';
  return {
    triggerStatus: 'accumulating',
    triggerReason: `积攒中（${nonUrgentItems.length}/${policy.verification.batchSize} 项${waitPart}）${urgentSuffix}`,
    oldestWaitMinutes,
  };
}

export function buildDeliveryQueues(input: BuildDeliveryQueuesInput): ProjectDeliveryQueueSnapshot[] {
  const nowMs = input.nowMs ?? Date.now();
  const normalizedLabels = normalizeLabelLookup(input.issueLabelsByKey);
  const projectDashById = new Map(input.projects.map(project => [project.id, project]));
  const configById = new Map(input.projectConfigs.map(cfg => [cfg.id, cfg]));

  const itemsByProject = new Map<string, PendingDeliveryItem[]>();
  for (const business of input.businessTasks) {
    const eligibility = evaluateCandidate(business);
    if (!eligibility.eligible) continue;
    const cfg = configById.get(business.projectId);
    const policy = cfg?.delivery ?? DEFAULT_DELIVERY_POLICY;
    const urgentLookup = new Map(
      policy.verification.urgentLabels.map(label => [label.trim().toLowerCase(), label.trim()]),
    );
    const issueLabels = resolveIssueLabels(business, normalizedLabels);
    const matchedUrgentLabels: string[] = [];
    const seenMatched = new Set<string>();
    for (const label of issueLabels) {
      const lower = label.trim().toLowerCase();
      if (!lower || !urgentLookup.has(lower) || seenMatched.has(lower)) continue;
      seenMatched.add(lower);
      matchedUrgentLabels.push(label.trim());
    }

    const readyWorkers = business.workers.filter(
      worker =>
        worker.formalCompletion === 'delivered'
        && worker.deliveryReady === true
        && (worker.assignedInCurrentCycle !== false || (worker.completedAt ?? worker.updatedAt) >= business.lifecycle.at),
    );
    const latestWorker =
      business.workers.find(worker => worker.id === eligibility.latestWorkerId)
      ?? [...readyWorkers].sort((a, b) => (b.completedAt ?? b.updatedAt) - (a.completedAt ?? a.updatedAt) || a.id.localeCompare(b.id))[0]
      ?? null;
    const waitingSince = eligibility.readyAt > 0 ? eligibility.readyAt : business.updatedAt;
    const waitingMinutes = Math.max(0, Math.floor((nowMs - waitingSince) / 60_000));
    const { repository, issueNumber } = resolveRepoAndIssue(business);
    const deliveryReferences = [...new Set(readyWorkers.flatMap(worker => worker.deliveryReferences ?? []))];
    const completionSummary =
      latestWorker?.completionSummary
      ?? readyWorkers.find(worker => worker.completionSummary)?.completionSummary
      ?? null;
    const latestWorkerSummary = latestWorker?.summary.text?.trim() ? latestWorker.summary.text : null;

    const item: PendingDeliveryItem = {
      businessTaskId: business.id,
      projectId: business.projectId,
      repository,
      issueNumber,
      title: business.title,
      trustLevel: business.trustLevel ?? 'supervised',
      waitingSince,
      waitingMinutes,
      isUrgentException: matchedUrgentLabels.length > 0,
      matchedUrgentLabels,
      latestWorkerId: latestWorker?.id ?? null,
      latestWorkerSummary,
      completionSummary,
      deliveryReferences,
    };

    const list = itemsByProject.get(business.projectId) ?? [];
    list.push(item);
    itemsByProject.set(business.projectId, list);
  }

  const orderedProjectIds: string[] = [];
  const seenProjectIds = new Set<string>();
  for (const cfg of input.projectConfigs) {
    if (!seenProjectIds.has(cfg.id)) {
      seenProjectIds.add(cfg.id);
      orderedProjectIds.push(cfg.id);
    }
  }
  for (const projectId of itemsByProject.keys()) {
    if (!seenProjectIds.has(projectId)) {
      seenProjectIds.add(projectId);
      orderedProjectIds.push(projectId);
    }
  }

  return orderedProjectIds.map((projectId): ProjectDeliveryQueueSnapshot => {
    const cfg = configById.get(projectId);
    const dash = projectDashById.get(projectId);
    const policy = structuredClone(cfg?.delivery ?? DEFAULT_DELIVERY_POLICY);
    const coordinatorTaskId = dash?.coordinatorTaskId ?? '';
    const projectName = dash?.name ?? cfg?.name ?? projectId;
    const items = itemsByProject.get(projectId) ?? [];

    const byRepoKey = new Map<string, { repository: string; items: PendingDeliveryItem[] }>();
    for (const item of items) {
      const repoKey = item.repository.toLowerCase();
      let bucket = byRepoKey.get(repoKey);
      if (!bucket) {
        bucket = { repository: item.repository, items: [] };
        byRepoKey.set(repoKey, bucket);
      }
      bucket.items.push(item);
    }

    const groups: RepoDeliveryBatchGroup[] = [...byRepoKey.values()]
      .sort((a, b) => a.repository.localeCompare(b.repository))
      .map(bucket => {
        const sortedItems = [...bucket.items].sort(
          (a, b) =>
            a.waitingSince - b.waitingSince
            || (a.issueNumber ?? Number.MAX_SAFE_INTEGER) - (b.issueNumber ?? Number.MAX_SAFE_INTEGER)
            || a.businessTaskId.localeCompare(b.businessTaskId),
        );
        const repoKey = bucket.repository.toLowerCase();
        const quota = policy.pr.repoOpenPrLimits.find(entry => entry.repository.toLowerCase() === repoKey);
        const { triggerStatus, triggerReason, oldestWaitMinutes } = computeGroupTrigger(policy, sortedItems);
        return {
          projectId,
          coordinatorTaskId,
          repository: bucket.repository,
          maxOpenPrs: quota ? quota.maxOpenPrs : null,
          triggerStatus,
          triggerReason,
          batchSize: policy.verification.batchSize,
          maxWaitMinutes: policy.verification.maxWaitMinutes,
          maxIssuesPerPr: policy.pr.maxIssuesPerPr,
          oldestWaitMinutes,
          items: sortedItems,
        };
      });

    const readyGroupCount = groups.filter(
      group => group.triggerStatus === 'ready_by_count' || group.triggerStatus === 'ready_by_wait',
    ).length;

    return {
      projectId,
      projectName,
      coordinatorTaskId,
      policy,
      totalPendingCount: items.length,
      readyGroupCount,
      groups,
    };
  });
}
