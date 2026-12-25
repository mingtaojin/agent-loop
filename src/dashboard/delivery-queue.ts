import type { WorkerRouteSlotSnapshot } from '../control/worker-slots.js';
import {
  DEFAULT_DELIVERY_POLICY,
  evaluateBusinessDeliveryEligibility,
  extractMentionedRepositoriesFromText,
  extractTargetRepositoriesFromDeliveryReferences,
  isBatchDeliveryTaskText,
  resolveBusinessTargetRepositories,
  resolveRepoPrQuotaRule,
  type BusinessTask,
  type DeliveryPolicy,
  type EffectiveRepoPrQuotaRule,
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

export interface InFlightDeliveryBatch {
  businessTaskId: BusinessTask['id'];
  title: string;
  runningWorkerCount: number;
  nodes: string[];
  phase: 'in_flight' | 'post_merge_cleanup';
}

export interface DeliveryDispatchBlocker {
  kind: 'in_flight_batch' | 'slots_saturated';
  label: string;
  detail: string;
}

export interface PendingDeliveryItem {
  businessTaskId: BusinessTask['id'];
  projectId: string;
  repository: string;
  issueRepository: string;
  targetRepositories: string[];
  isCrossRepo: boolean;
  companionRepositories: string[];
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
  quotaRule: EffectiveRepoPrQuotaRule | null;
  triggerStatus: DeliveryQueueTriggerStatus;
  triggerReason: string;
  batchSize: number;
  maxWaitMinutes: number;
  maxIssuesPerPr: number;
  oldestWaitMinutes: number;
  inFlightBatches: InFlightDeliveryBatch[];
  dispatchBlockers: DeliveryDispatchBlocker[];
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
  workerSlots?: readonly WorkerRouteSlotSnapshot[];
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

const POST_MERGE_CLEANUP_PATTERN = /(?:已合入\s*main|PR\s*#\d+\s*已合入|\bMERGED\b.*(?:回执|评论|清场|标签)|仅剩(?:评论|回执|清场|标签))/i;

function detectInFlightBatchesByRepo(
  businessTasks: readonly BusinessTaskCard[],
  projectId: string,
  knownRepositories: readonly string[],
): Map<string, InFlightDeliveryBatch[]> {
  const byRepo = new Map<string, InFlightDeliveryBatch[]>();
  for (const business of businessTasks) {
    if (business.projectId !== projectId || business.lifecycle.kind !== 'active') continue;
    const runningWorkers = business.workers.filter(
      worker => worker.status === 'running' || worker.executionStatus === 'running',
    );
    if (runningWorkers.length === 0) continue;

    const batchTitleHit =
      isBatchDeliveryTaskText(business.title)
      || runningWorkers.some(worker => isBatchDeliveryTaskText(worker.displayTitle) || isBatchDeliveryTaskText(worker.title));
    if (!batchTitleHit) continue;

    const refRepos = extractTargetRepositoriesFromDeliveryReferences(
      business.workers.flatMap(worker => worker.deliveryReferences ?? []),
    );
    const titleText = [
      business.title,
      ...runningWorkers.map(worker => worker.displayTitle || worker.title),
    ].join(' ');
    const mentionedRepos = extractMentionedRepositoriesFromText(titleText, knownRepositories);
    const matchedRepos = mentionedRepos.length > 0 ? mentionedRepos : refRepos;
    if (matchedRepos.length === 0) continue;

    const nodes = [...new Set(
      runningWorkers
        .map(worker => worker.execution?.node || worker.threadNode || 'local')
        .filter(Boolean),
    )];
    const summaryText = runningWorkers.map(worker => worker.summary?.text || '').join(' ');
    const phase: InFlightDeliveryBatch['phase'] = POST_MERGE_CLEANUP_PATTERN.test(summaryText)
      ? 'post_merge_cleanup'
      : 'in_flight';

    const entry: InFlightDeliveryBatch = {
      businessTaskId: business.id,
      title: business.title,
      runningWorkerCount: runningWorkers.length,
      nodes,
      phase,
    };

    for (const repo of matchedRepos) {
      const repoKey = repo.toLowerCase();
      const list = byRepo.get(repoKey) ?? [];
      list.push(entry);
      byRepo.set(repoKey, list);
    }
  }
  return byRepo;
}

function buildSlotBlocker(workerSlots: readonly WorkerRouteSlotSnapshot[] | undefined): DeliveryDispatchBlocker | null {
  if (!workerSlots || workerSlots.length === 0) return null;
  const limitedRoutes = workerSlots.filter(route => route.limit !== null && route.limit > 0);
  if (limitedRoutes.length === 0) return null;
  const saturated = limitedRoutes.filter(route => {
    const activeCount = new Set([...route.runningTaskIds, ...route.reservedTaskIds]).size;
    return activeCount >= (route.limit ?? 0) && route.queued.length > 0;
  });
  if (saturated.length === 0) return null;
  const hasUnlimitedRoute = workerSlots.some(route => route.limit === null);
  const details = saturated.map(route => {
    const activeCount = new Set([...route.runningTaskIds, ...route.reservedTaskIds]).size;
    return `${route.routeKey} ${activeCount}/${route.limit}（排队 ${route.queued.length}）`;
  });
  return {
    kind: 'slots_saturated',
    label: hasUnlimitedRoute ? '部分节点槽位排队' : '节点槽位已满',
    detail: hasUnlimitedRoute
      ? `受限节点正在排队：${details.join('；')}（若任务不依赖受限节点，可优先分流至其他空闲节点）`
      : `当前执行槽位已满：${details.join('；')}，合批任务将按高优先级插队等待首个空位`,
  };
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
  const uniquePendingIdsByProject = new Map<string, Set<string>>();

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
    const { repository: issueRepository, issueNumber } = resolveRepoAndIssue(business);
    const deliveryReferences = [...new Set(readyWorkers.flatMap(worker => worker.deliveryReferences ?? []))];
    const targetRepositories = resolveBusinessTargetRepositories({
      deliveryReferences,
      issueRepository,
      fallbackRepository: '未归属仓库',
      splitCrossRepoIssues: policy.pr.splitCrossRepoIssues,
    });
    const effectiveTargets = targetRepositories.length > 0 ? targetRepositories : [issueRepository];
    const isCrossRepo = effectiveTargets.length > 1;
    const completionSummary =
      latestWorker?.completionSummary
      ?? readyWorkers.find(worker => worker.completionSummary)?.completionSummary
      ?? null;
    const latestWorkerSummary = latestWorker?.summary.text?.trim() ? latestWorker.summary.text : null;

    let idSet = uniquePendingIdsByProject.get(business.projectId);
    if (!idSet) {
      idSet = new Set<string>();
      uniquePendingIdsByProject.set(business.projectId, idSet);
    }
    idSet.add(business.id);

    const list = itemsByProject.get(business.projectId) ?? [];
    for (const targetRepo of effectiveTargets) {
      const companionRepositories = effectiveTargets.filter(
        other => other.toLowerCase() !== targetRepo.toLowerCase(),
      );
      list.push({
        businessTaskId: business.id,
        projectId: business.projectId,
        repository: targetRepo,
        issueRepository,
        targetRepositories: effectiveTargets,
        isCrossRepo,
        companionRepositories,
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
      });
    }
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

  const slotBlocker = buildSlotBlocker(input.workerSlots);

  return orderedProjectIds.map((projectId): ProjectDeliveryQueueSnapshot => {
    const cfg = configById.get(projectId);
    const dash = projectDashById.get(projectId);
    const policy = structuredClone(cfg?.delivery ?? DEFAULT_DELIVERY_POLICY);
    const coordinatorTaskId = dash?.coordinatorTaskId ?? '';
    const projectName = dash?.name ?? cfg?.name ?? projectId;
    const items = itemsByProject.get(projectId) ?? [];
    const totalPendingCount = uniquePendingIdsByProject.get(projectId)?.size ?? 0;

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

    const knownRepos = [
      ...(cfg?.repositories.map(repo => repo.name) ?? []),
      ...policy.pr.repoOpenPrLimits.map(entry => entry.repository),
      ...[...byRepoKey.values()].map(bucket => bucket.repository),
    ];
    const inFlightByRepo = detectInFlightBatchesByRepo(input.businessTasks, projectId, knownRepos);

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
        const quotaRule = resolveRepoPrQuotaRule(policy, bucket.repository);
        const { triggerStatus, triggerReason, oldestWaitMinutes } = computeGroupTrigger(policy, sortedItems);
        const inFlightBatches = inFlightByRepo.get(repoKey) ?? [];
        const activeBlockingBatches = inFlightBatches.filter(batch => batch.phase === 'in_flight');
        const dispatchBlockers: DeliveryDispatchBlocker[] = [];
        if (activeBlockingBatches.length > 0) {
          const sample = activeBlockingBatches[0]!;
          const nodeDesc = sample.nodes.length > 0 ? ` [${sample.nodes.join(', ')}]` : '';
          dispatchBlockers.push({
            kind: 'in_flight_batch',
            label: activeBlockingBatches.length > 1
              ? `前序合批在途 (${activeBlockingBatches.length})`
              : '前序合批在途',
            detail: `同仓库已有在途合批任务${nodeDesc}：${sample.title}`,
          });
        }
        if (slotBlocker && (triggerStatus === 'ready_by_count' || triggerStatus === 'ready_by_wait')) {
          dispatchBlockers.push(slotBlocker);
        }
        return {
          projectId,
          coordinatorTaskId,
          repository: bucket.repository,
          maxOpenPrs: quotaRule ? quotaRule.maxOpenPrs : null,
          quotaRule,
          triggerStatus,
          triggerReason,
          batchSize: policy.verification.batchSize,
          maxWaitMinutes: policy.verification.maxWaitMinutes,
          maxIssuesPerPr: policy.pr.maxIssuesPerPr,
          oldestWaitMinutes,
          inFlightBatches,
          dispatchBlockers,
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
      totalPendingCount,
      readyGroupCount,
      groups,
    };
  });
}
