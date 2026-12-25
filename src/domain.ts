import { z } from 'zod';
import { normalizeExecutionNode, workerExecutionIdentitySchema } from './execution.js';
import {
  GITHUB_IGNORE_AUTHOR_MAX_LENGTH,
  GITHUB_IGNORE_AUTHORS_MAX,
  GITHUB_IGNORE_PATTERN_MAX_LENGTH,
  GITHUB_IGNORE_PATTERNS_MAX,
  validateSafeCommentPattern,
} from './github-filter.js';

export const idSchema = z.string().min(1).max(512)
  .refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value), 'Invalid identifier');
export const textSchema = z.string().max(131_072).refine(value => value.trim().length > 0, 'Text must not be blank');
export const versionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const projectRoleSchema = z.enum(['coordinator', 'worker']);
export type ProjectRole = z.infer<typeof projectRoleSchema>;

export const workerAccessModeSchema = z.enum(['read-write', 'read-only']);
export type WorkerAccessMode = z.infer<typeof workerAccessModeSchema>;

export const dispatchBriefSchema = z.strictObject({
  goal: z.string().trim().min(1).max(1_000).optional()
    .describe('Concrete task goal in 1-2 sentences.'),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(600)).max(20).optional()
    .describe('Verifiable acceptance criteria or completion checks.'),
  boundaries: z.array(z.string().trim().min(1).max(600)).max(20).optional()
    .describe('Explicit out-of-scope boundaries, guardrails, or do-not-touch rules.'),
  artifactPaths: z.array(z.string().trim().min(1).max(1_024)).max(20).optional()
    .describe('Optional reference artifact file paths (e.g. specs, repro logs, predecessor notes).'),
});
export type DispatchBrief = z.infer<typeof dispatchBriefSchema>;

export const dispatchContextPolicySchema = z.strictObject({
  includeIssueDetails: z.boolean().default(true),
  maxIssueComments: z.number().int().min(0).max(50).default(10),
  maxIssueBodyChars: z.number().int().min(500).max(65_536).default(16_000),
  maxCommentChars: z.number().int().min(200).max(16_384).default(4_000),
  includeUserOverrides: z.boolean().default(true),
  includePredecessorHandoff: z.boolean().default(true),
  workerRecordLimit: z.number().int().min(0).max(32).default(8),
  workerPinnedRecordLimit: z.number().int().min(0).max(16).default(4),
  recordTextLimit: z.number().int().min(200).max(16_384).default(4_000),
});
export type DispatchContextPolicy = z.infer<typeof dispatchContextPolicySchema>;
export const DEFAULT_DISPATCH_CONTEXT_POLICY: DispatchContextPolicy = dispatchContextPolicySchema.parse({});

export const recordScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.literal('task'), taskId: idSchema }),
  z.strictObject({ kind: z.literal('coordinator') }),
]);
export type RecordScope = z.infer<typeof recordScopeSchema>;

export const RECORD_CONTEXT_TEXT_LIMIT = 2_000;
export const COORDINATOR_PINNED_RECORD_LIMIT = 6;
export const COORDINATOR_RECENT_RECORD_LIMIT = 4;
export const COORDINATOR_RECORD_CONTEXT_TOTAL_CHARS = 12_000;
export const WORKER_CONTEXT_RECORD_LIMIT = 8;
export const WORKER_PINNED_RECORD_LIMIT = 4;

export const recordRequestBaseSchema = z.strictObject({
  requestId: idSchema,
  key: idSchema,
  text: textSchema,
  expectedVersion: versionSchema,
  scope: recordScopeSchema.optional(),
  pinned: z.boolean().optional().describe('Set true on project/coordinator records to place this key in the protected pinned-rules slot (up to 6) so rolling notes cannot evict it.'),
  archived: z.boolean().optional().describe('Set true to retire this record key from active overview and automatic context while retaining immutable history.'),
});

export function refineRecordRequest(
  value: { pinned?: boolean | undefined; archived?: boolean | undefined; scope?: RecordScope | undefined },
  ctx: z.RefinementCtx,
): void {
  if (value.pinned && value.archived) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A record cannot be both pinned and archived',
      path: ['pinned'],
    });
  }
  if (value.pinned && value.scope?.kind === 'task') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Task-scoped records cannot be pinned; pin project or coordinator records instead',
      path: ['pinned'],
    });
  }
}

export const recordRequestSchema = recordRequestBaseSchema.superRefine(refineRecordRequest);

const githubIgnoreAuthorSchema = z.string().trim().min(1).max(GITHUB_IGNORE_AUTHOR_MAX_LENGTH);

const githubIgnorePatternSchema = z.string().min(1).max(GITHUB_IGNORE_PATTERN_MAX_LENGTH)
  .superRefine((pattern, context) => {
    const validation = validateSafeCommentPattern(pattern);
    if (!validation.ok) {
      context.addIssue({ code: 'custom', message: validation.reason });
    }
  });

export const githubCommentFilterSchema = z.strictObject({
  ignoreAuthors: z.array(githubIgnoreAuthorSchema).max(GITHUB_IGNORE_AUTHORS_MAX).default([]),
  ignoreCommentPatterns: z.array(githubIgnorePatternSchema).max(GITHUB_IGNORE_PATTERNS_MAX).default([]),
});
export type GitHubCommentFilterConfig = z.infer<typeof githubCommentFilterSchema>;

export const criteriaSchema = z.object({
  states: z.array(z.enum(['open', 'closed'])).default(['open']),
  assigneesAny: z.array(z.string()).default([]),
  taskTypes: z.array(z.string().trim().min(1)).nullable().default(['bug']),
  labelsAll: z.array(z.string()).default([]),
  labelsAny: z.array(z.string()).default([]),
  labelsNone: z.array(z.string()).default([]),
  nativeTypes: z.record(z.string(), z.string().trim().min(1)).default({ Bug: 'bug', Feature: 'feature' }),
  typeLabels: z.record(z.string(), z.string().trim().min(1)).default({ bug: 'bug', enhancement: 'feature' }),
  ignoreAuthors: z.array(githubIgnoreAuthorSchema).max(GITHUB_IGNORE_AUTHORS_MAX).default([]),
  ignoreCommentPatterns: z.array(githubIgnorePatternSchema).max(GITHUB_IGNORE_PATTERNS_MAX).default([]),
});
export type Criteria = z.infer<typeof criteriaSchema>;

export const trustLevelSchema = z.enum(['auto', 'supervised', 'manual']);
export type TrustLevel = z.infer<typeof trustLevelSchema>;

export const trustSourceSchema = z.enum(['project_default', 'manual_override']);
export type TrustSource = z.infer<typeof trustSourceSchema>;

export const trustPolicySchema = z.strictObject({
  byTaskType: z.record(z.string().trim().min(1), trustLevelSchema).default(() => ({ bug: 'auto', feature: 'supervised' } as Record<string, TrustLevel>)),
  manualDefault: trustLevelSchema.default('supervised'),
  fallback: trustLevelSchema.default('supervised'),
  autoMergeReview: z.boolean().default(true),
});
export type TrustPolicy = z.infer<typeof trustPolicySchema>;

export const DEFAULT_TRUST_POLICY: TrustPolicy = {
  byTaskType: { bug: 'auto', feature: 'supervised' },
  manualDefault: 'supervised',
  fallback: 'supervised',
  autoMergeReview: true,
};

export const verificationModeSchema = z.enum(['per_issue', 'batch', 'manual']);
export type VerificationMode = z.infer<typeof verificationModeSchema>;

export const verificationTargetSchema = z.enum(['auto', 'remote_only', 'allow_local']);
export type VerificationTarget = z.infer<typeof verificationTargetSchema>;

export const prMergeModeSchema = z.enum(['per_issue', 'batch', 'hybrid_on_quota']);
export type PrMergeMode = z.infer<typeof prMergeModeSchema>;

export const openPrCountScopeSchema = z.enum(['all', 'authors']);
export type OpenPrCountScope = z.infer<typeof openPrCountScopeSchema>;

const openPrAuthorSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(value => !/\s/.test(value), 'Open PR author handle must not contain whitespace');

export const repoPrQuotaSchema = z.strictObject({
  repository: z.string().trim().max(512).regex(/^[\w.-]+\/[\w.-]+$/),
  maxOpenPrs: z.number().int().min(1).max(20),
  scope: openPrCountScopeSchema.optional(),
  authors: z.array(openPrAuthorSchema).max(32).optional(),
  excludeDraftPrs: z.boolean().optional(),
});
export type RepoPrQuota = z.infer<typeof repoPrQuotaSchema>;

export interface EffectiveRepoPrQuotaRule {
  repository: string;
  maxOpenPrs: number;
  scope: OpenPrCountScope;
  authors: string[];
  excludeDraftPrs: boolean;
}

export const deliveryVerificationPolicySchema = z.strictObject({
  mode: verificationModeSchema.default('batch'),
  batchSize: z.number().int().min(2).max(10).default(3),
  maxWaitMinutes: z.number().int().min(0).max(1440).default(10),
  targetPreference: verificationTargetSchema.default('auto'),
  urgentLabels: z.array(z.string().trim().min(1).max(128)).max(32).default(['P0', 'urgent', 'hotfix']),
  allowInvestigationRealDevice: z.boolean().default(true),
});

export const deliveryPrPolicySchema = z.strictObject({
  mode: prMergeModeSchema.default('batch'),
  maxIssuesPerPr: z.number().int().min(2).max(10).default(5),
  maxFilesPerPr: z.number().int().min(1).max(200).default(25),
  maxLinesPerPr: z.number().int().min(50).max(10_000).default(1200),
  splitCrossRepoIssues: z.boolean().default(true),
  openPrScope: openPrCountScopeSchema.default('all'),
  openPrAuthors: z.array(openPrAuthorSchema).max(32).default([]),
  excludeDraftPrs: z.boolean().default(true),
  repoOpenPrLimits: z.array(repoPrQuotaSchema).max(100).default([]),
});

export const deliveryPolicySchema = z.strictObject({
  verification: deliveryVerificationPolicySchema.prefault({}),
  pr: deliveryPrPolicySchema.prefault({}),
}).superRefine((policy, context) => {
  const seenDefaultAuthors = new Set<string>();
  for (const [index, author] of policy.pr.openPrAuthors.entries()) {
    const key = author.toLowerCase();
    if (seenDefaultAuthors.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['pr', 'openPrAuthors', index],
        message: `Duplicate open PR author: ${author}`,
      });
    }
    seenDefaultAuthors.add(key);
  }
  if (policy.pr.openPrScope === 'authors' && policy.pr.openPrAuthors.length === 0) {
    context.addIssue({
      code: 'custom',
      path: ['pr', 'openPrAuthors'],
      message: 'openPrAuthors must include at least one author when openPrScope is "authors"',
    });
  }
  const seenRepos = new Set<string>();
  for (const [index, entry] of policy.pr.repoOpenPrLimits.entries()) {
    const key = entry.repository.toLowerCase();
    if (seenRepos.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['pr', 'repoOpenPrLimits', index, 'repository'],
        message: `Duplicate repository PR quota: ${entry.repository}`,
      });
    }
    seenRepos.add(key);
    if (entry.authors) {
      const seenEntryAuthors = new Set<string>();
      for (const [aIdx, author] of entry.authors.entries()) {
        const authorKey = author.toLowerCase();
        if (seenEntryAuthors.has(authorKey)) {
          context.addIssue({
            code: 'custom',
            path: ['pr', 'repoOpenPrLimits', index, 'authors', aIdx],
            message: `Duplicate open PR author: ${author}`,
          });
        }
        seenEntryAuthors.add(authorKey);
      }
    }
    const effectiveScope = entry.scope ?? policy.pr.openPrScope;
    const effectiveAuthors = entry.authors ?? policy.pr.openPrAuthors;
    if (effectiveScope === 'authors' && effectiveAuthors.length === 0) {
      context.addIssue({
        code: 'custom',
        path: ['pr', 'repoOpenPrLimits', index, 'authors'],
        message: `Repository PR quota "${entry.repository}" requires at least one author when scope is "authors"`,
      });
    }
  }
  const seenLabels = new Set<string>();
  for (const [index, label] of policy.verification.urgentLabels.entries()) {
    const key = label.toLowerCase();
    if (seenLabels.has(key)) {
      context.addIssue({
        code: 'custom',
        path: ['verification', 'urgentLabels', index],
        message: `Duplicate urgent label: ${label}`,
      });
    }
    seenLabels.add(key);
  }
});
export type DeliveryPolicy = z.infer<typeof deliveryPolicySchema>;
export const DEFAULT_DELIVERY_POLICY: DeliveryPolicy = deliveryPolicySchema.parse({});

export function resolveRepoPrQuotaRule(
  policy: DeliveryPolicy,
  repository: string,
): EffectiveRepoPrQuotaRule | null {
  const repoKey = repository.trim().toLowerCase();
  if (!repoKey) return null;
  const entry = policy.pr.repoOpenPrLimits.find(item => item.repository.toLowerCase() === repoKey);
  if (!entry) return null;
  const scope = entry.scope ?? policy.pr.openPrScope;
  const authors = scope === 'authors'
    ? [...(entry.authors ?? policy.pr.openPrAuthors)]
    : [];
  const excludeDraftPrs = entry.excludeDraftPrs ?? policy.pr.excludeDraftPrs;
  return {
    repository: entry.repository,
    maxOpenPrs: entry.maxOpenPrs,
    scope,
    authors,
    excludeDraftPrs,
  };
}

const NON_GITHUB_OWNER_PREFIXES = new Set([
  'origin', 'upstream', 'refs', 'heads', 'tags', 'remotes',
  'fix', 'feat', 'feature', 'hotfix', 'bugfix', 'release', 'chore', 'docs', 'test', 'ci',
  'main', 'master', 'dev', 'develop', 'branch', 'sha', 'commit', 'qa', 'http', 'https', 'file',
]);

function isPlausibleGitHubRepoSlug(candidate: string): boolean {
  const parts = candidate.split('/');
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  if (!owner || !repo) return false;
  if (NON_GITHUB_OWNER_PREFIXES.has(owner.toLowerCase())) return false;
  if (owner.startsWith('.') || repo.startsWith('.')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(owner) && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(repo);
}

export function extractTargetRepositoriesFromDeliveryReferences(
  references: readonly string[] | undefined,
): string[] {
  if (!references || references.length === 0) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined) => {
    const trimmed = candidate?.trim();
    if (!trimmed || !isPlausibleGitHubRepoSlug(trimmed)) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(trimmed);
  };

  for (const raw of references) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    // Skip local/remote filesystem paths
    if (/^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])/.test(trimmed)) continue;

    // 1. owner/repo@branch#sha (e.g. crysound/OpenTest-Plugins-Internal@origin/fix/1878#47f922a)
    const atMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@/.exec(trimmed);
    if (atMatch) {
      add(atMatch[1]);
      continue;
    }

    // 2. repo:owner/repo
    const repoPrefixMatch = /^repo\s*:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:$|\s|@|#)/i.exec(trimmed);
    if (repoPrefixMatch) {
      add(repoPrefixMatch[1]);
      continue;
    }

    // 3. GitHub PR/commit/tree/compare URL (explicitly exclude /issues/ URLs)
    const ghUrlMatch = /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pull|commit|tree|compare)\b/i.exec(trimmed);
    if (ghUrlMatch) {
      add(ghUrlMatch[1]);
      continue;
    }

    // 4. owner/repo#<7-40 hex commit sha> (explicitly exclude numeric issue refs like owner/repo#1870)
    const shaMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([0-9a-f]{7,40})(?:$|\s)/i.exec(trimmed);
    if (shaMatch && /[a-f]/i.test(shaMatch[2]!)) {
      add(shaMatch[1]);
      continue;
    }
  }
  return results;
}

export function resolveBusinessTargetRepositories(input: {
  deliveryReferences?: readonly string[];
  issueRepository?: string | null;
  fallbackRepository?: string | null;
  splitCrossRepoIssues?: boolean;
}): string[] {
  const extracted = extractTargetRepositoriesFromDeliveryReferences(input.deliveryReferences);
  if (extracted.length > 0) {
    if (input.splitCrossRepoIssues === false) {
      const issueRepoKey = input.issueRepository?.trim().toLowerCase();
      if (issueRepoKey) {
        const matchedIssueRepo = extracted.find(repo => repo.toLowerCase() === issueRepoKey);
        if (matchedIssueRepo) return [matchedIssueRepo];
      }
      return [extracted[0]!];
    }
    return extracted;
  }
  const fallback = input.issueRepository?.trim() || input.fallbackRepository?.trim() || '';
  return fallback ? [fallback] : [];
}

const BATCH_DELIVERY_TEXT_PATTERN = /(?:批量真机验收|批量\s*PR|合批发车|合批验收|批量验证与合入|满批\s*\d+\/\d+|batch\s+(?:pr|verification|delivery)|【[^】]*(?:批量|合批)[^】]*发车】)/i;

export function isBatchDeliveryTaskText(text: string | null | undefined): boolean {
  if (!text) return false;
  return BATCH_DELIVERY_TEXT_PATTERN.test(text);
}

export function extractMentionedRepositoriesFromText(
  text: string | null | undefined,
  knownRepositories: readonly string[] = [],
): string[] {
  if (!text) return [];
  const results: string[] = [];
  const seen = new Set<string>();
  const add = (repo: string) => {
    const key = repo.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    results.push(repo);
  };

  // 1. Exact owner/repo slugs with boundary check so crysound/OpenTest does not match crysound/OpenTest-Plugins-Internal
  const slugPattern = /(?:^|[^A-Za-z0-9_.-])([A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*)(?![A-Za-z0-9_.-])/g;
  for (const match of text.matchAll(slugPattern)) {
    const candidate = match[1]!;
    if (!isPlausibleGitHubRepoSlug(candidate)) continue;
    // Skip owner/repo#issueNum when preceded by "Refs " unless no other repo matches later
    add(candidate);
  }

  // 2. Match known repo short names or Chinese aliases if explicit slugs did not identify them
  const normalizedKnown = [...new Set(knownRepositories.map(r => r.trim()).filter(Boolean))];
  if (results.length === 0 && normalizedKnown.length > 0) {
    if (/内部插件仓/.test(text)) {
      const hit = normalizedKnown.find(repo => /plugins-internal$/i.test(repo));
      if (hit) add(hit);
    }
    if (/公开插件仓/.test(text)) {
      const hit = normalizedKnown.find(repo => /plugins$/i.test(repo));
      if (hit) add(hit);
    }
    if (/主仓/.test(text)) {
      const hit = normalizedKnown.find(repo => !/plugins|autotest|driver/i.test(repo));
      if (hit) add(hit);
    }
  }
  return results;
}

export function formatDeliveryPolicyGuidance(policy: DeliveryPolicy): string {
  const { verification, pr } = policy;
  const verModeDesc = verification.mode === 'batch'
    ? `batch (accumulate fixes and trigger real-device verification when non-urgent count >= ${verification.batchSize}${verification.maxWaitMinutes > 0 ? ` or oldest wait >= ${verification.maxWaitMinutes}m` : ' (time auto-trigger disabled)'})`
    : verification.mode === 'per_issue'
      ? 'per_issue (run real-device verification for each issue individually)'
      : 'manual (never auto-trigger real-device verification; await explicit operator trigger)';
  const targetDesc = verification.targetPreference === 'auto'
    ? 'auto (MUST select via shared host pool / opentest-deploy auto-deploy-ctl first, preferring high-spec remote shared nodes such as test-high; keep local developer machine strictly as last-resort fallback ONLY when all same-platform remote shared nodes are full/unavailable or the user explicitly asks for local debugging — never bypass host-pool selection to launch local instances directly)'
    : verification.targetPreference === 'remote_only'
      ? 'remote_only (run real-device verification only on remote shared test nodes such as test-high via host-pool selection; never launch local GUI instances)'
      : 'allow_local (still prefer remote shared test nodes such as test-high via host-pool selection first, permitting local 3-slot InstanceGate fallback when needed)';
  const urgentDesc = verification.urgentLabels.length > 0
    ? `${verification.urgentLabels.join(', ')} (case-insensitive match bypasses batch wait for immediate fast-track verification & delivery)`
    : 'none configured';
  const investigationDesc = verification.allowInvestigationRealDevice
    ? 'true (on-demand single-issue real-device repro permitted during investigation when needed, obeying concurrency gates)'
    : 'false (restrict investigation to code/unit-test level; defer real-device runs to verification phase)';
  const prModeDesc = pr.mode === 'batch'
    ? 'batch (bundle verified same-repo fixes into one batch PR within size guardrails)'
    : pr.mode === 'per_issue'
      ? 'per_issue (create an independent PR for each issue)'
      : 'hybrid_on_quota (prefer per-issue PRs below repoOpenPrLimits quota; switch to batch bundling at/above quota)';
  const draftDesc = pr.excludeDraftPrs ? 'excluding draft PRs' : 'including draft PRs';
  const defaultScopeDesc = pr.openPrScope === 'authors'
    ? `authors only [${pr.openPrAuthors.join(', ')}], ${draftDesc} (NEVER count PRs authored by other users${pr.excludeDraftPrs ? ' or draft PRs' : ''} toward repoOpenPrLimits)`
    : `all repository authors, ${draftDesc}${pr.excludeDraftPrs ? ' (exclude draft PRs from repoOpenPrLimits)' : ''}`;
  const limitsDesc = pr.repoOpenPrLimits.length > 0
    ? pr.repoOpenPrLimits.map(item => {
        const eff = resolveRepoPrQuotaRule(policy, item.repository)!;
        const scopeTag = eff.scope === 'authors' ? `authors=${eff.authors.join(',')}` : 'all-authors';
        const draftTag = eff.excludeDraftPrs ? 'excludeDraft=true' : 'includeDraft=true';
        return `${eff.repository}:${eff.maxOpenPrs} (${scopeTag}, ${draftTag})`;
      }).join(', ')
    : 'none configured';
  const crossRepoDesc = pr.splitCrossRepoIssues
    ? 'true (split multi-repo issues into separate per-repo PRs with cross-references)'
    : 'false (coordinate multi-repo delivery together)';

  return [
    'Follow the project delivery policy (verification & batch PR rules):',
    `- Verification mode: ${verModeDesc}. Target preference: ${targetDesc}.`,
    `- Exceptions: urgentLabels=[${urgentDesc}]; allowInvestigationRealDevice=${investigationDesc}.`,
    `- PR delivery mode: ${prModeDesc}. Open PR quota counting scope: ${defaultScopeDesc}. Repo open PR limits: ${limitsDesc}.`,
    `- PR guardrails: maxIssuesPerPr=${pr.maxIssuesPerPr}, maxFilesPerPr=${pr.maxFilesPerPr}, maxLinesPerPr=${pr.maxLinesPerPr}, splitCrossRepoIssues=${crossRepoDesc}.`,
    '- Target-repo isolation & serialization: group queued fixes by actual modified target repository (from deliveryReferences), NOT solely by issue source repository. Different target repositories are independent (a PR quota or in-flight batch on one repo MUST NOT block unrelated repos). Within the same target repo, only serialize while a prior batch PR is still unmerged; once merged into main and only posting comments/cleanup, release same-repo serialization and advance the next ready batch immediately.',
    '- Queue qualification: mark `complete_task(outcome: "delivered", deliveryReady: true)` ONLY when actual code fixes & required verification are ready for batch verification or PR merge; keep `deliveryReady: false` (default) for read-only investigation, handoff, memory release, or non-PR closures. Use `set_business_task_lifecycle(kind: "active", deliveryState: "dispatched")` when bundling ready items into an in-flight batch PR, or `"queued"` if ejecting a ready item back to the queue.',
    '- Batch resilience & linkage: on cherry-pick/rebase/verification failure or conflict inside a batch, eject only the failing item and continue healthy items; always link issues with `Refs #N` (never auto-closing keywords like Fixes/Closes); post individual sanitized verification evidence & label updates per issue after PR creation/merge.',
  ].join('\n');
}

export const collectionRepositorySchema = z.strictObject({
  name: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  criteria: criteriaSchema.default(() => criteriaSchema.parse({})),
});
export type CollectionRepository = z.infer<typeof collectionRepositorySchema>;

const repositoryNameSchema = z.string().max(512).regex(/^[\w.-]+\/[\w.-]+$/);

export const projectConfigSchema = z.strictObject({
  id: idSchema,
  name: z.string().trim().min(1).max(512),
  directory: z.string().min(1).max(4_096).refine(value => value.trim().length > 0 && !value.includes('\0'), 'Invalid project directory'),
  repositories: z.array(collectionRepositorySchema).max(1_000),
  instructions: z.string().max(131_072).default(''),
  coordinatorPromptPath: z.string().trim().min(1).optional(),
  workerPromptPath: z.string().trim().min(1).optional(),
  githubFilter: githubCommentFilterSchema.optional(),
  trust: trustPolicySchema.prefault({}),
  delivery: deliveryPolicySchema.prefault({}),
  dispatchContext: dispatchContextPolicySchema.prefault({}),
}).refine(
  value => new Set(value.repositories.map(repository => repository.name.toLowerCase())).size === value.repositories.length,
  'Duplicate project repository',
);
export type ProjectConfig = z.infer<typeof projectConfigSchema>;
export type ProjectConfigInput = z.input<typeof projectConfigSchema>;

export const dispatchContextManifestSchema = z.strictObject({
  assembledAt: z.number().int(),
  accessMode: workerAccessModeSchema.default('read-write'),
  hasStructuredBrief: z.boolean().default(false),
  workerPromptPath: z.string().min(1).max(4_096).nullable().default(null),
  issue: z.strictObject({
    id: idSchema,
    repository: repositoryNameSchema,
    number: z.number().int().positive(),
    bodyIncluded: z.boolean(),
    bodyTruncated: z.boolean().default(false),
    commentsIncluded: z.number().int().nonnegative(),
    commentsFilteredOut: z.number().int().nonnegative().default(0),
    commentsOmitted: z.number().int().nonnegative().default(0),
  }).nullable().default(null),
  manualSourceIncluded: z.boolean().default(false),
  forwardedImageCount: z.number().int().nonnegative().default(0),
  overrideKeys: z.array(idSchema).max(32).default([]),
  predecessor: z.strictObject({
    taskId: idSchema,
    outcome: z.enum(['open', 'delivered', 'terminated']),
    hasFailureDetails: z.boolean().default(false),
    deliveryReferenceCount: z.number().int().nonnegative().default(0),
    node: z.string().min(1).max(128).nullable().optional(),
    errorSummary: z.string().max(1_000).nullable().optional(),
    carriedArtifacts: z.array(z.string().min(1).max(1_024)).max(20).optional(),
  }).nullable().default(null),
  brief: dispatchBriefSchema.nullable().optional(),
  artifactPaths: z.array(z.string().min(1).max(1_024)).max(20).default([]),
  recordPolicy: z.strictObject({
    workerRecordLimit: z.number().int().nonnegative(),
    workerPinnedRecordLimit: z.number().int().nonnegative(),
    recordTextLimit: z.number().int().positive(),
  }).optional(),
});
export type DispatchContextManifest = z.infer<typeof dispatchContextManifestSchema>;

export const sourceSchema = z.object({
  id: z.string(), repository: z.string(), number: z.number().int().positive(), url: z.string(),
  title: z.string(), body: z.string(), state: z.enum(['open', 'closed']),
  assignees: z.array(z.string()), labels: z.array(z.string()), nativeType: z.string().nullable(),
  updatedAt: z.string(), isPullRequest: z.boolean(),
});
export type Source = z.infer<typeof sourceSchema>;

export const sourceCommentSchema = z.object({
  id: z.string(), sourceId: z.string(), url: z.string(), author: z.string(), body: z.string(),
  createdAt: z.string(), updatedAt: z.string(),
});
export type SourceComment = z.infer<typeof sourceCommentSchema>;

export function matchSource(source: Source, criteria: Criteria): { matches: boolean; reason: string } {
  if (source.isPullRequest) return { matches: false, reason: 'pull_request' };
  const labels = new Set(source.labels);
  let reason = 'issue';
  if (criteria.taskTypes !== null) {
    const labelTypes = new Set(source.labels.flatMap(label => criteria.typeLabels[label] ? [criteria.typeLabels[label]] : []));
    const native = source.nativeType === null ? undefined : criteria.nativeTypes[source.nativeType];
    if (source.nativeType !== null && !native) return { matches: false, reason: 'unmapped_native_type' };
    if (labelTypes.size > 1 || (native && [...labelTypes].some(type => type !== native))) return { matches: false, reason: 'conflicting_type' };
    const type = native ?? [...labelTypes][0];
    if (!type) return { matches: false, reason: 'unclassified' };
    if (!criteria.taskTypes.includes(type)) return { matches: false, reason: 'type_not_enabled' };
    reason = type;
  }
  if (!criteria.states.includes(source.state)) return { matches: false, reason: 'state' };
  if (criteria.assigneesAny.length && !criteria.assigneesAny.some(name => source.assignees.some(assignee => assignee.toLowerCase() === name.toLowerCase()))) return { matches: false, reason: 'assignee' };
  if (!criteria.labelsAll.every(label => labels.has(label))) return { matches: false, reason: 'labels_all' };
  if (criteria.labelsAny.length && !criteria.labelsAny.some(label => labels.has(label))) return { matches: false, reason: 'labels_any' };
  if (criteria.labelsNone.some(label => labels.has(label))) return { matches: false, reason: 'labels_none' };
  return { matches: true, reason };
}

export function matchesProjectIssue(source: Source, project: ProjectConfig): boolean {
  if (source.isPullRequest) return false;
  const repository = project.repositories.find(candidate => candidate.name.toLowerCase() === source.repository.toLowerCase());
  if (!repository) return false;
  return matchSource(source, repository.criteria).matches;
}

export function sourceType(source: Source, criteria: Criteria): string | null {
  const labelTypes = new Set(source.labels.flatMap(label => criteria.typeLabels[label] ? [criteria.typeLabels[label]] : []));
  const native = source.nativeType === null ? undefined : criteria.nativeTypes[source.nativeType];
  if (labelTypes.size > 1 || (native && [...labelTypes].some(type => type !== native))) return null;
  return native ?? [...labelTypes][0] ?? null;
}

export const memberSchema = z.strictObject({ taskId: idSchema, role: projectRoleSchema, issueId: idSchema.optional() });
export const recordSchema = z.strictObject({
  requestId: idSchema, key: idSchema, text: textSchema, version: versionSchema.refine(value => value > 0),
  authorTaskId: idSchema, createdAt: versionSchema, scope: recordScopeSchema.optional(),
  pinned: z.boolean().optional(), archived: z.boolean().optional(),
}).superRefine((record, ctx) => {
  if (record.pinned && record.archived) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'A record cannot be both pinned and archived', path: ['pinned'] });
  }
});
export const ledgerSourceSchema = sourceSchema.strict().extend({
  id: idSchema, repository: repositoryNameSchema, url: z.string().max(8_192),
  title: z.string().max(4_096), body: z.string().max(1_048_576),
  assignees: z.array(idSchema).max(1_000), labels: z.array(idSchema).max(1_000),
  nativeType: idSchema.nullable(), updatedAt: z.string().min(1).max(128),
});
export const ledgerCommentSchema = sourceCommentSchema.strict().extend({
  id: idSchema, sourceId: idSchema, url: z.string().max(8_192), author: idSchema,
  body: z.string().max(1_048_576), createdAt: z.string().min(1).max(128), updatedAt: z.string().min(1).max(128),
});

export const projectStateSchema = z.strictObject({
  id: projectConfigSchema.shape.id, name: projectConfigSchema.shape.name, directory: projectConfigSchema.shape.directory,
  coordinatorTaskId: idSchema, members: z.array(memberSchema), issues: z.array(ledgerSourceSchema),
  comments: z.array(ledgerCommentSchema), records: z.array(recordSchema), version: versionSchema,
}).superRefine((state, context) => {
  const invalid = (message: string) => context.addIssue({ code: 'custom', message });
  const coordinators = state.members.filter(member => member.role === 'coordinator');
  if (coordinators.length !== 1 || coordinators[0]?.taskId !== state.coordinatorTaskId || coordinators[0]?.issueId !== undefined)
    invalid('The project must have exactly its designated coordinator');
  if (new Set(state.members.map(member => member.taskId)).size !== state.members.length) invalid('Duplicate project member');
  if (new Set(state.issues.map(issue => issue.id)).size !== state.issues.length) invalid('Duplicate project issue');
  if (new Set(state.comments.map(comment => comment.id)).size !== state.comments.length) invalid('Duplicate project comment');
  if (new Set(state.issues.map(issue => JSON.stringify([issue.repository.toLowerCase(), issue.number]))).size !== state.issues.length)
    invalid('Duplicate repository issue identity');
  const issueIds = new Set(state.issues.map(issue => issue.id));
  const memberIds = new Set(state.members.map(member => member.taskId));
  if (state.members.some(member => member.issueId !== undefined && !issueIds.has(member.issueId))) invalid('Unknown member issue');
  if (state.comments.some(comment => !issueIds.has(comment.sourceId))) invalid('Unknown comment issue');
  if (state.records.some(record => !memberIds.has(record.authorTaskId))) invalid('Unknown record author');
  if (state.records.some(record => record.scope?.kind === 'task' && !memberIds.has(record.scope.taskId))) invalid('Unknown record target');
  if (state.version !== state.records.length || state.records.some((record, index) => record.version !== index + 1))
    invalid('Record versions must form a continuous history');
  if (new Set(state.records.map(record => JSON.stringify([record.authorTaskId, record.requestId]))).size !== state.records.length)
    invalid('Duplicate record request');
});
export type ProjectState = z.infer<typeof projectStateSchema>;
export type ProjectRouting = Pick<ProjectState, 'id' | 'directory' | 'coordinatorTaskId'> & {
  issues: Pick<ProjectState['issues'][number], 'id' | 'repository' | 'number'>[];
  members: Pick<ProjectState['members'][number], 'taskId' | 'role' | 'issueId'>[];
};

export function projectView(state: ProjectState, callerTaskId: string): ProjectState {
  const caller = state.members.find(member => member.taskId === callerTaskId);
  if (!caller) throw new Error('Task does not belong to this project');
  if (caller.role === 'coordinator') return state;
  const issues = state.issues.filter(issue => issue.id === caller.issueId);
  return {
    ...state,
    members: [caller],
    issues,
    comments: state.comments.filter(comment => comment.sourceId === caller.issueId),
    records: state.records.filter(record => record.scope?.kind === 'project'
      || (record.scope?.kind === 'task' && record.scope.taskId === callerTaskId)),
  };
}

export function currentRecords(records: ProjectState['records']): ProjectState['records'] {
  const latest = new Map<string, ProjectState['records'][number]>();
  for (const record of records) {
    const identity = JSON.stringify([record.scope?.kind ?? 'coordinator', record.scope?.kind === 'task' ? record.scope.taskId : null, record.key]);
    latest.delete(identity);
    latest.set(identity, record);
  }
  return [...latest.values()].filter(record => record.archived !== true);
}

export interface ContextRecordEntry {
  key: string;
  scope?: RecordScope;
  text: string;
  truncated: boolean;
  pinned?: true;
}

export interface CoordinatorContextRecordSelection {
  pinned: ContextRecordEntry[];
  recent: ContextRecordEntry[];
  omittedPinned: number;
  omittedRecent: number;
}

function fitBudgetedRecords(
  candidates: ProjectState['records'],
  maxCount: number,
  budgetChars: number,
  markPinned: boolean,
): { entries: ContextRecordEntry[]; usedChars: number; omitted: number } {
  const sliced = candidates.slice(-maxCount);
  const droppedByCount = Math.max(0, candidates.length - sliced.length);
  const pickedReversed: ContextRecordEntry[] = [];
  let remaining = Math.max(0, budgetChars);
  let droppedByBudget = 0;

  for (let index = sliced.length - 1; index >= 0; index--) {
    const record = sliced[index]!;
    const capped = record.text.slice(0, RECORD_CONTEXT_TEXT_LIMIT);
    const baseTruncated = record.text.length > RECORD_CONTEXT_TEXT_LIMIT;
    if (remaining <= 0) {
      droppedByBudget++;
      continue;
    }
    if (capped.length <= remaining) {
      pickedReversed.push({
        key: record.key,
        ...(record.scope ? { scope: record.scope } : {}),
        text: capped,
        truncated: baseTruncated,
        ...(markPinned ? { pinned: true as const } : {}),
      });
      remaining -= capped.length;
    } else if (remaining >= 200 || pickedReversed.length === 0) {
      const cut = capped.slice(0, remaining);
      pickedReversed.push({
        key: record.key,
        ...(record.scope ? { scope: record.scope } : {}),
        text: cut,
        truncated: true,
        ...(markPinned ? { pinned: true as const } : {}),
      });
      remaining = 0;
    } else {
      droppedByBudget++;
    }
  }

  pickedReversed.reverse();
  return {
    entries: pickedReversed,
    usedChars: Math.max(0, budgetChars - remaining),
    omitted: droppedByCount + droppedByBudget,
  };
}

export function selectCoordinatorContextRecords(records: ProjectState['records']): CoordinatorContextRecordSelection {
  const active = currentRecords(records);
  const pinnedAll = active.filter(record => record.pinned === true);
  const recentAll = active.filter(record => record.pinned !== true);
  const pinnedPicked = fitBudgetedRecords(
    pinnedAll,
    COORDINATOR_PINNED_RECORD_LIMIT,
    COORDINATOR_RECORD_CONTEXT_TOTAL_CHARS,
    true,
  );
  const remainingBudget = Math.max(0, COORDINATOR_RECORD_CONTEXT_TOTAL_CHARS - pinnedPicked.usedChars);
  const recentPicked = fitBudgetedRecords(
    recentAll,
    COORDINATOR_RECENT_RECORD_LIMIT,
    remainingBudget,
    false,
  );
  return {
    pinned: pinnedPicked.entries,
    recent: recentPicked.entries,
    omittedPinned: pinnedPicked.omitted,
    omittedRecent: recentPicked.omitted,
  };
}

export interface WorkerContextRecordSelectionOptions {
  maxTotal?: number;
  maxPinned?: number;
  maxTextChars?: number;
  relevanceTerms?: readonly string[];
}

function normalizeRelevanceTerms(terms: readonly string[] | undefined): string[] {
  if (!terms || terms.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of terms) {
    const term = raw.trim().toLowerCase();
    if (term.length < 2 || seen.has(term)) continue;
    seen.add(term);
    normalized.push(term);
  }
  return normalized;
}

function scoreRecordRelevance(
  record: ProjectState['records'][number],
  terms: readonly string[],
): number {
  if (terms.length === 0) return 0;
  const keyLower = record.key.toLowerCase();
  const textLower = record.text.toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (keyLower.includes(term)) score += 3;
    if (textLower.includes(term)) score += 1;
  }
  return score;
}

function pickRelevantAndRecentRecords(
  pool: ProjectState['records'],
  limit: number,
  terms: readonly string[],
  reservedRecentCount: number,
): ProjectState['records'] {
  if (limit <= 0 || pool.length === 0) return [];
  if (pool.length <= limit) return pool;
  if (terms.length === 0) return pool.slice(-limit);

  const keepRecent = Math.min(limit, Math.max(0, reservedRecentCount));
  const recentTail = keepRecent > 0 ? pool.slice(-keepRecent) : [];
  const remainingSlots = limit - recentTail.length;
  if (remainingSlots <= 0) return recentTail;

  const older = keepRecent > 0 ? pool.slice(0, -keepRecent) : pool;
  const scored = older
    .map((record, index) => ({ record, index, score: scoreRecordRelevance(record, terms) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.index - a.index;
    })
    .slice(0, remainingSlots)
    .map(item => item.record);

  return [...scored, ...recentTail].sort((a, b) => a.version - b.version);
}

export function selectWorkerContextRecords(
  records: ProjectState['records'],
  options?: WorkerContextRecordSelectionOptions,
): ContextRecordEntry[] {
  const maxTotal = Math.max(0, options?.maxTotal ?? WORKER_CONTEXT_RECORD_LIMIT);
  const maxPinned = Math.max(0, options?.maxPinned ?? WORKER_PINNED_RECORD_LIMIT);
  const maxTextChars = Math.max(1, options?.maxTextChars ?? RECORD_CONTEXT_TEXT_LIMIT);
  const terms = normalizeRelevanceTerms(options?.relevanceTerms);
  if (maxTotal === 0) return [];

  const active = currentRecords(records);
  const pinnedCap = Math.min(maxTotal, maxPinned);
  const pinnedPool = active.filter(record => record.pinned === true);
  const pinned = pickRelevantAndRecentRecords(pinnedPool, pinnedCap, terms, Math.min(2, pinnedCap));
  const recentLimit = Math.max(0, maxTotal - pinned.length);
  const nonPinnedPool = active.filter(record => record.pinned !== true);
  const recent = pickRelevantAndRecentRecords(nonPinnedPool, recentLimit, terms, Math.min(2, recentLimit));

  return [...pinned, ...recent].map(record => ({
    key: record.key,
    ...(record.scope ? { scope: record.scope } : {}),
    text: record.text.slice(0, maxTextChars),
    truncated: record.text.length > maxTextChars,
    ...(record.pinned === true ? { pinned: true as const } : {}),
  }));
}

export const requestSchema = z.object({
  id: z.string(), threadId: z.string(), turnId: z.string(),
  kind: z.enum(['question', 'approval', 'permissions', 'unsupported']),
  prompt: z.string(), method: z.string(), payload: z.unknown(),
  isBlocking: z.boolean().default(true), connectionEpoch: z.string().min(1),
});
export type PendingRequest = z.infer<typeof requestSchema>;

export const attachmentSchema = z.object({
  key: z.string(), name: z.string(), kind: z.enum(['image', 'file']),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const replyTargetSchema = z.strictObject({
  parentId: z.string().min(1).nullable(),
  rootId: z.string().min(1).nullable(),
});
export type ReplyTarget = z.infer<typeof replyTargetSchema>;

export const incomingSchema = z.object({
  id: z.string(), chatId: z.string(), senderId: z.string(), text: z.string(),
  attachments: z.array(attachmentSchema), createdAt: z.number(),
  chatType: z.enum(['p2p', 'group']).default('group'),
  replyTo: replyTargetSchema.optional(),
});
export type IncomingMessage = z.infer<typeof incomingSchema>;

export const epochMillisecondsSchema = z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000);

export const businessTaskIdSchema = z.string().min(1).max(512).brand<'BusinessTaskId'>();
export type BusinessTaskId = z.infer<typeof businessTaskIdSchema>;
export const businessSourceSelectorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('issue'), issueId: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('input'), inputId: z.string().min(1).max(512) }),
  z.strictObject({ kind: z.literal('project-record'), version: z.number().int().positive(), key: z.string().min(1).max(512).optional() }),
]);
export type BusinessSourceSelector = z.infer<typeof businessSourceSelectorSchema>;

const manualBusinessSourceSchema = z.strictObject({
  kind: z.literal('manual'), messageId: z.string().min(1).max(512), chatId: z.string().min(1).max(512), senderId: z.string().min(1).max(512),
  text: z.string().refine(value => value.trim().length <= 131_072, 'Text exceeds 131072 characters'),
  attachments: z.array(attachmentSchema).optional(), createdAt: epochMillisecondsSchema,
}).refine(source => source.text.trim().length > 0 || (source.attachments?.length ?? 0) > 0, 'Manual source requires text or attachments');
const capturedManualBusinessSourceSchema = manualBusinessSourceSchema.safeExtend({ attachments: z.array(attachmentSchema) });

export function manualBusinessSource(message: IncomingMessage) {
  return capturedManualBusinessSourceSchema.parse({
    kind: 'manual', messageId: message.id, chatId: message.chatId,
    senderId: message.senderId, text: message.text, attachments: message.attachments, createdAt: message.createdAt,
  });
}

const nonEmptyBusinessText = z.string().trim().min(1).max(131_072);
const businessId = z.string().min(1).max(512);

export const businessSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('issue'), issueId: businessId, repository: businessId, number: z.number().int().positive(), url: z.string(), title: nonEmptyBusinessText }),
  manualBusinessSourceSchema,
  z.strictObject({ kind: z.literal('received-goal'), coordinatorTaskId: businessId, inputId: businessId, fromTaskId: businessId, text: nonEmptyBusinessText, createdAt: epochMillisecondsSchema }),
  z.strictObject({ kind: z.literal('coordinator-goal'), coordinatorTaskId: businessId, version: z.number().int().positive(), key: businessId, text: nonEmptyBusinessText, createdAt: epochMillisecondsSchema }),
]);
export type BusinessSource = z.infer<typeof businessSourceSchema>;

export const businessDeliveryStateSchema = z.enum(['none', 'queued', 'dispatched']);
export type BusinessDeliveryState = z.infer<typeof businessDeliveryStateSchema>;

export const businessLifecycleChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('active'),
    summary: nonEmptyBusinessText,
    deliveryState: businessDeliveryStateSchema.optional()
      .describe('Optional batch-delivery queue state while active: "none" (default, clears queue state on reopen/rework), "queued" (fix ready and awaiting batch verification/PR), or "dispatched" (already handed off to an active batch/single PR flow).'),
  }),
  z.strictObject({ kind: z.literal('historical'), outcome: z.enum(['delivered', 'terminated']), summary: nonEmptyBusinessText }),
]);

export const businessLifecycleSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('active'), summary: nonEmptyBusinessText, at: epochMillisecondsSchema, authorTaskId: businessId }),
  z.strictObject({ kind: z.literal('historical'), outcome: z.enum(['delivered', 'terminated']), summary: nonEmptyBusinessText, at: epochMillisecondsSchema, authorTaskId: businessId }),
]);

export const businessChangeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('created'), version: z.literal(1), at: epochMillisecondsSchema, authorTaskId: businessId }),
  z.strictObject({ kind: z.literal('assigned'), version: z.number().int().positive(), taskId: businessId, at: epochMillisecondsSchema, authorTaskId: businessId }),
  z.strictObject({ kind: z.literal('lifecycle'), version: z.number().int().positive(), lifecycle: businessLifecycleSchema, at: epochMillisecondsSchema, authorTaskId: businessId }),
]);

export const businessTaskSchema = z.strictObject({
  id: businessTaskIdSchema, projectId: businessId, coordinatorTaskId: businessId, title: nonEmptyBusinessText, source: businessSourceSchema,
  workerTaskIds: z.array(businessId), lifecycle: businessLifecycleSchema, version: z.number().int().positive(),
  trustLevel: trustLevelSchema.default('supervised'),
  trustSource: trustSourceSchema.default('project_default'),
  trustUpdatedAt: epochMillisecondsSchema.nullable().default(null),
  deliveryState: businessDeliveryStateSchema.default('none'),
  deliveryStateAt: epochMillisecondsSchema.nullable().default(null),
  createdAt: epochMillisecondsSchema, updatedAt: epochMillisecondsSchema, history: z.array(businessChangeSchema),
});
export type BusinessTask = z.infer<typeof businessTaskSchema>;

/**
 * Returns the event version of the latest reactivation (transition from `historical`
 * back to `active`), or `0` if the business task has never been reopened after archival.
 */
export function businessTaskActiveCycleStartVersion(history: readonly BusinessTask['history'][number][]): number {
  let prevLifecycleKind: 'active' | 'historical' = 'active';
  let reopenVersion = 0;
  for (const event of history) {
    if (event.kind !== 'lifecycle') continue;
    if (prevLifecycleKind === 'historical' && event.lifecycle.kind === 'active') {
      reopenVersion = event.version;
    }
    prevLifecycleKind = event.lifecycle.kind;
  }
  return reopenVersion;
}

/**
 * Returns the set of Worker actor IDs assigned during the business task's current active cycle.
 * If the task was never reopened after becoming historical, all assigned Workers belong to the current cycle.
 */
export function currentCycleWorkerIds(business: Pick<BusinessTask, 'workerTaskIds' | 'history'>): Set<string> {
  const reopenVersion = businessTaskActiveCycleStartVersion(business.history);
  if (reopenVersion === 0) {
    return new Set(business.workerTaskIds);
  }
  const current = new Set<string>();
  for (const event of business.history) {
    if (event.kind === 'assigned' && event.version > reopenVersion) {
      current.add(event.taskId);
    }
  }
  return current;
}

export interface DeliveryEligibilityWorkerInput {
  id: string;
  status: Task['status'];
  executionStatus: Task['executionStatus'];
  formalCompletion: 'open' | 'delivered' | 'terminated';
  deliveryReady: boolean;
  createdAt?: number;
  completedAt?: number | null;
  updatedAt: number;
  assignedInCurrentCycle?: boolean;
  operationalStatus?: 'attention' | 'failed' | 'running' | 'idle' | 'completed';
}

export interface DeliveryEligibilityBusinessInput {
  lifecycle: BusinessTask['lifecycle'];
  deliveryState?: BusinessDeliveryState;
  deliveryStateAt?: number | null;
  hasOpenDecision: boolean;
  rollupStatus?: 'attention' | 'failed' | 'running' | 'idle' | 'completed';
  workers: readonly DeliveryEligibilityWorkerInput[];
}

export type DeliveryEligibilityResult =
  | {
      eligible: true;
      latestWorkerId: string;
      readyAt: number;
    }
  | {
      eligible: false;
      code:
        | 'historical'
        | 'open_decision'
        | 'already_dispatched'
        | 'not_queued'
        | 'active_or_open_worker'
        | 'no_current_cycle_worker'
        | 'latest_worker_not_delivery_ready';
      reason: string;
    };

export function evaluateBusinessDeliveryEligibility(
  input: DeliveryEligibilityBusinessInput,
  options?: { allowDispatched?: boolean },
): DeliveryEligibilityResult {
  if (input.lifecycle.kind !== 'active') {
    return { eligible: false, code: 'historical', reason: '任务已归档或终止，不可触发交付' };
  }
  if (input.hasOpenDecision) {
    return { eligible: false, code: 'open_decision', reason: '任务存在未决人工决策待办，暂不可触发交付' };
  }
  const deliveryState = input.deliveryState ?? 'none';
  if (deliveryState === 'dispatched' && !options?.allowDispatched) {
    return { eligible: false, code: 'already_dispatched', reason: '任务已发车进入合批 / 交付推进中，无需重复触发' };
  }
  if (deliveryState !== 'queued' && !(options?.allowDispatched && deliveryState === 'dispatched')) {
    return { eligible: false, code: 'not_queued', reason: '任务尚未完成实际修复并确认待合批交付，不可触发发车' };
  }
  if (input.rollupStatus !== undefined && input.rollupStatus !== 'idle') {
    return { eligible: false, code: 'active_or_open_worker', reason: '任务当前仍有运行中、阻塞或异常子任务，暂不可触发发车' };
  }
  if (input.workers.length === 0) {
    return { eligible: false, code: 'no_current_cycle_worker', reason: '任务尚未派发执行子任务，不可触发发车' };
  }
  const hasActiveOrOpen = input.workers.some(
    worker =>
      worker.formalCompletion === 'open'
      || worker.status === 'running'
      || worker.status === 'pending'
      || worker.status === 'paused'
      || worker.status === 'failed'
      || worker.executionStatus === 'running'
      || worker.executionStatus === 'interrupted'
      || worker.executionStatus === 'failed'
      || worker.operationalStatus === 'attention'
      || worker.operationalStatus === 'failed'
      || worker.operationalStatus === 'running',
  );
  if (hasActiveOrOpen) {
    return {
      eligible: false,
      code: 'active_or_open_worker',
      reason: '任务仍有未结项、运行中、暂停或异常中断的子任务，不可触发发车',
    };
  }

  const indexed = input.workers.map((worker, index) => ({ worker, index }));
  const currentCycleEntries = indexed.filter(
    ({ worker }) =>
      worker.assignedInCurrentCycle !== false
      || (
        worker.formalCompletion === 'delivered'
        && worker.deliveryReady === true
        && (worker.completedAt ?? worker.updatedAt) >= input.lifecycle.at
      ),
  );
  if (currentCycleEntries.length === 0) {
    return {
      eligible: false,
      code: 'no_current_cycle_worker',
      reason: '任务重新激活后尚未完成新一轮修复实施，不可触发发车',
    };
  }

  const latest = [...currentCycleEntries].sort((a, b) => {
    const aAt = a.worker.completedAt ?? a.worker.updatedAt;
    const bAt = b.worker.completedAt ?? b.worker.updatedAt;
    if (bAt !== aAt) return bAt - aAt;
    const aCreated = a.worker.createdAt ?? 0;
    const bCreated = b.worker.createdAt ?? 0;
    if (bCreated !== aCreated) return bCreated - aCreated;
    return b.index - a.index;
  })[0]!.worker;

  if (latest.formalCompletion !== 'delivered' || latest.deliveryReady !== true) {
    return {
      eligible: false,
      code: 'latest_worker_not_delivery_ready',
      reason: '最新子任务为阶段性结项或已终止，尚未达到可合批交付状态',
    };
  }

  const readyAt = input.deliveryStateAt ?? latest.completedAt ?? latest.updatedAt;
  return {
    eligible: true,
    latestWorkerId: latest.id,
    readyAt,
  };
}

export function resolveDefaultTrustLevel(
  policy: TrustPolicy,
  source: BusinessSource,
  issueTaskType?: string | null,
): TrustLevel {
  if (source.kind === 'issue') {
    const trimmed = issueTaskType?.trim();
    if (trimmed) {
      if (Object.prototype.hasOwnProperty.call(policy.byTaskType, trimmed)) {
        return policy.byTaskType[trimmed]!;
      }
      const lower = trimmed.toLowerCase();
      for (const [key, level] of Object.entries(policy.byTaskType)) {
        if (key.trim().toLowerCase() === lower) {
          return level;
        }
      }
    }
    return policy.fallback;
  }
  if (source.kind === 'manual') {
    return policy.manualDefault;
  }
  return policy.fallback;
}

export const decisionKindSchema = z.enum(['review', 'question']);
export type DecisionKind = z.infer<typeof decisionKindSchema>;

export const decisionReviewStageSchema = z.enum(['plan', 'merge', 'scope', 'other']);
export type DecisionReviewStage = z.infer<typeof decisionReviewStageSchema>;

export const decisionStatusSchema = z.enum(['open', 'resolved', 'superseded', 'cancelled']);
export type DecisionStatus = z.infer<typeof decisionStatusSchema>;

export const decisionResolutionActionSchema = z.enum(['approve', 'approve_with_edits', 'reject', 'answer']);
export type DecisionResolutionAction = z.infer<typeof decisionResolutionActionSchema>;

export const decisionCategorySchema = z.enum([
  'product_rule_conflict',
  'scope_or_contract',
  'technical_plan',
  'merge_gate',
  'operational_blocker',
  'general',
]);
export type DecisionCategory = z.infer<typeof decisionCategorySchema>;

export const decisionSituationSchema = z.strictObject({
  observedPhenomenon: z.string().trim().min(1).max(1_000)
    .describe('Plain-language observed business phenomenon preserving RPD scenario cues without raw code symbols or rule-tier boilerplate.'),
  scenarioCues: z.array(z.string().trim().min(1).max(240)).max(6).optional()
    .describe('Concrete RPD scenario cues (mode, trigger conditions, user-visible states).'),
  businessContext: z.string().trim().min(1).max(600).optional()
    .describe('Inline business and user impact context.'),
});
export type DecisionSituation = z.infer<typeof decisionSituationSchema>;

export const decisionContrastiveExplanationSchema = z.strictObject({
  scenario: z.string().trim().min(1).max(500)
    .describe('Shared concrete scenario under comparison.'),
  currentBehavior: z.string().trim().min(1).max(800)
    .describe('What current implementation does in this scenario.'),
  expectedBehavior: z.string().trim().min(1).max(800)
    .describe('What the issue/spec/user expects in this same scenario.'),
  divergence: z.string().trim().min(1).max(800)
    .describe('Core semantic divergence between current implementation and expected spec.'),
});
export type DecisionContrastiveExplanation = z.infer<typeof decisionContrastiveExplanationSchema>;

export const decisionIbisPositionSchema = z.strictObject({
  id: idSchema.optional(),
  label: z.string().trim().min(1).max(120),
  stance: z.string().trim().min(1).max(500),
  supportingEvidence: z.array(z.string().trim().min(1).max(400)).min(1).max(6),
  opposingEvidence: z.array(z.string().trim().min(1).max(400)).max(6).optional(),
});
export type DecisionIbisPosition = z.infer<typeof decisionIbisPositionSchema>;

export const decisionIbisAssessmentSchema = z.strictObject({
  issue: z.string().trim().min(1).max(400)
    .describe('Neutral decision question or contested rule boundary.'),
  positions: z.array(decisionIbisPositionSchema).min(1).max(6),
  unverifiedBoundaries: z.array(z.string().trim().min(1).max(400)).max(8)
    .describe('Explicit unknown or unverified edges (empty array when none).'),
  evidenceSnapshotAt: z.union([
    epochMillisecondsSchema,
    z.string().trim().min(1).max(64).refine(
      value => Number.isFinite(Date.parse(value)),
      { message: 'evidenceSnapshotAt string must be a valid parseable timestamp' },
    ),
  ]).describe('Timestamp (epoch ms or parseable ISO date string) when evidence was captured.'),
});
export type DecisionIbisAssessment = z.infer<typeof decisionIbisAssessmentSchema>;

export const decisionAuditDetailsSchema = z.strictObject({
  escalationTier: z.string().trim().min(1).max(120).optional(),
  codeSymbols: z.array(z.string().trim().min(1).max(200)).max(24).optional(),
  commitHashes: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
  testNames: z.array(z.string().trim().min(1).max(240)).max(24).optional(),
  sideEffects: z.array(z.string().trim().min(1).max(512)).max(12).optional(),
});
export type DecisionAuditDetails = z.infer<typeof decisionAuditDetailsSchema>;

export const decisionOptionSchema = z.strictObject({
  id: idSchema,
  title: z.string().trim().min(1).max(512),
  description: z.string().trim().min(1).max(4_096).optional(),
  businessConsequence: z.string().trim().min(1).max(1_000).optional(),
  engineeringConsequence: z.string().trim().min(1).max(1_000).optional(),
});
export type DecisionOption = z.infer<typeof decisionOptionSchema>;

export const decisionFactToneSchema = z.enum(['neutral', 'ok', 'warn', 'err', 'info']);
export type DecisionFactTone = z.infer<typeof decisionFactToneSchema>;

export const decisionFactSchema = z.strictObject({
  label: z.string().trim().min(1).max(32).describe('Short fact label (e.g. Branch, PR, Scope).'),
  value: z.string().trim().min(1).max(256).describe('Concise fact value.'),
  mono: z.boolean().optional().describe('Render value in monospace when true.'),
  tone: decisionFactToneSchema.optional().describe('Optional semantic badge tone.'),
});
export type DecisionFact = z.infer<typeof decisionFactSchema>;

export const decisionChangeItemSchema = z.strictObject({
  label: z.string().trim().min(1).max(16).describe('Short change group label (e.g. API, Storage, UI).'),
  text: z.string().trim().min(1).max(512).describe('Concise change summary.'),
});
export type DecisionChangeItem = z.infer<typeof decisionChangeItemSchema>;

export const decisionVerificationStatusSchema = z.enum(['pass', 'fail', 'warn', 'skip', 'pending']);
export type DecisionVerificationStatus = z.infer<typeof decisionVerificationStatusSchema>;

export const decisionVerificationItemSchema = z.strictObject({
  label: z.string().trim().min(1).max(64).describe('Check or suite name.'),
  status: decisionVerificationStatusSchema.describe('Verification outcome status.'),
  detail: z.string().trim().min(1).max(256).optional().describe('Single-source verification metrics or detail.'),
});
export type DecisionVerificationItem = z.infer<typeof decisionVerificationItemSchema>;

export const decisionRiskKindSchema = z.enum(['side_effect', 'risk', 'blocker', 'open_question']);
export type DecisionRiskKind = z.infer<typeof decisionRiskKindSchema>;

export const decisionRiskSeveritySchema = z.enum(['high', 'medium', 'low']);
export type DecisionRiskSeverity = z.infer<typeof decisionRiskSeveritySchema>;

export const decisionRiskItemSchema = z.strictObject({
  kind: decisionRiskKindSchema.describe('Risk category: side_effect, risk, blocker, or open_question.'),
  text: z.string().trim().min(1).max(512).describe('Concise risk, side effect, blocker, or open question.'),
  severity: decisionRiskSeveritySchema.optional().describe('Optional severity level.'),
});
export type DecisionRiskItem = z.infer<typeof decisionRiskItemSchema>;

export const decisionEscalationReasonSchema = z.string().trim().min(1).max(2_000);

export const decisionBriefSchema = z.strictObject({
  category: decisionCategorySchema.optional(),
  headline: z.string().trim().min(1).max(240).optional()
    .describe('Single-line decision conclusion for legacy list lead and card header.'),
  situation: decisionSituationSchema.optional(),
  contrastiveRootCause: decisionContrastiveExplanationSchema.optional(),
  ibis: decisionIbisAssessmentSchema.optional(),
  audit: decisionAuditDetailsSchema.optional(),
  facts: z.array(decisionFactSchema).max(12).optional().describe('Key contextual facts (max 12).'),
  changes: z.array(decisionChangeItemSchema).max(10).optional().describe('Key change items (max 10).'),
  verification: z.array(decisionVerificationItemSchema).max(12).optional().describe('Verification checks and metrics; keep numbers here only (max 12).'),
  risks: z.array(decisionRiskItemSchema).max(8).optional().describe('External side effects, risks, blockers, or open questions (max 8).'),
  recommendedOptionId: idSchema.optional().describe('Option ID from options matching the recommended choice.'),
}).superRefine((brief, ctx) => {
  if (!brief.situation?.observedPhenomenon && !brief.headline) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Decision brief requires either situation.observedPhenomenon or headline',
      path: ['situation'],
    });
  }
});
export type DecisionBrief = z.infer<typeof decisionBriefSchema>;

export const sbarDecisionBriefSchema = z.strictObject({
  category: decisionCategorySchema
    .describe('Semantic category: use "product_rule_conflict" for level 2/3 product or rule boundary conflicts.'),
  headline: z.string().trim().min(1).max(240).optional()
    .describe('Optional concise lead line only when distinct from title and situation.observedPhenomenon.'),
  situation: decisionSituationSchema
    .describe('Endsley L1: plain business phenomenon, concrete RPD scenario cues, and business context (no raw code symbols or rule-tier boilerplate).'),
  contrastiveRootCause: decisionContrastiveExplanationSchema
    .describe('Endsley L2: same-scenario contrast between current behavior and expected behavior plus core divergence.'),
  ibis: decisionIbisAssessmentSchema
    .describe('Endsley L2: neutral issue, competing positions with supporting/opposing evidence, unverified boundaries, and evidenceSnapshotAt.'),
  audit: decisionAuditDetailsSchema.optional()
    .describe('Layer 2 collapsed audit drawer details: escalationTier, codeSymbols, commitHashes, testNames, sideEffects.'),
  facts: z.array(decisionFactSchema).max(12).optional().describe('Key contextual facts (max 12).'),
  changes: z.array(decisionChangeItemSchema).max(10).optional().describe('Key change items (max 10).'),
  verification: z.array(decisionVerificationItemSchema).max(12).optional().describe('Verification checks and metrics; keep numbers here only (max 12).'),
  risks: z.array(decisionRiskItemSchema).max(8).optional().describe('External side effects, risks, blockers, or open questions (max 8).'),
  recommendedOptionId: idSchema.optional().describe('Option ID from options matching the recommended choice.'),
});
export type SbarDecisionBrief = z.infer<typeof sbarDecisionBriefSchema>;

export const decisionInterruptSchema = z.strictObject({
  id: idSchema,
  projectId: idSchema,
  businessTaskId: businessTaskIdSchema,
  coordinatorId: idSchema,
  kind: decisionKindSchema,
  reviewStage: decisionReviewStageSchema.nullable(),
  title: nonEmptyBusinessText,
  summary: nonEmptyBusinessText,
  recommendation: z.string().max(131_072),
  escalationReason: decisionEscalationReasonSchema.nullable(),
  brief: decisionBriefSchema.nullable(),
  options: z.array(decisionOptionSchema).max(32),
  artifacts: z.array(z.string().trim().min(1).max(4_096)).max(128),
  requestId: idSchema,
  version: z.number().int().positive(),
  status: decisionStatusSchema,
  supersededById: idSchema.nullable(),
  resolutionAction: decisionResolutionActionSchema.nullable(),
  resolutionOption: z.string().nullable(),
  resolutionNote: z.string().nullable(),
  resolvedChannel: z.string().nullable(),
  resolvedActor: z.string().nullable(),
  resolvedRef: z.string().nullable(),
  resolvedAt: epochMillisecondsSchema.nullable(),
  createdAt: epochMillisecondsSchema,
  updatedAt: epochMillisecondsSchema,
});
export type DecisionInterrupt = z.infer<typeof decisionInterruptSchema>;

export const decisionDeliveryStateSchema = z.enum(['pending', 'sent', 'closing', 'closed', 'failed']);
export type DecisionDeliveryState = z.infer<typeof decisionDeliveryStateSchema>;

export const decisionDeliverySchema = z.strictObject({
  decisionId: idSchema,
  channel: idSchema,
  targetKey: idSchema,
  externalCardId: z.string().min(1).nullable(),
  externalMessageId: z.string().min(1).nullable(),
  sequence: z.number().int().nonnegative(),
  state: decisionDeliveryStateSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  nextRetryAt: epochMillisecondsSchema.nullable(),
  lastError: z.string().nullable(),
  updatedAt: epochMillisecondsSchema,
});
export type DecisionDelivery = z.infer<typeof decisionDeliverySchema>;

export const decisionSubmissionSchema = z.strictObject({
  decisionId: idSchema,
  expectedVersion: z.number().int().positive(),
  action: decisionResolutionActionSchema,
  optionId: idSchema.optional(),
  note: z.string().max(131_072).optional(),
  channel: idSchema,
  actorIdentity: idSchema,
  channelRef: z.string().min(1).max(1_024).optional(),
  idempotencyKey: idSchema,
});
export type DecisionSubmission = z.infer<typeof decisionSubmissionSchema>;

export type ResolveDecisionResult =
  | { outcome: 'resolved'; decision: DecisionInterrupt }
  | { outcome: 'not_found'; current: null }
  | { outcome: 'already_resolved'; current: DecisionInterrupt }
  | { outcome: 'stale_version'; current: DecisionInterrupt };

export type CancelDecisionResult =
  | { outcome: 'cancelled'; decision: DecisionInterrupt }
  | { outcome: 'not_found'; current: null }
  | { outcome: 'already_resolved'; current: DecisionInterrupt }
  | { outcome: 'stale_version'; current: DecisionInterrupt };

export function businessTaskTitle(source: BusinessSource): string {
  const body = (source.kind === 'issue' ? source.title : source.text).trim();
  if (source.kind === 'manual' && !body) {
    const images = source.attachments?.filter(attachment => attachment.kind === 'image').length ?? 0;
    const files = source.attachments?.filter(attachment => attachment.kind === 'file').length ?? 0;
    if (images && files) return `附件请求 · ${images} 张图片 · ${files} 个文件`.slice(0, 200);
    if (images) return `图片请求 · ${images} 张图片`.slice(0, 200);
    const name = source.attachments?.find(attachment => attachment.kind === 'file')?.name.trim();
    return `文件请求 · ${files === 1 && name ? name : `${files} 个文件`}`.slice(0, 200);
  }
  return body.slice(0, 200);
}

export function businessSourceIdentity(source: BusinessSource): string[] {
  switch (source.kind) {
    case 'issue': return [source.kind, source.issueId];
    case 'manual': return [source.kind, source.chatId, source.messageId];
    case 'received-goal': return [source.kind, source.coordinatorTaskId, source.inputId];
    case 'coordinator-goal': return [source.kind, source.coordinatorTaskId, String(source.version)];
  }
}

export function sameBusinessSource(a: BusinessSource, b: BusinessSource): boolean {
  return JSON.stringify(businessSourceIdentity(a)) === JSON.stringify(businessSourceIdentity(b));
}

const completionSchema = z.strictObject({
  kind: z.literal('completed'),
  outcome: z.enum(['delivered', 'terminated']),
  deliveryReady: z.boolean().default(false),
  summary: z.string(),
  deliveryReferences: z.array(z.string()),
  at: z.number(),
  operationId: z.string(),
  inboxSequence: z.number().int().nonnegative().default(0),
  pendingInputIds: z.array(z.string()).default([]),
});

const completionRecordSchema = completionSchema.extend({
  requestId: z.string(),
  callerId: z.string(),
});

export const taskCompletionSchema = z.strictObject({
  taskId: z.string(),
  projectId: z.string().nullable(),
  lifecycle: z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('open') }), completionSchema]),
  completionHistory: z.array(completionRecordSchema).default([]),
  predecessorTaskId: z.string().nullable(),
});
export type TaskCompletionLedger = z.infer<typeof taskCompletionSchema>;

const reminderFields = {
  id: z.string().min(1), projectId: z.string().min(1), taskId: z.string().min(1), requestId: z.string().min(1),
  dueAt: epochMillisecondsSchema, text: z.string().min(1).max(131_072), createdAt: epochMillisecondsSchema,
};
export const reminderSchema = z.discriminatedUnion('status', [
  z.strictObject({ ...reminderFields, status: z.literal('scheduled') }),
  z.strictObject({ ...reminderFields, status: z.literal('fired'), firedAt: epochMillisecondsSchema }),
  z.strictObject({ ...reminderFields, status: z.literal('cancelled'), cancelledAt: epochMillisecondsSchema }),
]);
export type Reminder = z.infer<typeof reminderSchema>;

export type AgentInput =
  | { kind: 'text'; text: string }
  | { kind: 'image'; path: string }
  | { kind: 'skill'; name: string; path: string };

export const taskSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('coordinator'), projectId: z.string().min(1), prompt: z.string().min(1) }),
  z.strictObject({
    kind: z.literal('dispatch'),
    projectId: z.string().min(1),
    prompt: z.string().min(1),
    dispatchedAt: z.number(),
    title: z.string().trim().min(1).max(120).optional(),
  }),
]);
export type TaskSource = z.infer<typeof taskSourceSchema>;

export function presentTaskSource(source: TaskSource, maxLength: number): { title: string; label: string; url: string | null } {
  const raw = source.kind === 'dispatch' && source.title ? source.title : source.prompt;
  const normalized = raw.replace(/\s+/g, ' ').trim().slice(0, maxLength);
  switch (source.kind) {
    case 'coordinator': return { title: normalized, label: '协调者', url: null };
    case 'dispatch': return { title: normalized, label: '派单', url: null };
    default: { const exhaustive: never = source; return exhaustive; }
  }
}

export const recoverySchema = z.object({
  attempts: z.number().int().nonnegative(), nextAttemptAt: z.number().nullable(),
  lastError: z.string().nullable(), interruptedTurnId: z.string().nullable(),
  lastUserInputSeq: z.number().int().nonnegative().nullable().default(null),
});

const taskObjectSchema = z.object({
  id: z.string(), sourceId: z.string(), source: taskSourceSchema,
  contextDirectory: z.string(),
  status: z.enum(['pending', 'running', 'idle', 'paused', 'failed']),
  reason: z.string().nullable(), skillPath: z.string().nullable(),
  chatId: z.string().nullable(), threadId: z.string().nullable(), threadBackend: z.string().nullable().optional(),
  threadNode: z.string().nullable().optional(), turnId: z.string().nullable(),
  workerExecution: workerExecutionIdentitySchema.optional(),
  accessMode: workerAccessModeSchema.optional(),
  dispatchContext: dispatchContextManifestSchema.nullable().optional(),
  executionStatus: z.enum(['unbound', 'idle', 'running', 'completed', 'interrupted', 'failed', 'unknown']).default('unbound'),
  lastHandledTurnId: z.string().nullable(), requests: z.array(requestSchema),
  recovery: recoverySchema.default({ attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null }),
  createdAt: z.number(), updatedAt: z.number(),
});
export type Task = z.infer<typeof taskObjectSchema>;
export const taskSchema = Object.assign(
  taskObjectSchema.transform((task): Task => ({
    ...task,
    threadBackend: task.threadId !== null ? (task.threadBackend || 'codex') : null,
    threadNode: task.threadId !== null ? normalizeExecutionNode(task.threadNode) : null,
  })),
  {
    shape: taskObjectSchema.shape,
    pick: taskObjectSchema.pick.bind(taskObjectSchema),
  },
);

export interface AgentOutput {
  id: string;
  threadId: string;
  turnId: string;
  phase: 'progress' | 'final';
  text: string;
}

export interface ExecutionSnapshot {
  threadId: string;
  turnId: string | null;
  status: 'idle' | 'running' | 'completed' | 'interrupted' | 'failed';
  statusSource?: 'live' | 'canonical' | 'replayed_heuristic';
  requests: PendingRequest[];
  seenInputIds: string[];
  outputs: AgentOutput[];
  error: string | null;
}

export const shutdownIntentSchema = z.enum(['restart', 'stop']);
export type ShutdownIntent = z.infer<typeof shutdownIntentSchema>;

export const shutdownModeSchema = z.enum(['immediate', 'drain_turns']);
export type ShutdownMode = z.infer<typeof shutdownModeSchema>;

export const runtimeLifecyclePhaseSchema = z.enum([
  'starting',
  'running',
  'draining_turns',
  'draining_critical',
  'snapshotting',
  'closing',
  'stopped',
]);
export type RuntimeLifecyclePhase = z.infer<typeof runtimeLifecyclePhaseSchema>;

export const gracefulShutdownOptionsSchema = z.strictObject({
  intent: shutdownIntentSchema.optional(),
  mode: shutdownModeSchema.optional(),
  waitTurnTimeoutMs: z.number().int().min(0).max(600_000).optional(),
  criticalDrainTimeoutMs: z.number().int().min(0).max(60_000).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
});
export type GracefulShutdownOptions = z.infer<typeof gracefulShutdownOptionsSchema>;

export interface RuntimeLifecycleSnapshot {
  pid: number;
  phase: RuntimeLifecyclePhase;
  activeRunningCount: number;
  waitingNativeRequestCount: number;
  shutdown: {
    intent: ShutdownIntent;
    mode: ShutdownMode;
    requestedAt: number;
    restartId: string | null;
    reason: string | null;
  } | null;
}

export interface GracefulShutdownReceipt {
  accepted: boolean;
  alreadyStopping: boolean;
  pid: number;
  intent: ShutdownIntent;
  mode: ShutdownMode;
  phase: RuntimeLifecyclePhase;
  activeRunningCount: number;
  waitingNativeRequestCount: number;
  restartId: string | null;
  capturedActors?: string[];
}

export type WatchdogStallKind = 'inactivity' | 'stuck_tool';
export type WatchdogStallLevel = 'warn' | 'hard_warn' | 'interrupted';

export interface WatchdogStuckTool {
  itemId: string;
  label: string;
  text: string;
  startedAt: number;
}

export interface WatchdogStallState {
  taskId: string;
  threadId: string;
  turnId: string;
  kind: WatchdogStallKind;
  level: WatchdogStallLevel;
  sinceAt: number;
  lastActivityAt: number;
  detectedAt: number;
  idleMs: number;
  stuckTool: WatchdogStuckTool | null;
  interruptedAt: number | null;
  message: string;
}

export interface WatchdogStatusSource {
  revision(): number;
  get(taskId: string): WatchdogStallState | null;
  snapshot(): ReadonlyMap<string, WatchdogStallState>;
}

export const userSenderRoleSchema = z.enum(['owner', 'collaborator']);
export type UserSenderRole = z.infer<typeof userSenderRoleSchema>;

export const inputProvenanceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('agent_message'), projectId: z.string(), fromTaskId: z.string(), toTaskId: z.string(),
    requestId: z.string(), references: z.array(z.string()), sources: z.array(incomingSchema),
  }),
  z.strictObject({ kind: z.literal('agent'), projectId: z.string(), taskId: z.string(), eventId: z.string(), category: z.string() }),
  z.object({ kind: z.literal('user'), message: incomingSchema, senderRole: userSenderRoleSchema.optional() }),
  z.strictObject({
    kind: z.literal('decision_resolution'),
    projectId: z.string(),
    businessTaskId: z.string(),
    decisionId: z.string(),
    version: z.number().int().positive(),
    action: decisionResolutionActionSchema,
    optionId: z.string().optional(),
    note: z.string().optional(),
    channel: z.string(),
    actorIdentity: z.string(),
  }),
  z.object({ kind: z.literal('github_issue'), sourceId: z.string(), revision: z.string(), url: z.string() }),
  z.object({ kind: z.literal('github_comment'), sourceId: z.string(), commentId: z.string(), revision: z.string(), url: z.string(), author: z.string() }),
  z.strictObject({ kind: z.literal('reminder'), projectId: z.string(), taskId: z.string(), reminderId: z.string(), dueAt: epochMillisecondsSchema }),
  z.object({ kind: z.literal('recovery'), previousTurnId: z.string() }),
]);
export type InputProvenance = z.infer<typeof inputProvenanceSchema>;

export function mailboxOriginFromProvenance(kind: InputProvenance['kind']): 'user' | 'source' | 'resume' {
  if (kind === 'user' || kind === 'decision_resolution') return 'user';
  if (kind === 'recovery') return 'resume';
  return 'source';
}

export function isCollaboratorProvenance(provenance: InputProvenance): boolean {
  return provenance.kind === 'user' && provenance.senderRole === 'collaborator';
}

export function isContinuationProvenance(provenance: InputProvenance): boolean {
  return provenance.kind === 'user'
    || provenance.kind === 'decision_resolution'
    || provenance.kind === 'agent_message'
    || provenance.kind === 'reminder';
}

export const approvalActionSchema = z.object({
  id: z.string(), taskId: z.string(), threadId: z.string(), turnId: z.string(), requestId: z.string(),
  decision: z.enum(['approve', 'reject']), chatId: z.string(), senderId: z.string(), epoch: z.string(),
  cardId: z.string().optional(), messageId: z.string().optional(),
});
export type ApprovalAction = z.infer<typeof approvalActionSchema>;

export const interruptCardStatusSchema = z.enum([
  'queued', 'pending', 'processing', 'confirmed', 'rejected', 'expired', 'failed', 'uncertain', 'closed',
]);
export type InterruptCardStatus = z.infer<typeof interruptCardStatusSchema>;

export const interruptCardRecordSchema = z.strictObject({
  id: z.string().min(1),
  kind: z.literal('native_approval'),
  requestId: z.string().min(1),
  taskId: z.string().min(1),
  connectionEpoch: z.string().min(1),
  groupGeneration: z.number().int().nonnegative(),
  threadId: z.string().min(1),
  turnId: z.string().min(1),
  chatId: z.string().min(1),
  ownerId: z.string().min(1),
  request: requestSchema,
  cardId: z.string().min(1).nullable(),
  messageId: z.string().min(1).nullable(),
  sequence: z.number().int().nonnegative(),
  uuid: z.string().min(1).nullable(),
  status: interruptCardStatusSchema,
  expiresAt: z.number().int().nonnegative(),
  fingerprint: z.string().min(1),
  receipt: z.string().nullable(),
  lastAttemptAt: z.number().int().nonnegative().nullable(),
  updatedAt: z.number().int().nonnegative(),
});
export type InterruptCardRecord = z.infer<typeof interruptCardRecordSchema>;

export class SchemaVersionMismatchError extends Error {
  constructor(
    message: string,
    readonly foundVersion: number | null,
    readonly expectedVersion: number,
  ) {
    super(message);
    this.name = 'SchemaVersionMismatchError';
  }
}

export class ExecutionBackendMismatchError extends Error {
  constructor(
    readonly taskId: string,
    readonly threadId: string,
    readonly threadBackend: string,
    readonly expectedBackend: string,
  ) {
    super(`Task ${taskId} thread ${threadId} belongs to backend ${threadBackend}, expected ${expectedBackend}`);
  }
}
export class UncertainOperationError extends Error {}
export class TurnChangedError extends Error {}
export class SteerDeferredError extends Error {}
export class RejectedInputError extends Error {}

export class CleanCreationError extends Error {
  readonly cleanCreation = true as const;
  readonly retryable: boolean;

  constructor(message: string, options?: { retryable?: boolean; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'CleanCreationError';
    this.retryable = options?.retryable ?? false;
  }
}

export class RetryableCreationError extends CleanCreationError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { retryable: true, ...(options?.cause !== undefined ? { cause: options.cause } : {}) });
    this.name = 'RetryableCreationError';
  }
}

export function isCleanCreationError(error: unknown): boolean {
  if (error instanceof UncertainOperationError) return false;
  if (error instanceof CleanCreationError) return true;
  return error instanceof Error && (error as { cleanCreation?: unknown }).cleanCreation === true;
}

export function isRetryableCreationError(error: unknown): boolean {
  if (error instanceof UncertainOperationError) return false;
  return error instanceof CleanCreationError && error.retryable;
}

export class DeliveryActionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DeliveryActionConflictError';
  }
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
