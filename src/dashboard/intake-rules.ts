import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { applyReloadableConfig, configSchema, loadConfig, type Config } from '../config.js';
import {
  collectionRepositorySchema,
  DEFAULT_DELIVERY_POLICY,
  DEFAULT_TRUST_POLICY,
  deliveryPolicySchema,
  matchSource,
  type CollectionRepository,
  type Criteria,
  type DeliveryPolicy,
  type Source,
  type TrustLevel,
  type TrustPolicy,
} from '../domain.js';
import type { ControlPlaneStore } from '../storage/index.js';

const updateIntakeRulesPayloadSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  repositories: z.array(collectionRepositorySchema).max(1_000).optional(),
  delivery: deliveryPolicySchema.optional(),
}).refine(
  value => value.repositories !== undefined || value.delivery !== undefined,
  '请至少提供 repositories 或 delivery 中的一项配置更新',
);

const previewIntakeRulesPayloadSchema = z.strictObject({
  projectId: z.string().trim().min(1),
  repositories: z.array(collectionRepositorySchema).max(1_000),
  troubleshootIssue: z.union([z.string().trim().max(128), z.number().int().positive()]).optional(),
});

export interface IntakeFacetItem {
  value: string;
  count: number;
}

export interface IntakeSampleIssue {
  repository: string;
  number: number;
  title: string;
  url: string;
  state: 'open' | 'closed';
  assignees: string[];
  labels: string[];
  nativeType: string | null;
  inferredType?: string | null;
  trustLevel?: TrustLevel | null;
}

export interface IntakePreviewDiff {
  newlyMatchingCount: number;
  noLongerMatchingCount: number;
  trackedNoLongerMatchingCount: number;
  reasonChangedCount: number;
}

export interface IntakeDisjunctiveOpenSummary {
  openCount: number;
  reasons: Record<string, number>;
  reasonSamples: Record<string, IntakeSampleIssue[]>;
}

export interface IntakeTroubleshootStep {
  step: number;
  key: string;
  label: string;
  status: 'pass' | 'fail' | 'skip';
  independentPass: boolean;
  detail: string;
}

export interface IntakeTroubleshootResult {
  query: string;
  found: boolean;
  issue: IntakeSampleIssue | null;
  alreadyTracked: boolean;
  matches: boolean;
  stoppedReason: string | null;
  steps: IntakeTroubleshootStep[];
}

export interface IntakeStaticIssue {
  severity: 'error' | 'warn';
  code: 'label_polarity_conflict' | 'empty_task_types' | 'case_variant_label';
  repository: string;
  message: string;
  label?: string;
}

export interface IntakePreviewResult {
  projectId: string;
  lastSyncedAt: number | null;
  totalObserved: number;
  pullRequestsSkipped: number;
  alreadyTracked: number;
  trackedNoLongerMatchingCount: number;
  totalMatchingCount: number;
  wouldNewlyMatchCount: number;
  wouldNewlyMatchSamples: IntakeSampleIssue[];
  filteredCount: number;
  filteredReasons: Record<string, number>;
  filteredReasonSamples: Record<string, IntakeSampleIssue[]>;
  disjunctiveOpen: IntakeDisjunctiveOpenSummary;
  diff: IntakePreviewDiff;
  staticIssues: IntakeStaticIssue[];
  highRiskReasons: string[];
  troubleshoot: IntakeTroubleshootResult | null;
  warnings: string[];
}

export interface ProjectIntakeSnapshot {
  id: string;
  name: string;
  repositories: CollectionRepository[];
  trust: TrustPolicy;
  delivery: DeliveryPolicy;
  lastSyncedAt: number | null;
  stats: {
    totalObserved: number;
    trackedCount: number;
    filteredCount: number;
    pullRequestsSkipped: number;
  };
  suggestions: {
    assignees: string[];
    labels: string[];
    nativeTypes: string[];
    repositories: string[];
  };
  facets: {
    assignees: IntakeFacetItem[];
    labels: IntakeFacetItem[];
    nativeTypes: IntakeFacetItem[];
    repositories: IntakeFacetItem[];
  };
  preview: IntakePreviewResult;
}

export interface IntakeRulesResponse {
  configured: boolean;
  editable: boolean;
  readonlyReason: string | null;
  pollIntervalMs: number;
  hasGitHubToken: boolean;
  projects: ProjectIntakeSnapshot[];
}

export interface SaveIntakeRulesResult {
  ok: true;
  project: ProjectIntakeSnapshot;
  triggeredCollection: boolean;
  notifiedCoordinator: boolean;
  note: string;
}

export interface IntakeRulesSavedEvent {
  projectId: string;
  repositoriesChanged: boolean;
  deliveryChanged: boolean;
  delivery: DeliveryPolicy;
}

export interface IntakeRulesController {
  snapshot(store: ControlPlaneStore | null, options: { editable: boolean; readonlyReason: string | null }): IntakeRulesResponse;
  preview(store: ControlPlaneStore | null, rawPayload: unknown): IntakePreviewResult;
  save(store: ControlPlaneStore | null, rawPayload: unknown): Promise<SaveIntakeRulesResult>;
}

interface StoredIssueRow {
  issue_id: string;
  repository: string;
  number: number;
  url: string;
  title: string;
  body: string;
  state: 'open' | 'closed';
  assignees_json: string;
  labels_json: string;
  native_type: string | null;
  updated_at: string;
  is_pull_request: number;
  match_status: 'tracked' | 'filtered';
  match_reason: string;
  last_seen_at: number;
}

function uniqueTrimmed(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const value = raw.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function cleanRecordMap(record: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(record)) {
    const key = rawKey.trim();
    const value = rawValue.trim();
    if (!key || !value) continue;
    out[key] = value;
  }
  return out;
}

export function normalizeCollectionRepositories(repositories: readonly CollectionRepository[]): CollectionRepository[] {
  const seenRepos = new Set<string>();
  return repositories.map(repo => {
    const name = repo.name.trim();
    const key = name.toLowerCase();
    if (seenRepos.has(key)) {
      throw new Error(`仓库 ${name} 重复配置，同一项目内不能重复添加相同仓库`);
    }
    seenRepos.add(key);
    const stateSet = new Set(repo.criteria.states);
    const states: Criteria['states'] = [];
    if (stateSet.has('open')) states.push('open');
    if (stateSet.has('closed')) states.push('closed');
    const taskTypes = repo.criteria.taskTypes === null ? null : uniqueTrimmed(repo.criteria.taskTypes);
    return collectionRepositorySchema.parse({
      name,
      criteria: {
        states,
        assigneesAny: uniqueTrimmed(repo.criteria.assigneesAny),
        taskTypes,
        labelsAll: uniqueTrimmed(repo.criteria.labelsAll),
        labelsAny: uniqueTrimmed(repo.criteria.labelsAny),
        labelsNone: uniqueTrimmed(repo.criteria.labelsNone),
        nativeTypes: cleanRecordMap(repo.criteria.nativeTypes),
        typeLabels: cleanRecordMap(repo.criteria.typeLabels),
      },
    });
  });
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function readStoredProjectIssues(store: ControlPlaneStore | null, projectId: string): StoredIssueRow[] {
  if (!store || !store.isAvailable()) return [];
  try {
    return store.db.prepare(
      `SELECT issue_id, repository, number, url, title, body, state, assignees_json, labels_json,
              native_type, updated_at, is_pull_request, match_status, match_reason, last_seen_at
       FROM project_issues
       WHERE project_id = ?
       ORDER BY number DESC, rowid DESC`,
    ).all(projectId) as unknown as StoredIssueRow[];
  } catch {
    return [];
  }
}

function hydrateStoredIssue(row: StoredIssueRow): Source {
  return {
    id: row.issue_id,
    repository: row.repository,
    number: row.number,
    url: row.url,
    title: row.title,
    body: row.body,
    state: row.state,
    assignees: parseJsonStringArray(row.assignees_json),
    labels: parseJsonStringArray(row.labels_json),
    nativeType: row.native_type,
    updatedAt: row.updated_at,
    isPullRequest: row.is_pull_request === 1,
  };
}

function sortedFacets(counter: Map<string, number>, limit: number): IntakeFacetItem[] {
  return [...counter.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([value, count]) => ({ value, count }));
}

function buildFacetsAndSuggestions(rows: readonly StoredIssueRow[], repositories: readonly CollectionRepository[]) {
  const assignees = new Map<string, number>();
  const labels = new Map<string, number>();
  const nativeTypes = new Map<string, number>();
  const repoCounts = new Map<string, number>();

  for (const repo of repositories) {
    if (!repoCounts.has(repo.name)) repoCounts.set(repo.name, 0);
  }

  for (const row of rows) {
    if (row.is_pull_request === 1) continue;
    repoCounts.set(row.repository, (repoCounts.get(row.repository) ?? 0) + 1);
    for (const assignee of parseJsonStringArray(row.assignees_json)) {
      assignees.set(assignee, (assignees.get(assignee) ?? 0) + 1);
    }
    for (const label of parseJsonStringArray(row.labels_json)) {
      labels.set(label, (labels.get(label) ?? 0) + 1);
    }
    if (row.native_type) {
      nativeTypes.set(row.native_type, (nativeTypes.get(row.native_type) ?? 0) + 1);
    }
  }

  for (const repo of repositories) {
    for (const assignee of repo.criteria.assigneesAny) {
      if (!assignees.has(assignee)) assignees.set(assignee, 0);
    }
    for (const label of [...repo.criteria.labelsAll, ...repo.criteria.labelsAny, ...repo.criteria.labelsNone]) {
      if (!labels.has(label)) labels.set(label, 0);
    }
    for (const nativeKey of Object.keys(repo.criteria.nativeTypes)) {
      if (!nativeTypes.has(nativeKey)) nativeTypes.set(nativeKey, 0);
    }
    for (const typeLabel of Object.keys(repo.criteria.typeLabels)) {
      if (!labels.has(typeLabel)) labels.set(typeLabel, 0);
    }
  }

  const facets = {
    assignees: sortedFacets(assignees, 500),
    labels: sortedFacets(labels, 500),
    nativeTypes: sortedFacets(nativeTypes, 200),
    repositories: sortedFacets(repoCounts, 200),
  };

  return {
    facets,
    suggestions: {
      assignees: facets.assignees.map(item => item.value),
      labels: facets.labels.map(item => item.value),
      nativeTypes: facets.nativeTypes.map(item => item.value),
      repositories: [...repoCounts.keys()].sort((a, b) => a.localeCompare(b)),
    },
  };
}

function resolveTrustLevelForType(taskType: string | null, trust: TrustPolicy): TrustLevel {
  if (taskType && trust.byTaskType[taskType]) return trust.byTaskType[taskType];
  return trust.fallback;
}

function toSampleIssue(source: Source, inferredType?: string | null, trust?: TrustPolicy): IntakeSampleIssue {
  return {
    repository: source.repository,
    number: source.number,
    title: source.title,
    url: source.url,
    state: source.state,
    assignees: source.assignees,
    labels: source.labels,
    nativeType: source.nativeType,
    ...(inferredType !== undefined ? { inferredType } : {}),
    ...(inferredType !== undefined && trust ? { trustLevel: resolveTrustLevelForType(inferredType, trust) } : {}),
  };
}

function evaluateTypeStage(source: Source, criteria: Criteria): { pass: boolean; reason: string; inferredType: string | null; detail: string } {
  if (criteria.taskTypes === null) {
    return { pass: true, reason: 'issue', inferredType: 'issue', detail: '已设为「不限类型」，所有非 PR 工单放行' };
  }
  const labelTypes = new Set(source.labels.flatMap(label => criteria.typeLabels[label] ? [criteria.typeLabels[label]] : []));
  const native = source.nativeType === null ? undefined : criteria.nativeTypes[source.nativeType];
  if (source.nativeType !== null && !native) {
    return { pass: false, reason: 'unmapped_native_type', inferredType: null, detail: `原生类型「${source.nativeType}」未配置映射` };
  }
  if (labelTypes.size > 1 || (native && [...labelTypes].some(type => type !== native))) {
    return { pass: false, reason: 'conflicting_type', inferredType: null, detail: '原生类型与标签映射类型冲突' };
  }
  const resolved = native ?? [...labelTypes][0] ?? null;
  if (!resolved) {
    return { pass: false, reason: 'unclassified', inferredType: null, detail: '缺少原生类型或可识别的类型标签' };
  }
  if (!criteria.taskTypes.includes(resolved)) {
    return { pass: false, reason: 'type_not_enabled', inferredType: resolved, detail: `识别为 ${resolved}，但该类型未在允许列表中勾选` };
  }
  return { pass: true, reason: resolved, inferredType: resolved, detail: `识别为 ${resolved}` };
}

function collectStaticIssues(repositories: readonly CollectionRepository[]): IntakeStaticIssue[] {
  const issues: IntakeStaticIssue[] = [];
  for (const repo of repositories) {
    const { criteria } = repo;
    if (criteria.states.length > 0 && criteria.taskTypes !== null && criteria.taskTypes.length === 0) {
      issues.push({
        severity: 'error',
        code: 'empty_task_types',
        repository: repo.name,
        message: `仓库 ${repo.name} 已选择「限定类型」但未勾选任何任务类型，规则将永不命中。`,
      });
    }
    const excluded = new Set(criteria.labelsNone);
    const includeLabels = new Set([...criteria.labelsAll, ...criteria.labelsAny]);
    for (const label of includeLabels) {
      if (excluded.has(label)) {
        issues.push({
          severity: 'error',
          code: 'label_polarity_conflict',
          repository: repo.name,
          label,
          message: `仓库 ${repo.name} 中标签「${label}」同时出现在包含条件与排除条件中，规则将冲突。`,
        });
      }
    }
    const allLabels = uniqueTrimmed([...criteria.labelsAll, ...criteria.labelsAny, ...criteria.labelsNone]);
    const byLower = new Map<string, string[]>();
    for (const label of allLabels) {
      const lower = label.toLowerCase();
      const list = byLower.get(lower) ?? [];
      list.push(label);
      byLower.set(lower, list);
    }
    for (const group of byLower.values()) {
      if (group.length > 1) {
        issues.push({
          severity: 'warn',
          code: 'case_variant_label',
          repository: repo.name,
          label: group[0],
          message: `仓库 ${repo.name} 存在仅大小写不同的标签：${group.join(' / ')}（GitHub 标签严格区分大小写）。`,
        });
      }
    }
  }
  return issues;
}

function troubleshootSingleIssue(
  rows: readonly StoredIssueRow[],
  repositories: readonly CollectionRepository[],
  trust: TrustPolicy,
  rawQuery: string | number | undefined,
): IntakeTroubleshootResult | null {
  if (rawQuery === undefined || rawQuery === null) return null;
  const query = String(rawQuery).trim();
  if (!query) return null;

  const repoMatch = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(query);
  const numMatch = /^#?(\d+)$/.exec(query);
  let targetRow: StoredIssueRow | undefined;
  if (repoMatch) {
    const repoNorm = repoMatch[1]!.toLowerCase();
    const num = Number(repoMatch[2]);
    targetRow = rows.find(row => row.repository.toLowerCase() === repoNorm && row.number === num);
  } else if (numMatch) {
    const num = Number(numMatch[1]);
    targetRow = rows.find(row => row.number === num);
  } else {
    const lower = query.toLowerCase();
    targetRow = rows.find(row => row.title.toLowerCase().includes(lower));
  }

  if (!targetRow) {
    return {
      query,
      found: false,
      issue: null,
      alreadyTracked: false,
      matches: false,
      stoppedReason: null,
      steps: [],
    };
  }

  const source = hydrateStoredIssue(targetRow);
  const repoMap = new Map(repositories.map(repo => [repo.name.toLowerCase(), repo]));
  const repoConfig = repoMap.get(source.repository.toLowerCase());
  const alreadyTracked = targetRow.match_status === 'tracked';

  if (source.isPullRequest) {
    return {
      query,
      found: true,
      issue: toSampleIssue(source, null),
      alreadyTracked,
      matches: false,
      stoppedReason: 'pull_request',
      steps: [{
        step: 0,
        key: 'pull_request',
        label: '非 Pull Request 校验',
        status: 'fail',
        independentPass: false,
        detail: '该条目为拉取请求（PR），自动接单引擎始终跳过 PR',
      }],
    };
  }

  if (!repoConfig) {
    return {
      query,
      found: true,
      issue: toSampleIssue(source, null),
      alreadyTracked,
      matches: false,
      stoppedReason: 'unconfigured_repository',
      steps: [{
        step: 0,
        key: 'unconfigured_repository',
        label: '监听仓库匹配',
        status: 'fail',
        independentPass: false,
        detail: `仓库 ${source.repository} 不在当前草稿的监听仓库列表中`,
      }],
    };
  }

  const { criteria } = repoConfig;
  const labelsSet = new Set(source.labels);
  const typeEval = evaluateTypeStage(source, criteria);
  const statePass = criteria.states.includes(source.state);
  const assigneePass = criteria.assigneesAny.length === 0
    || criteria.assigneesAny.some(name => source.assignees.some(assignee => assignee.toLowerCase() === name.toLowerCase()));
  const missingAll = criteria.labelsAll.filter(label => !labelsSet.has(label));
  const labelsAllPass = missingAll.length === 0;
  const matchedAny = criteria.labelsAny.filter(label => labelsSet.has(label));
  const labelsAnyPass = criteria.labelsAny.length === 0 || matchedAny.length > 0;
  const hitExcluded = criteria.labelsNone.filter(label => labelsSet.has(label));
  const labelsNonePass = hitExcluded.length === 0;

  const rawStages: { step: number; key: string; label: string; pass: boolean; reason: string; detail: string }[] = [
    {
      step: 1,
      key: 'type',
      label: '工单类型',
      pass: typeEval.pass,
      reason: typeEval.reason,
      detail: typeEval.pass && typeEval.inferredType
        ? `${typeEval.detail}（${resolveTrustLevelForType(typeEval.inferredType, trust) === 'auto' ? '全自动' : resolveTrustLevelForType(typeEval.inferredType, trust) === 'supervised' ? '人工监督' : '手动审批'}）`
        : typeEval.detail,
    },
    {
      step: 2,
      key: 'state',
      label: '工单状态',
      pass: statePass,
      reason: 'state',
      detail: statePass
        ? `${source.state}（符合）`
        : criteria.states.length === 0
          ? `当前仓库未勾选任何状态（已暂停接单）`
          : `工单为 ${source.state}，当前仅监听 ${criteria.states.join(' / ')}`,
    },
    {
      step: 3,
      key: 'assignee',
      label: '指定经办人',
      pass: assigneePass,
      reason: 'assignee',
      detail: criteria.assigneesAny.length === 0
        ? '未限制经办人'
        : assigneePass
          ? `命中 ${source.assignees.map(a => '@' + a).join(', ')}`
          : source.assignees.length === 0
            ? '该工单未指派经办人'
            : `当前经办人 ${source.assignees.map(a => '@' + a).join(', ')} 不在限定名单`,
    },
    {
      step: 4,
      key: 'labels_all',
      label: '必须全部包含标签',
      pass: labelsAllPass,
      reason: 'labels_all',
      detail: criteria.labelsAll.length === 0
        ? '未设置必含标签'
        : labelsAllPass
          ? `已全部包含（${criteria.labelsAll.join(', ')}）`
          : `缺少：${missingAll.join(', ')}`,
    },
    {
      step: 5,
      key: 'labels_any',
      label: '命中任一标签',
      pass: labelsAnyPass,
      reason: 'labels_any',
      detail: criteria.labelsAny.length === 0
        ? '未设置任一标签'
        : labelsAnyPass
          ? `已命中：${matchedAny.join(', ')}`
          : `未命中任一目标标签（需其一：${criteria.labelsAny.join(', ')}）`,
    },
    {
      step: 6,
      key: 'labels_none',
      label: '排除标签',
      pass: labelsNonePass,
      reason: 'labels_none',
      detail: criteria.labelsNone.length === 0
        ? '未设置排除标签'
        : labelsNonePass
          ? '未命中任何排除标签'
          : `命中排除标签：${hitExcluded.join(', ')}`,
    },
  ];

  let shortCircuited = false;
  let stoppedReason: string | null = null;
  const steps: IntakeTroubleshootStep[] = rawStages.map(stage => {
    if (shortCircuited) {
      return {
        step: stage.step,
        key: stage.key,
        label: stage.label,
        status: 'skip',
        independentPass: stage.pass,
        detail: `短路跳过（独立评估：${stage.pass ? '通过' : stage.detail}）`,
      };
    }
    if (!stage.pass) {
      shortCircuited = true;
      stoppedReason = stage.reason;
      return {
        step: stage.step,
        key: stage.key,
        label: stage.label,
        status: 'fail',
        independentPass: false,
        detail: stage.detail,
      };
    }
    return {
      step: stage.step,
      key: stage.key,
      label: stage.label,
      status: 'pass',
      independentPass: true,
      detail: stage.detail,
    };
  });

  return {
    query,
    found: true,
    issue: toSampleIssue(source, typeEval.inferredType, trust),
    alreadyTracked,
    matches: !shortCircuited,
    stoppedReason,
    steps,
  };
}

export function previewProjectIntakeRules(
  store: ControlPlaneStore | null,
  projectId: string,
  repositories: readonly CollectionRepository[],
  hasGitHubToken: boolean,
  preloadedRows?: readonly StoredIssueRow[],
  options?: {
    savedRepositories?: readonly CollectionRepository[];
    trust?: TrustPolicy;
    troubleshootIssue?: string | number;
  },
): IntakePreviewResult {
  const rows = preloadedRows ?? readStoredProjectIssues(store, projectId);
  const trust = options?.trust ?? DEFAULT_TRUST_POLICY;
  const savedRepos = options?.savedRepositories ?? repositories;
  const repoMap = new Map(repositories.map(repo => [repo.name.toLowerCase(), repo]));
  const savedRepoMap = new Map(savedRepos.map(repo => [repo.name.toLowerCase(), repo]));
  const observedRepos = new Set<string>();

  let lastSyncedAt: number | null = null;
  let totalObserved = 0;
  let pullRequestsSkipped = 0;
  let alreadyTracked = 0;
  let trackedNoLongerMatchingCount = 0;
  let totalMatchingCount = 0;
  let wouldNewlyMatchCount = 0;
  let filteredCount = 0;

  let diffNewlyMatchingCount = 0;
  let diffNoLongerMatchingCount = 0;
  let diffReasonChangedCount = 0;

  let disjunctiveOpenCount = 0;
  const disjunctiveCounts = new Map<string, number>();
  const disjunctiveSamplesMap = new Map<string, IntakeSampleIssue[]>();

  const reasonCounts = new Map<string, number>();
  const reasonSamplesMap = new Map<string, IntakeSampleIssue[]>();
  const samples: IntakeSampleIssue[] = [];

  const pushSample = (map: Map<string, IntakeSampleIssue[]>, key: string, sample: IntakeSampleIssue, cap = 8) => {
    const list = map.get(key) ?? [];
    if (list.length < cap) {
      list.push(sample);
      map.set(key, list);
    }
  };

  for (const row of rows) {
    if (typeof row.last_seen_at === 'number' && Number.isFinite(row.last_seen_at)) {
      if (lastSyncedAt === null || row.last_seen_at > lastSyncedAt) lastSyncedAt = row.last_seen_at;
    }
    observedRepos.add(row.repository.toLowerCase());
    if (row.is_pull_request === 1) {
      pullRequestsSkipped++;
      continue;
    }
    totalObserved++;
    const isTracked = row.match_status === 'tracked';
    if (isTracked) alreadyTracked++;

    const source = hydrateStoredIssue(row);
    const repoConfig = repoMap.get(row.repository.toLowerCase());
    const savedRepoConfig = savedRepoMap.get(row.repository.toLowerCase());

    const draftDecision = repoConfig
      ? matchSource(source, repoConfig.criteria)
      : { matches: false, reason: 'unconfigured_repository' };
    const savedDecision = savedRepoConfig
      ? matchSource(source, savedRepoConfig.criteria)
      : { matches: false, reason: 'unconfigured_repository' };

    if (draftDecision.matches && !savedDecision.matches) diffNewlyMatchingCount++;
    if (!draftDecision.matches && savedDecision.matches) diffNoLongerMatchingCount++;
    if (!draftDecision.matches && !savedDecision.matches && draftDecision.reason !== savedDecision.reason) {
      diffReasonChangedCount++;
    }

    if (draftDecision.matches) {
      totalMatchingCount++;
      if (!isTracked) {
        wouldNewlyMatchCount++;
        if (samples.length < 15) {
          samples.push(toSampleIssue(source, draftDecision.reason, trust));
        }
      }
    } else {
      filteredCount++;
      if (isTracked) trackedNoLongerMatchingCount++;
      reasonCounts.set(draftDecision.reason, (reasonCounts.get(draftDecision.reason) ?? 0) + 1);
      pushSample(reasonSamplesMap, draftDecision.reason, toSampleIssue(source, null));
    }

    // Disjunctive open faceting: independent blocker counts on open issues
    if (source.state === 'open') {
      disjunctiveOpenCount++;
      const sample = toSampleIssue(source, null);
      if (!repoConfig) {
        disjunctiveCounts.set('unconfigured_repository', (disjunctiveCounts.get('unconfigured_repository') ?? 0) + 1);
        pushSample(disjunctiveSamplesMap, 'unconfigured_repository', sample);
      } else {
        const { criteria } = repoConfig;
        const typeEval = evaluateTypeStage(source, criteria);
        if (!typeEval.pass) {
          disjunctiveCounts.set(typeEval.reason, (disjunctiveCounts.get(typeEval.reason) ?? 0) + 1);
          pushSample(disjunctiveSamplesMap, typeEval.reason, sample);
        }
        if (!criteria.states.includes('open')) {
          disjunctiveCounts.set('state', (disjunctiveCounts.get('state') ?? 0) + 1);
          pushSample(disjunctiveSamplesMap, 'state', sample);
        }
        if (criteria.assigneesAny.length && !criteria.assigneesAny.some(name => source.assignees.some(assignee => assignee.toLowerCase() === name.toLowerCase()))) {
          disjunctiveCounts.set('assignee', (disjunctiveCounts.get('assignee') ?? 0) + 1);
          pushSample(disjunctiveSamplesMap, 'assignee', sample);
        }
        const labelsSet = new Set(source.labels);
        if (!criteria.labelsAll.every(label => labelsSet.has(label))) {
          disjunctiveCounts.set('labels_all', (disjunctiveCounts.get('labels_all') ?? 0) + 1);
          pushSample(disjunctiveSamplesMap, 'labels_all', sample);
        }
        if (criteria.labelsAny.length && !criteria.labelsAny.some(label => labelsSet.has(label))) {
          disjunctiveCounts.set('labels_any', (disjunctiveCounts.get('labels_any') ?? 0) + 1);
          pushSample(disjunctiveSamplesMap, 'labels_any', sample);
        }
        if (criteria.labelsNone.some(label => labelsSet.has(label))) {
          disjunctiveCounts.set('labels_none', (disjunctiveCounts.get('labels_none') ?? 0) + 1);
          pushSample(disjunctiveSamplesMap, 'labels_none', sample);
        }
      }
    }
  }

  const staticIssues = collectStaticIssues(repositories);
  const warnings: string[] = [];
  const highRiskReasons: string[] = [];

  if (repositories.length > 0 && !hasGitHubToken) {
    warnings.push('当前后台服务启动时未加载 GitHub 凭据，保存后请确认环境变量并重启后台服务才能拉取远端仓库。');
  }
  for (const repo of repositories) {
    const { criteria } = repo;
    if (criteria.states.length === 0) {
      warnings.push(`仓库 ${repo.name} 未勾选任何工单状态（open/closed），将暂停自动接单。`);
    } else {
      if (criteria.taskTypes !== null && criteria.taskTypes.length === 0) {
        warnings.push(`仓库 ${repo.name} 已选择「限定类型」但未勾选任何任务类型，将不会命中任何工单。`);
      }
      if (criteria.assigneesAny.length === 0 && criteria.labelsAll.length === 0 && criteria.labelsAny.length === 0) {
        const msg = `仓库 ${repo.name} 未限定经办人或标签，将接手该仓库全部符合状态与类型的工单，请确认范围是否过宽。`;
        warnings.push(msg);
        highRiskReasons.push(`仓库 ${repo.name} 未限定经办人与包含标签，将接手该仓库全部符合类型与状态的工单`);
      }
      if (criteria.states.includes('closed')) {
        warnings.push(`仓库 ${repo.name} 启用了已关闭（closed）状态，可能会接手历史已关闭工单。`);
        highRiskReasons.push(`仓库 ${repo.name} 开启了「已关闭（closed）」状态，可能批量接手历史关闭工单`);
      }
    }
    if (!observedRepos.has(repo.name.toLowerCase())) {
      warnings.push(`仓库 ${repo.name} 暂无本地缓存工单，保存后将在下一轮扫描时从 GitHub 同步并按新规则接单。`);
    }
  }
  if (wouldNewlyMatchCount >= 10) {
    warnings.push(`按当前草稿规则，预计将从本地已有工单中一次性新增接单 ${wouldNewlyMatchCount} 条，请先核对下方命中样例。`);
    highRiskReasons.unshift(`预计一次性新增接单 ${wouldNewlyMatchCount} 条（达到 ≥ 10 条高风险阈值）`);
  }

  const sortReasonMap = (counts: Map<string, number>) => {
    const out: Record<string, number> = {};
    for (const [reason, count] of [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) {
      out[reason] = count;
    }
    return out;
  };
  const filteredReasons = sortReasonMap(reasonCounts);
  const filteredReasonSamples: Record<string, IntakeSampleIssue[]> = {};
  for (const reason of Object.keys(filteredReasons)) {
    filteredReasonSamples[reason] = reasonSamplesMap.get(reason) ?? [];
  }

  const disjunctiveReasons = sortReasonMap(disjunctiveCounts);
  const disjunctiveReasonSamples: Record<string, IntakeSampleIssue[]> = {};
  for (const reason of Object.keys(disjunctiveReasons)) {
    disjunctiveReasonSamples[reason] = disjunctiveSamplesMap.get(reason) ?? [];
  }

  const troubleshoot = troubleshootSingleIssue(rows, repositories, trust, options?.troubleshootIssue);

  return {
    projectId,
    lastSyncedAt,
    totalObserved,
    pullRequestsSkipped,
    alreadyTracked,
    trackedNoLongerMatchingCount,
    totalMatchingCount,
    wouldNewlyMatchCount,
    wouldNewlyMatchSamples: samples,
    filteredCount,
    filteredReasons,
    filteredReasonSamples,
    disjunctiveOpen: {
      openCount: disjunctiveOpenCount,
      reasons: disjunctiveReasons,
      reasonSamples: disjunctiveReasonSamples,
    },
    diff: {
      newlyMatchingCount: diffNewlyMatchingCount,
      noLongerMatchingCount: diffNoLongerMatchingCount,
      trackedNoLongerMatchingCount,
      reasonChangedCount: diffReasonChangedCount,
    },
    staticIssues,
    highRiskReasons,
    troubleshoot,
    warnings,
  };
}

function buildProjectSnapshot(
  store: ControlPlaneStore | null,
  project: Config['projects'][number],
  hasGitHubToken: boolean,
): ProjectIntakeSnapshot {
  const rows = readStoredProjectIssues(store, project.id);
  let trackedCount = 0;
  let filteredCount = 0;
  let pullRequestsSkipped = 0;
  let lastSyncedAt: number | null = null;
  for (const row of rows) {
    if (typeof row.last_seen_at === 'number' && Number.isFinite(row.last_seen_at)) {
      if (lastSyncedAt === null || row.last_seen_at > lastSyncedAt) lastSyncedAt = row.last_seen_at;
    }
    if (row.is_pull_request === 1) {
      pullRequestsSkipped++;
      continue;
    }
    if (row.match_status === 'tracked') trackedCount++;
    else filteredCount++;
  }
  const repositories = structuredClone(project.repositories);
  const trust = structuredClone(project.trust ?? DEFAULT_TRUST_POLICY);
  const delivery = structuredClone(project.delivery ?? DEFAULT_DELIVERY_POLICY);
  const { facets, suggestions } = buildFacetsAndSuggestions(rows, repositories);
  return {
    id: project.id,
    name: project.name,
    repositories,
    trust,
    delivery,
    lastSyncedAt,
    stats: {
      totalObserved: trackedCount + filteredCount,
      trackedCount,
      filteredCount,
      pullRequestsSkipped,
    },
    suggestions,
    facets,
    preview: previewProjectIntakeRules(store, project.id, repositories, hasGitHubToken, rows, {
      savedRepositories: repositories,
      trust,
    }),
  };
}

function formatZodValidationError(error: z.ZodError): string {
  const first = error.issues[0];
  if (!first) return '接单规则格式校验失败';
  const path = first.path.join('.');
  if (first.message.includes('Duplicate repository PR quota')) {
    return '同一项目内仓库开放 PR 上限不能重复配置相同仓库';
  }
  if (first.message.includes('Duplicate open PR author')) {
    return 'PR 统计作者列表中存在重复账号（不区分大小写）';
  }
  if (first.message.includes('openPrAuthors must include at least one author') || first.message.includes('requires at least one author when scope is "authors"')) {
    return 'PR 上限统计口径选择「仅指定作者」时，必须至少填写 1 个 GitHub 作者账号';
  }
  if (first.message.includes('Open PR author handle must not contain whitespace')) {
    return 'PR 统计作者账号不能包含空格';
  }
  if (first.message.includes('Duplicate urgent label')) {
    return '紧急直通标签列表中存在重复标签（不区分大小写）';
  }
  if (path.endsWith('.name') || path.endsWith('.repository') || first.message.includes('Invalid string')) {
    return '仓库名称格式应为 owner/repo（例如 crysound/OpenTest）';
  }
  if (first.message.includes('only one coordinated project')) {
    return '同一个 GitHub 仓库不能同时归属多个项目';
  }
  if (first.message.includes('Duplicate project repository')) {
    return '同一项目内不能重复配置相同的 GitHub 仓库';
  }
  return path ? `${path}: ${first.message}` : first.message;
}

function parsePreviewPayload(rawPayload: unknown): {
  projectId: string;
  repositories: CollectionRepository[];
  troubleshootIssue?: string | number;
} {
  const parsed = previewIntakeRulesPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(formatZodValidationError(parsed.error));
  }
  return {
    projectId: parsed.data.projectId,
    repositories: normalizeCollectionRepositories(parsed.data.repositories),
    troubleshootIssue: parsed.data.troubleshootIssue,
  };
}

function parseUpdatePayload(rawPayload: unknown): {
  projectId: string;
  repositories?: CollectionRepository[];
  delivery?: DeliveryPolicy;
} {
  const parsed = updateIntakeRulesPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(formatZodValidationError(parsed.error));
  }
  return {
    projectId: parsed.data.projectId,
    ...(parsed.data.repositories !== undefined
      ? { repositories: normalizeCollectionRepositories(parsed.data.repositories) }
      : {}),
    ...(parsed.data.delivery !== undefined ? { delivery: parsed.data.delivery } : {}),
  };
}

async function atomicWriteJsonFile(targetPath: string, content: string): Promise<void> {
  const tmpPath = join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, targetPath);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export function createIntakeRulesController(options: {
  config: Config;
  configPath: string;
  hasGitHubToken: boolean;
  onSaved?: (event: IntakeRulesSavedEvent) => void | boolean | { notifiedCoordinator?: boolean } | Promise<void | boolean | { notifiedCoordinator?: boolean }>;
}): IntakeRulesController {
  let writeChain = Promise.resolve();

  const serializeWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(work, work);
    writeChain = next.then(() => undefined, () => undefined);
    return next;
  };

  return {
    snapshot(store, access) {
      return {
        configured: true,
        editable: access.editable,
        readonlyReason: access.readonlyReason,
        pollIntervalMs: options.config.pollIntervalMs,
        hasGitHubToken: options.hasGitHubToken,
        projects: options.config.projects.map(project => buildProjectSnapshot(store, project, options.hasGitHubToken)),
      };
    },

    preview(store, rawPayload) {
      const { projectId, repositories, troubleshootIssue } = parsePreviewPayload(rawPayload);
      const project = options.config.projects.find(item => item.id === projectId);
      if (!project) throw new Error(`未找到项目：${projectId}`);
      // Cross-project duplicate repository check during preview as well
      const otherRepos = new Set(
        options.config.projects
          .filter(item => item.id !== projectId)
          .flatMap(item => item.repositories.map(repo => repo.name.toLowerCase())),
      );
      for (const repo of repositories) {
        if (otherRepos.has(repo.name.toLowerCase())) {
          throw new Error(`仓库 ${repo.name} 已归属其他项目，不能重复配置`);
        }
      }
      return previewProjectIntakeRules(store, projectId, repositories, options.hasGitHubToken, undefined, {
        savedRepositories: project.repositories,
        trust: project.trust ?? DEFAULT_TRUST_POLICY,
        troubleshootIssue,
      });
    },

    async save(store, rawPayload) {
      const { projectId, repositories, delivery } = parseUpdatePayload(rawPayload);
      return serializeWrite(async () => {
        const targetProject = options.config.projects.find(item => item.id === projectId);
        if (!targetProject) throw new Error(`未找到项目：${projectId}`);

        const repositoriesChanged = repositories !== undefined
          && (delivery === undefined || !isDeepStrictEqual(targetProject.repositories, repositories));
        const deliveryChanged = delivery !== undefined
          && !isDeepStrictEqual(targetProject.delivery, delivery);

        const rawText = await readFile(options.configPath, 'utf8');
        let rawConfig: unknown;
        try {
          rawConfig = JSON.parse(rawText);
        } catch {
          throw new Error('本地配置文件当前不是有效的 JSON，请先修复后再保存');
        }
        if (!rawConfig || typeof rawConfig !== 'object' || Array.isArray(rawConfig)) {
          throw new Error('本地配置文件根节点格式无效');
        }

        const candidate = structuredClone(rawConfig) as Record<string, unknown>;
        const rawProjects = candidate.projects;
        if (!Array.isArray(rawProjects)) {
          throw new Error('本地配置文件缺少 projects 定义');
        }
        const rawProjectIndex = rawProjects.findIndex(
          item => item && typeof item === 'object' && !Array.isArray(item) && (item as Record<string, unknown>).id === projectId,
        );
        if (rawProjectIndex === -1) {
          throw new Error(`本地配置文件中未找到项目 ${projectId}`);
        }

        const updatedProject: Record<string, unknown> = {
          ...(rawProjects[rawProjectIndex] as Record<string, unknown>),
        };
        if (repositories !== undefined) {
          const existingReposRaw = Array.isArray(updatedProject.repositories)
            ? (updatedProject.repositories as Array<Record<string, unknown>>)
            : [];
          const existingRepoByName = new Map(
            existingReposRaw
              .filter(item => typeof item?.name === 'string')
              .map(item => [(item.name as string).toLowerCase(), item]),
          );
          updatedProject.repositories = repositories.map(repo => {
            const prior = existingRepoByName.get(repo.name.toLowerCase());
            const priorCriteria = (prior?.criteria && typeof prior.criteria === 'object')
              ? (prior.criteria as Record<string, unknown>)
              : null;
            const mergedCriteria = {
              ...repo.criteria,
              ...(repo.criteria.ignoreAuthors.length === 0 && Array.isArray(priorCriteria?.ignoreAuthors)
                ? { ignoreAuthors: priorCriteria.ignoreAuthors }
                : {}),
              ...(repo.criteria.ignoreCommentPatterns.length === 0 && Array.isArray(priorCriteria?.ignoreCommentPatterns)
                ? { ignoreCommentPatterns: priorCriteria.ignoreCommentPatterns }
                : {}),
            };
            return { ...repo, criteria: mergedCriteria };
          });
        }
        if (delivery !== undefined) updatedProject.delivery = delivery;
        const updatedProjects = [...rawProjects];
        updatedProjects[rawProjectIndex] = updatedProject;
        candidate.projects = updatedProjects;

        const validated = configSchema.safeParse(candidate);
        if (!validated.success) {
          throw new Error(formatZodValidationError(validated.error));
        }

        const formatted = JSON.stringify(candidate, null, 2) + '\n';
        await atomicWriteJsonFile(options.configPath, formatted);

        const reloaded = await loadConfig(options.configPath);
        applyReloadableConfig(options.config, reloaded);

        const refreshed = options.config.projects.find(item => item.id === projectId) ?? targetProject;
        let triggeredCollection = false;
        let notifiedCoordinator = false;
        if (options.onSaved && ((repositoriesChanged && options.hasGitHubToken) || deliveryChanged)) {
          try {
            const callbackResult = await options.onSaved({
              projectId,
              repositoriesChanged,
              deliveryChanged,
              delivery: structuredClone(refreshed.delivery),
            });
            if (repositoriesChanged && options.hasGitHubToken) triggeredCollection = true;
            if (deliveryChanged) {
              if (typeof callbackResult === 'boolean') {
                notifiedCoordinator = callbackResult;
              } else if (callbackResult && typeof callbackResult === 'object' && 'notifiedCoordinator' in callbackResult) {
                notifiedCoordinator = Boolean(callbackResult.notifiedCoordinator);
              } else {
                notifiedCoordinator = true;
              }
            }
          } catch {
            triggeredCollection = false;
            notifiedCoordinator = false;
          }
        }

        const snapshot = buildProjectSnapshot(store, refreshed, options.hasGitHubToken);
        let note: string;
        if (deliveryChanged && repositoriesChanged) {
          note = triggeredCollection
            ? '接单规则与批量交付策略已写入本地配置并热生效，已立即触发扫描并同步通知项目协调者（不影响正在执行的任务）。'
            : options.hasGitHubToken
              ? '接单规则与批量交付策略已写入本地配置并热生效，已同步通知项目协调者。'
              : '接单规则与批量交付策略已写入本地配置并热生效，已同步通知项目协调者（当前未加载 GitHub 凭据，待配置后拉取远端）。';
        } else if (deliveryChanged) {
          note = notifiedCoordinator
            ? '验证与批量合入策略已写入本地配置并热生效，已即时同步至项目协调者。'
            : '验证与批量合入策略已写入本地配置并热生效（项目协调者尚未初始化，启动后将自动应用最新策略）。';
        } else if (repositoriesChanged) {
          note = triggeredCollection
            ? '接单规则已写入本地配置并热生效，已立即触发一次扫描（不影响正在执行的任务）。'
            : options.hasGitHubToken
              ? '接单规则已写入本地配置并热生效，将在下一轮轮询自动应用。'
              : '接单规则已写入本地配置；由于服务启动时未加载 GitHub 凭据，配置凭据并重启后将开始拉取。';
        } else {
          note = '配置未发生变化，保持当前已生效策略。';
        }

        return {
          ok: true,
          project: snapshot,
          triggeredCollection,
          notifiedCoordinator,
          note,
        };
      });
    },
  };
}
