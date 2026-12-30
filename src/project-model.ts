import { z } from 'zod';
import {
  formatWorkerSlotQueuedReason,
  isWorkerSlotQueuedReason,
  type WorkerSlotNodePressure,
  type WorkerSlotQueuedInfo,
} from './execution.js';

export type { WorkerSlotNodePressure, WorkerSlotQueuedInfo };

export const CURRENT_TOOL_CONTRACT_VERSION = 6;
export const WAITING_SUMMARY_MAX_LENGTH = 80;

export const idSchema = z.string().min(1).max(512)
  .refine(value => value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value), 'Invalid identifier');
export const textSchema = z.string().max(131_072).refine(value => value.trim().length > 0, 'Text must not be blank');
export const versionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const epochMillisecondsSchema = z.number().int().min(-8_640_000_000_000_000).max(8_640_000_000_000_000);

const businessIdSchema = z.string().min(1).max(512);
const nonEmptyBusinessTextSchema = z.string().trim().min(1).max(131_072);

export const attachmentSchema = z.object({
  key: z.string(),
  name: z.string(),
  kind: z.enum(['image', 'file']),
});
export type Attachment = z.infer<typeof attachmentSchema>;

export const recordScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('project') }),
  z.strictObject({ kind: z.literal('task'), taskId: idSchema }),
  z.strictObject({ kind: z.literal('coordinator') }),
]);
export type RecordScope = z.infer<typeof recordScopeSchema>;

export const businessTaskIdSchema = z.string().min(1).max(512).brand<'BusinessTaskId'>();
export type BusinessTaskId = z.infer<typeof businessTaskIdSchema>;

export const decisionIdSchema = z.string().min(1).max(512).brand<'DecisionId'>();
export type DecisionId = z.infer<typeof decisionIdSchema>;

export const businessTaskDeclaredStatusSchema = z.enum(['open', 'waiting', 'blocked', 'closed']);
export type BusinessTaskDeclaredStatus = z.infer<typeof businessTaskDeclaredStatusSchema>;

export const businessTaskOpenStatusSchema = z.enum(['open', 'waiting', 'blocked']);
export type BusinessTaskOpenStatus = z.infer<typeof businessTaskOpenStatusSchema>;

export const businessTaskClosureOutcomeSchema = z.enum(['delivered', 'handed_off', 'not_needed', 'abandoned']);
export type BusinessTaskClosureOutcome = z.infer<typeof businessTaskClosureOutcomeSchema>;

export const businessTaskDerivedSubStatusSchema = z.enum(['in_progress', 'awaiting_coordinator', 'pending_dispatch']);
export type BusinessTaskDerivedSubStatus = z.infer<typeof businessTaskDerivedSubStatusSchema>;

export const businessTaskWaitingCategorySchema = z.enum([
  'dependency',
  'resource',
  'merge_batch',
  'external',
  'other',
]);
export type BusinessTaskWaitingCategory = z.infer<typeof businessTaskWaitingCategorySchema>;

export const businessTaskWaitingSummarySchema = z.string().max(WAITING_SUMMARY_MAX_LENGTH);
export const businessTaskWaitingSummaryInputSchema = z.string()
  .transform(value => value.replace(/\s+/g, ' ').trim())
  .pipe(
    z.string()
      .min(1, 'waitingSummary must not be blank')
      .max(WAITING_SUMMARY_MAX_LENGTH, `waitingSummary must be at most ${WAITING_SUMMARY_MAX_LENGTH} characters`),
  );

export const workerAssignmentStatusSchema = z.enum(['active', 'delivered', 'superseded', 'terminated']);
export type WorkerAssignmentStatus = z.infer<typeof workerAssignmentStatusSchema>;

export const workerFinishOutcomeSchema = z.enum(['delivered', 'terminated']);
export type WorkerFinishOutcome = z.infer<typeof workerFinishOutcomeSchema>;

export const workerCompletionOutcomeSchema = z.enum(['delivered', 'superseded', 'terminated']);
export type WorkerCompletionOutcome = z.infer<typeof workerCompletionOutcomeSchema>;

export const projectNoteKindSchema = z.enum(['rule', 'note']);
export type ProjectNoteKind = z.infer<typeof projectNoteKindSchema>;

export const projectNoteStatusSchema = z.enum(['active', 'archived']);
export type ProjectNoteStatus = z.infer<typeof projectNoteStatusSchema>;

export const BUSINESS_TASK_CLOSURE_OUTCOME_LABELS: Readonly<Record<BusinessTaskClosureOutcome, string>> = {
  delivered: '已交付',
  handed_off: '已转交',
  not_needed: '无需处理',
  abandoned: '已放弃',
};

export const BUSINESS_TASK_DECLARED_STATUS_LABELS: Readonly<Record<BusinessTaskDeclaredStatus, string>> = {
  open: '开放',
  waiting: '等待中',
  blocked: '已阻塞',
  closed: '已关闭',
};

export const BUSINESS_TASK_DERIVED_SUB_STATUS_LABELS: Readonly<Record<BusinessTaskDerivedSubStatus, string>> = {
  in_progress: '推进中',
  awaiting_coordinator: '待协调者推进',
  pending_dispatch: '待派发',
};

export const BUSINESS_TASK_WAITING_CATEGORY_LABELS: Readonly<Record<BusinessTaskWaitingCategory, string>> = {
  dependency: '等前置任务',
  resource: '等环境/槽位',
  merge_batch: '等合流发版',
  external: '等外部/同事',
  other: '等待条件',
};

export const WORKER_ASSIGNMENT_STATUS_LABELS: Readonly<Record<WorkerAssignmentStatus, string>> = {
  active: '在用',
  delivered: '已交付',
  superseded: '已被替代',
  terminated: '已终止',
};

export function closureOutcomeLabel(outcome: BusinessTaskClosureOutcome): string {
  return BUSINESS_TASK_CLOSURE_OUTCOME_LABELS[outcome];
}

export function declaredStatusLabel(status: BusinessTaskDeclaredStatus): string {
  return BUSINESS_TASK_DECLARED_STATUS_LABELS[status];
}

export function derivedSubStatusLabel(subStatus: BusinessTaskDerivedSubStatus): string {
  return BUSINESS_TASK_DERIVED_SUB_STATUS_LABELS[subStatus];
}

export function waitingCategoryLabel(category: BusinessTaskWaitingCategory): string {
  return BUSINESS_TASK_WAITING_CATEGORY_LABELS[category];
}

export function workerAssignmentStatusLabel(status: WorkerAssignmentStatus): string {
  return WORKER_ASSIGNMENT_STATUS_LABELS[status];
}

export const businessSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('issue'),
    issueId: businessIdSchema,
    repository: businessIdSchema,
    number: z.number().int().positive(),
    url: z.string(),
    title: nonEmptyBusinessTextSchema,
  }),
  z.strictObject({
    kind: z.literal('user_input'),
    messageId: businessIdSchema,
    chatId: businessIdSchema,
    senderId: businessIdSchema,
    text: z.string().max(131_072),
    attachments: z.array(attachmentSchema).optional(),
    createdAt: epochMillisecondsSchema,
  }),
  z.strictObject({
    kind: z.literal('worker_report'),
    coordinatorTaskId: businessIdSchema,
    inputId: businessIdSchema,
    fromTaskId: businessIdSchema,
    text: nonEmptyBusinessTextSchema,
    createdAt: epochMillisecondsSchema,
  }),
  z.strictObject({
    kind: z.literal('manual'),
    createdAt: epochMillisecondsSchema,
  }),
]);
export type BusinessSource = z.infer<typeof businessSourceSchema>;

export const workerAuthorizationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('decision'), decisionId: decisionIdSchema }),
  z.strictObject({ kind: z.literal('user_message'), messageId: idSchema, chatId: idSchema, senderId: idSchema }),
]);
export type WorkerAuthorization = z.infer<typeof workerAuthorizationSchema>;

export const businessTaskDependencySchema = z.strictObject({
  dependsOnTaskId: businessTaskIdSchema,
  createdAt: epochMillisecondsSchema,
  satisfiedAt: epochMillisecondsSchema.nullable(),
});
export type BusinessTaskDependency = z.infer<typeof businessTaskDependencySchema>;

export const businessChangeKindSchema = z.enum([
  'created',
  'updated',
  'assigned',
  'closed',
  'reopened',
  'dependency_resolved',
]);
export type BusinessChangeKind = z.infer<typeof businessChangeKindSchema>;

export const businessChangeSchema = z.strictObject({
  version: z.number().int().positive(),
  kind: businessChangeKindSchema,
  workerTaskId: businessIdSchema.nullable(),
  declaredStatus: businessTaskDeclaredStatusSchema.nullable(),
  closureOutcome: businessTaskClosureOutcomeSchema.nullable(),
  summary: z.string().nullable(),
  requestId: z.string().nullable(),
  payload: z.record(z.string(), z.unknown()).default({}),
  authorTaskId: businessIdSchema,
  at: epochMillisecondsSchema,
});
export type BusinessTaskChange = z.infer<typeof businessChangeSchema>;

export const deliverableKindSchema = z.enum([
  'pr',
  'issue',
  'branch',
  'commit',
  'ci',
  'release',
  'file',
  'link',
  'note',
]);
export type DeliverableKind = z.infer<typeof deliverableKindSchema>;

export const DELIVERABLE_KIND_LABELS: Readonly<Record<DeliverableKind, string>> = {
  pr: 'PR',
  issue: 'Issue',
  branch: '分支',
  commit: '提交',
  ci: 'CI',
  release: 'Release',
  file: '文件',
  link: '链接',
  note: '交付项',
};

export function deliverableKindLabel(kind: DeliverableKind): string {
  return DELIVERABLE_KIND_LABELS[kind];
}

const httpUrlSchema = z.string().trim().max(4096).refine(
  value => /^https?:\/\/\S+$/i.test(value),
  'URL must start with http:// or https://',
);

export const deliverableSchema = z.strictObject({
  kind: deliverableKindSchema,
  label: z.string().trim().min(1).max(200),
  ref: textSchema,
  url: httpUrlSchema.optional(),
  meta: z.string().trim().min(1).max(120).optional(),
});
export type Deliverable = z.infer<typeof deliverableSchema>;

export const deliverableInputSchema = z.strictObject({
  kind: deliverableKindSchema.describe('Deliverable type: pr, issue, branch, commit, ci, release, file, link, or note.'),
  ref: textSchema.describe('Canonical identifier: full URL, branch@sha, commit hash, or local/remote file path.'),
  label: z.string().trim().min(1).max(200).describe('Short human-readable display label. Defaults to a compact form of ref if omitted.').optional(),
  url: httpUrlSchema.describe('Clickable HTTP(S) URL when applicable (auto-filled when ref is already an HTTP(S) URL).').optional(),
  meta: z.string().trim().min(1).max(120).describe('Optional short metadata badge such as repository name, short commit SHA, or node name.').optional(),
}).transform((value): Deliverable => {
  const ref = value.ref.trim();
  const label = value.label?.trim() || (ref.length > 200 ? `${ref.slice(0, 199)}…` : ref);
  const url = value.url ?? (/^https?:\/\/\S+$/i.test(ref) && ref.length <= 4096 ? ref : undefined);
  return {
    kind: value.kind,
    label,
    ref,
    ...(url !== undefined ? { url } : {}),
    ...(value.meta !== undefined ? { meta: value.meta } : {}),
  };
});
export type DeliverableInput = z.input<typeof deliverableInputSchema>;

export function deliverableDedupKey(item: Pick<Deliverable, 'kind' | 'ref'>): string {
  return `${item.kind}:${item.ref.trim()}`;
}

export function uniqueDeliverables(items: readonly Deliverable[]): Deliverable[] {
  const seen = new Set<string>();
  const out: Deliverable[] = [];
  for (const item of items) {
    const key = deliverableDedupKey(item);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function clipDeliverableLabel(raw: string, maxLen = 64): string {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function normalizeLegacyDeliverable(rawInput: string): Deliverable {
  const raw = rawInput.trim();
  if (!raw) {
    return { kind: 'note', label: '交付项', ref: '-' };
  }

  const prMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(raw);
  if (prMatch) {
    return { kind: 'pr', label: `#${prMatch[3]}`, ref: raw, url: raw, meta: prMatch[2] };
  }

  const issueMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)(#issuecomment-\d+)?(?:[/?#].*)?$/i.exec(raw);
  if (issueMatch) {
    const suffix = issueMatch[4] ? ' 评论' : '';
    return { kind: 'issue', label: `#${issueMatch[3]}${suffix}`, ref: raw, url: raw, meta: issueMatch[2] };
  }

  const ciMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/(\d+)(?:[/?#].*)?$/i.exec(raw);
  if (ciMatch) {
    return { kind: 'ci', label: `构建 #${ciMatch[3]}`, ref: raw, url: raw, meta: ciMatch[2] };
  }

  const relMatch = /^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/tag\/([^/?#]+)(?:[/?#].*)?$/i.exec(raw);
  if (relMatch) {
    let tag = relMatch[3]!;
    try { tag = decodeURIComponent(tag); } catch {}
    const shortTag = tag.replace(/-[0-9a-f]{40}$/i, '');
    return { kind: 'release', label: clipDeliverableLabel(shortTag, 40), ref: raw, url: raw, meta: relMatch[2] };
  }

  if (/^https?:\/\/\S+$/i.test(raw)) {
    const stripped = raw.replace(/^https?:\/\//i, '');
    return { kind: 'link', label: clipDeliverableLabel(stripped, 48), ref: raw, url: raw };
  }

  const branchShaMatch = /^(?:([^:\s/]+):)?origin\/([^\s@]+)@([0-9a-f]{7,40})$/i.exec(raw);
  if (branchShaMatch) {
    return {
      kind: 'branch',
      label: clipDeliverableLabel(branchShaMatch[2]!, 48),
      ref: raw,
      meta: branchShaMatch[3]!.slice(0, 7),
    };
  }

  const branchOnlyMatch = /^(?:([^:\s/]+):)?origin\/([^\s@]+)$/i.exec(raw);
  if (branchOnlyMatch) {
    const repo = branchOnlyMatch[1]?.trim();
    return {
      kind: 'branch',
      label: clipDeliverableLabel(branchOnlyMatch[2]!, 48),
      ref: raw,
      ...(repo ? { meta: repo } : {}),
    };
  }

  const repoCommitMatch = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([0-9a-f]{7,40})$/i.exec(raw);
  if (repoCommitMatch) {
    const repoName = repoCommitMatch[1]!.split('/').pop() ?? repoCommitMatch[1]!;
    return {
      kind: 'commit',
      label: repoCommitMatch[2]!.slice(0, 7),
      ref: raw,
      meta: clipDeliverableLabel(repoName, 40),
    };
  }

  if (/^[0-9a-f]{40}$/i.test(raw)) {
    return { kind: 'commit', label: raw.slice(0, 7), ref: raw };
  }

  const remotePathMatch = /^([A-Za-z0-9_.-]+):(\/[^\s]+)$/.exec(raw);
  if (remotePathMatch) {
    const cleanPath = remotePathMatch[2]!.replace(/\/+$/, '');
    const base = cleanPath.split('/').filter(Boolean).pop() ?? cleanPath;
    return {
      kind: 'file',
      label: clipDeliverableLabel(base, 48),
      ref: raw,
      meta: remotePathMatch[1],
    };
  }

  if (/^(?:\/|~\/)/.test(raw)) {
    const cleanPath = raw.replace(/\/+$/, '');
    const base = cleanPath.split('/').filter(Boolean).pop() ?? raw;
    return { kind: 'file', label: clipDeliverableLabel(base, 48), ref: raw };
  }

  return { kind: 'note', label: clipDeliverableLabel(raw, 48), ref: raw };
}

export const repositoryNameSchema = z.string().max(512).regex(/^[\w.-]+\/[\w.-]+$/);

export const watchTargetKindSchema = z.enum(['unknown', 'issue', 'pull_request']);
export type WatchTargetKind = z.infer<typeof watchTargetKindSchema>;

export const watchSyncStatusSchema = z.enum(['pending', 'active', 'terminal', 'error']);
export type WatchSyncStatus = z.infer<typeof watchSyncStatusSchema>;

export const watchRemoteStateSchema = z.enum(['open', 'draft', 'merged', 'closed']);
export type WatchRemoteState = z.infer<typeof watchRemoteStateSchema>;

export const WATCH_REMOTE_STATE_LABELS: Readonly<Record<WatchRemoteState, string>> = {
  open: '开启',
  draft: '草稿',
  merged: '已合并',
  closed: '已关闭',
};

export const WATCH_SYNC_STATUS_LABELS: Readonly<Record<WatchSyncStatus, string>> = {
  pending: '待同步',
  active: '监听中',
  terminal: '已终结',
  error: '同步异常',
};

export const externalWatchRefSchema = z.strictObject({
  repository: repositoryNameSchema,
  number: z.number().int().positive(),
});
export type ExternalWatchRef = z.infer<typeof externalWatchRefSchema>;

export interface ParsedExternalWatchRef extends ExternalWatchRef {
  kindHint?: 'issue' | 'pull_request';
}

const SHORTHAND_WATCH_REF_RE = /^([\w.-]+\/[\w.-]+)#([1-9]\d*)$/;
const GITHUB_URL_WATCH_PATH_RE = /^\/([\w.-]+\/[\w.-]+)\/(issues|pull)\/([1-9]\d*)(?:\/.*)?$/;

function parseExternalWatchRefString(raw: string): ParsedExternalWatchRef | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const shorthand = SHORTHAND_WATCH_REF_RE.exec(trimmed);
  if (shorthand) {
    const repository = shorthand[1]!;
    const number = Number(shorthand[2]);
    if (repository.length <= 512 && Number.isSafeInteger(number) && number > 0) {
      return { repository, number };
    }
    return null;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    parsedUrl.protocol !== 'https:'
    || parsedUrl.hostname.toLowerCase() !== 'github.com'
    || parsedUrl.port !== ''
    || parsedUrl.username !== ''
    || parsedUrl.password !== ''
  ) {
    return null;
  }
  const match = GITHUB_URL_WATCH_PATH_RE.exec(parsedUrl.pathname);
  if (!match) return null;
  const repository = match[1]!;
  const segment = match[2]!;
  const number = Number(match[3]);
  if (repository.length > 512 || !Number.isSafeInteger(number) || number <= 0) {
    return null;
  }
  return {
    repository,
    number,
    kindHint: segment === 'pull' ? 'pull_request' : 'issue',
  };
}

const externalWatchRefObjectInputSchema = z.strictObject({
  repository: repositoryNameSchema,
  number: z.number().int().positive(),
  kindHint: z.enum(['issue', 'pull_request']).optional(),
});

export const externalWatchRefInputSchema = z.union([
  externalWatchRefObjectInputSchema,
  z.string().trim().min(1).max(2048),
]).transform((value, ctx): ParsedExternalWatchRef => {
  if (typeof value !== 'string') {
    return {
      repository: value.repository,
      number: value.number,
      ...(value.kindHint !== undefined ? { kindHint: value.kindHint } : {}),
    };
  }
  const parsed = parseExternalWatchRefString(value);
  if (!parsed) {
    ctx.addIssue({
      code: 'custom',
      message: 'Invalid GitHub watch ref; expected "owner/repo#123", "https://github.com/owner/repo/issues/123", "https://github.com/owner/repo/pull/123", or { repository, number }',
    });
    return z.NEVER;
  }
  return parsed;
});
export type ExternalWatchRefInput = z.input<typeof externalWatchRefInputSchema>;

export function parseExternalWatchRefInput(input: ExternalWatchRefInput | ParsedExternalWatchRef): ParsedExternalWatchRef {
  return externalWatchRefInputSchema.parse(input);
}

export function externalWatchRefKey(ref: Pick<ExternalWatchRef, 'repository' | 'number'>): string {
  return `${ref.repository.toLowerCase()}#${ref.number}`;
}

export function uniqueExternalWatchRefs<T extends ExternalWatchRef>(refs: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const ref of refs) {
    const key = externalWatchRefKey(ref);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(ref);
    }
  }
  return out;
}

export function defaultWatchUrl(repository: string, number: number, kindHint?: WatchTargetKind): string {
  return `https://github.com/${repository}/${kindHint === 'pull_request' ? 'pull' : 'issues'}/${number}`;
}

export function deriveWatchRemoteState(source: {
  isPullRequest: boolean;
  state: 'open' | 'closed';
  draft?: boolean | undefined;
  mergedAt?: string | null | undefined;
}): { kind: 'issue' | 'pull_request'; remoteState: WatchRemoteState } {
  if (source.isPullRequest) {
    const remoteState: WatchRemoteState = source.mergedAt
      ? 'merged'
      : source.state === 'closed'
        ? 'closed'
        : source.draft
          ? 'draft'
          : 'open';
    return { kind: 'pull_request', remoteState };
  }
  return {
    kind: 'issue',
    remoteState: source.state === 'closed' ? 'closed' : 'open',
  };
}

export const externalWatchViewSchema = z.strictObject({
  repository: repositoryNameSchema,
  number: z.number().int().positive(),
  ref: z.string().min(1).max(540),
  kind: watchTargetKindSchema,
  syncStatus: watchSyncStatusSchema,
  remoteState: watchRemoteStateSchema.nullable(),
  url: z.string().max(8_192),
  title: z.string().max(4_096),
  assignees: z.array(z.string()),
  labels: z.array(z.string()),
  updatedAt: z.string().nullable(),
  mergedAt: z.string().nullable(),
  lastSyncedAt: epochMillisecondsSchema.nullable(),
  lastError: z.string().nullable(),
  createdAt: epochMillisecondsSchema,
});
export type ExternalWatchView = z.infer<typeof externalWatchViewSchema>;

export const businessTaskSchema = z.strictObject({
  id: businessTaskIdSchema,
  projectId: businessIdSchema,
  coordinatorTaskId: businessIdSchema,
  title: z.string().trim().min(1).max(200),
  goal: z.string().max(131_072),
  source: businessSourceSchema,
  declaredStatus: businessTaskDeclaredStatusSchema,
  waitingCategory: businessTaskWaitingCategorySchema.nullable(),
  waitingSummary: businessTaskWaitingSummarySchema,
  statusNote: z.string().max(16_384),
  closureOutcome: businessTaskClosureOutcomeSchema.nullable(),
  summary: z.string().max(16_384),
  deliverables: z.array(deliverableSchema).max(200),
  issueIds: z.array(businessIdSchema),
  watches: z.array(externalWatchViewSchema).default([]),
  dependencies: z.array(businessTaskDependencySchema),
  workerTaskIds: z.array(businessIdSchema),
  statusUpdatedAt: epochMillisecondsSchema,
  statusAuthorTaskId: businessIdSchema,
  version: z.number().int().positive(),
  createdAt: epochMillisecondsSchema,
  updatedAt: epochMillisecondsSchema,
  history: z.array(businessChangeSchema),
}).superRefine((task, ctx) => {
  if (task.declaredStatus !== 'waiting') {
    if (task.waitingCategory !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingCategory'],
        message: 'waitingCategory can only be set when declaredStatus is "waiting"',
      });
    }
    if (task.waitingSummary.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['waitingSummary'],
        message: 'waitingSummary can only be set when declaredStatus is "waiting"',
      });
    }
  }
  if (task.declaredStatus === 'closed') {
    if (task.closureOutcome === null) {
      ctx.addIssue({ code: 'custom', path: ['closureOutcome'], message: 'Closed business task requires closureOutcome' });
    }
    if (task.summary.trim().length === 0) {
      ctx.addIssue({ code: 'custom', path: ['summary'], message: 'Closed business task requires non-empty summary' });
    }
  } else {
    if (task.closureOutcome !== null) {
      ctx.addIssue({ code: 'custom', path: ['closureOutcome'], message: 'Non-closed business task must not have closureOutcome' });
    }
    if (task.declaredStatus === 'blocked' && task.statusNote.trim().length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['statusNote'],
        message: 'Business task with status "blocked" requires non-empty statusNote',
      });
    }
    if (task.declaredStatus === 'waiting') {
      const hasCategory = task.waitingCategory !== null;
      const hasWaitingSummary = task.waitingSummary.trim().length > 0;
      if (hasCategory !== hasWaitingSummary) {
        ctx.addIssue({
          code: 'custom',
          path: hasCategory ? ['waitingSummary'] : ['waitingCategory'],
          message: 'waitingCategory and waitingSummary must be provided together',
        });
      } else if (!hasCategory && task.statusNote.trim().length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['waitingSummary'],
          message: 'Business task with status "waiting" requires waitingCategory/waitingSummary or legacy statusNote',
        });
      }
    }
  }
});
export type BusinessTask = z.infer<typeof businessTaskSchema>;

const completionSchema = z.strictObject({
  kind: z.literal('completed'),
  outcome: workerCompletionOutcomeSchema,
  summary: z.string(),
  deliveryReferences: z.array(deliverableSchema),
  at: z.number(),
  operationId: z.string(),
  inboxSequence: z.number().int().nonnegative().default(0),
  pendingInputIds: z.array(z.string()).default([]),
  supersededByTaskId: z.string().nullable().optional(),
});

const completionRecordSchema = completionSchema.extend({
  requestId: z.string(),
  callerId: z.string(),
});

export const taskCompletionSchema = z.strictObject({
  taskId: z.string(),
  projectId: z.string().nullable(),
  lifecycle: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('active') }),
    completionSchema,
  ]),
  completionHistory: z.array(completionRecordSchema).default([]),
  predecessorTaskId: z.string().nullable(),
  supersededByTaskId: z.string().nullable(),
});
export type TaskCompletionLedger = z.infer<typeof taskCompletionSchema>;

export const recordSchema = z.strictObject({
  requestId: idSchema,
  key: idSchema,
  kind: projectNoteKindSchema,
  status: projectNoteStatusSchema,
  text: textSchema,
  version: versionSchema.refine(value => value > 0),
  authorTaskId: idSchema,
  createdAt: versionSchema,
  scope: recordScopeSchema,
});
export type ProjectRecord = z.infer<typeof recordSchema>;

export type ActorRuntimeStatus = 'pending' | 'running' | 'idle' | 'paused' | 'failed';
export type ActorExecutionStatus = 'unbound' | 'idle' | 'running' | 'completed' | 'interrupted' | 'failed' | 'unknown';
export type WorkerPendingRequestKind = 'question' | 'approval' | 'permissions' | 'unsupported';

export function isNativeWaitRequestKind(kind: WorkerPendingRequestKind): boolean {
  return kind === 'approval' || kind === 'permissions' || kind === 'question';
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

export interface WorkerSignalSnapshot {
  readonly taskId: string;
  readonly assignmentStatus: WorkerAssignmentStatus;
  readonly runtimeStatus: ActorRuntimeStatus;
  readonly executionStatus: ActorExecutionStatus;
  readonly pendingRequest: {
    readonly kind: WorkerPendingRequestKind;
    readonly prompt: string;
    readonly observedAt: number;
  } | null;
  readonly uncertainBarrierCount: number;
  readonly oldestUncertainBarrierAt: number | null;
  readonly watchdog: WatchdogStallState | null;
  readonly slotQueued: WorkerSlotQueuedInfo | null;
  readonly nextReminder: { readonly dueAt: number; readonly text: string } | null;
  readonly reason: string | null;
  readonly recoveryAttempts: number;
  readonly recoveryLastError: string | null;
  readonly updatedAt: number;
  readonly completedAt: number | null;
}

export interface DeriveBusinessTaskStateInput {
  readonly declaredStatus: BusinessTaskDeclaredStatus;
  readonly waitingCategory?: BusinessTaskWaitingCategory | null;
  readonly waitingSummary?: string;
  readonly statusNote: string;
  readonly closureOutcome: BusinessTaskClosureOutcome | null;
  readonly summary: string;
  readonly statusUpdatedAt: number;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly activeDependencies: readonly { readonly taskId: BusinessTaskId; readonly title?: string }[];
  readonly workers: readonly WorkerSignalSnapshot[];
  readonly openDecisions: readonly { readonly id: DecisionId; readonly title: string; readonly createdAt: number }[];
}

export type BusinessSupervisoryBucket =
  | 'needs_decision'
  | 'blocked'
  | 'in_progress'
  | 'queued_waiting'
  | 'archived';

export type BusinessSupervisoryTone = 'warn' | 'err' | 'info' | 'calm';

export type DerivedBusinessSubStatus =
  | 'decision'
  | 'approval'
  | 'permissions'
  | 'question'
  | 'native_request'
  | 'uncertain_barrier'
  | 'failed'
  | 'watchdog_interrupted'
  | 'watchdog_hard_stall'
  | 'paused'
  | 'watchdog_warn_stall'
  | 'declared_blocked'
  | 'running'
  | 'slot_queued'
  | 'starting'
  | 'scheduled_wakeup'
  | 'waiting'
  | 'awaiting_coordinator'
  | 'pending_dispatch'
  | BusinessTaskClosureOutcome;

export interface DerivedBusinessTaskState {
  readonly declaredStatus: BusinessTaskDeclaredStatus;
  readonly derivedSubStatus: BusinessTaskDerivedSubStatus | null;
  readonly needsDecision: boolean;
  readonly hasExecutionAnomaly: boolean;
  readonly anomalySummary: string | null;
  readonly activeWorkerCount: number;
  readonly runningWorkerCount: number;
  readonly supervisoryBucket: BusinessSupervisoryBucket;
  readonly subStatus: DerivedBusinessSubStatus;
  readonly subLabel: string;
  readonly tone: BusinessSupervisoryTone;
  readonly rank: 1 | 2 | 3 | 4 | 5;
  readonly priorityOrder: 1 | 2 | 3 | 4 | 5 | 6;
  readonly requiresTriage: boolean;
  readonly agingSinceAt: number | null;
  readonly detail: string | null;
}

interface ActiveWorkerAnomaly {
  readonly severity: number;
  readonly subStatus:
    | 'uncertain_barrier'
    | 'failed'
    | 'watchdog_interrupted'
    | 'watchdog_hard_stall'
    | 'paused'
    | 'watchdog_warn_stall';
  readonly subLabel: string;
  readonly tone: BusinessSupervisoryTone;
  readonly requiresTriage: boolean;
  readonly agingSinceAt: number;
  readonly detail: string;
}

function formatDurationShort(ms: number): string {
  const safeMs = Math.max(0, Math.floor(ms));
  if (safeMs < 60_000) return `${Math.max(1, Math.floor(safeMs / 1_000))}s`;
  const totalMinutes = Math.floor(safeMs / 60_000);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
}

export function formatWatchdogDetail(watchdog: WatchdogStallState, durationText: string): string {
  const message = watchdog.message?.trim() ?? '';
  if (watchdog.stuckTool) {
    const label = watchdog.stuckTool.label;
    const text = watchdog.stuckTool.text;
    if (message.length > 0 && message.includes(label) && (!text || message.includes(text))) {
      return message;
    }
    const cmd = text ? ` (${text})` : '';
    const prefix = `工具「${label}」${cmd} 已持续 ${durationText} 未结束`;
    return message ? `${prefix} · ${message}` : prefix;
  }
  return message || `已连续 ${durationText} 无任何活动`;
}

function formatReminderClock(epochMs: number): string {
  const date = new Date(epochMs);
  if (Number.isNaN(date.getTime())) return '';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function isWorkerWaitingForSlot(input: {
  readonly slotQueued?: WorkerSlotQueuedInfo | null;
  readonly reason?: string | null;
  readonly executionStatus?: string | null;
}): boolean {
  if (input.slotQueued != null) return true;
  if (input.executionStatus === 'running') return false;
  return isWorkerSlotQueuedReason(input.reason?.trim() ?? '');
}

function isActiveWorkerInProgress(worker: WorkerSignalSnapshot): boolean {
  return worker.runtimeStatus === 'running'
    || worker.executionStatus === 'running'
    || worker.runtimeStatus === 'pending'
    || isWorkerWaitingForSlot(worker)
    || worker.nextReminder !== null;
}

function detectWorkerAnomaly(worker: WorkerSignalSnapshot): ActiveWorkerAnomaly | null {
  const trimmedReason = worker.reason?.trim() ?? '';
  if (worker.uncertainBarrierCount > 0) {
    return {
      severity: 80,
      subStatus: 'uncertain_barrier',
      subLabel: '投递屏障',
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: worker.oldestUncertainBarrierAt ?? worker.updatedAt,
      detail: `存在 ${worker.uncertainBarrierCount} 条未确认投递屏障，已暂停后续输入投递防重复副作用`,
    };
  }
  if (worker.runtimeStatus === 'failed' || worker.executionStatus === 'failed') {
    return {
      severity: 78,
      subStatus: 'failed',
      subLabel: worker.recoveryAttempts > 0 ? `失败 · 重试 ${worker.recoveryAttempts} 次` : '执行失败',
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: worker.updatedAt,
      detail: worker.recoveryLastError?.trim() || trimmedReason || '执行异常，已停止自动恢复',
    };
  }
  if (worker.watchdog?.level === 'interrupted') {
    return {
      severity: 76,
      subStatus: 'watchdog_interrupted',
      subLabel: '超时已中断',
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: worker.watchdog.interruptedAt ?? worker.watchdog.detectedAt ?? worker.updatedAt,
      detail: worker.watchdog.message,
    };
  }
  if (worker.watchdog?.level === 'hard_warn') {
    const dur = formatDurationShort(worker.watchdog.idleMs);
    return {
      severity: 74,
      subStatus: 'watchdog_hard_stall',
      subLabel: `严重卡顿 · ${dur}`,
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: worker.watchdog.sinceAt,
      detail: formatWatchdogDetail(worker.watchdog, dur),
    };
  }
  if (worker.runtimeStatus === 'paused') {
    return {
      severity: 72,
      subStatus: 'paused',
      subLabel: '已暂停',
      tone: 'err',
      requiresTriage: true,
      agingSinceAt: worker.updatedAt,
      detail: trimmedReason || '执行者已人工暂停，待手动恢复运行',
    };
  }
  if (worker.watchdog?.level === 'warn') {
    const dur = formatDurationShort(worker.watchdog.idleMs);
    return {
      severity: 65,
      subStatus: 'watchdog_warn_stall',
      subLabel: `疑似卡顿 · ${dur}`,
      tone: 'warn',
      requiresTriage: false,
      agingSinceAt: worker.watchdog.sinceAt,
      detail: formatWatchdogDetail(worker.watchdog, dur),
    };
  }
  return null;
}

function nativeRequestView(kind: WorkerPendingRequestKind): {
  subStatus: 'approval' | 'permissions' | 'question' | 'native_request';
  subLabel: string;
} {
  switch (kind) {
    case 'approval': return { subStatus: 'approval', subLabel: '执行审批' };
    case 'permissions': return { subStatus: 'permissions', subLabel: '权限确认' };
    case 'question': return { subStatus: 'question', subLabel: '等待回答' };
    case 'unsupported': return { subStatus: 'native_request', subLabel: '待处理请求' };
    default: {
      const exhaustive: never = kind;
      return exhaustive;
    }
  }
}

export function deriveBusinessTaskState(input: DeriveBusinessTaskStateInput): DerivedBusinessTaskState {
  const activeWorkers = input.workers.filter(worker => worker.assignmentStatus === 'active');
  const runningWorkers = activeWorkers.filter(
    worker => !isWorkerWaitingForSlot(worker)
      && (worker.runtimeStatus === 'running' || worker.executionStatus === 'running'),
  );

  if (input.declaredStatus === 'closed') {
    const outcome: BusinessTaskClosureOutcome = input.closureOutcome ?? 'delivered';
    return {
      declaredStatus: 'closed',
      derivedSubStatus: null,
      needsDecision: false,
      hasExecutionAnomaly: false,
      anomalySummary: null,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: runningWorkers.length,
      supervisoryBucket: 'archived',
      subStatus: outcome,
      subLabel: closureOutcomeLabel(outcome),
      tone: 'calm',
      rank: 1,
      priorityOrder: 6,
      requiresTriage: false,
      agingSinceAt: input.statusUpdatedAt,
      detail: input.summary || null,
    };
  }

  let derivedSubStatus: BusinessTaskDerivedSubStatus | null = null;
  if (input.declaredStatus === 'open') {
    if (input.workers.length === 0) {
      derivedSubStatus = 'pending_dispatch';
    } else if (activeWorkers.some(isActiveWorkerInProgress)) {
      derivedSubStatus = 'in_progress';
    } else {
      derivedSubStatus = 'awaiting_coordinator';
    }
  }

  const workerRequests = activeWorkers.flatMap(worker => worker.pendingRequest ? [worker.pendingRequest] : []);
  const needsDecision = input.openDecisions.length > 0 || workerRequests.length > 0;

  const anomalies = activeWorkers
    .map(detectWorkerAnomaly)
    .filter((anomaly): anomaly is ActiveWorkerAnomaly => anomaly !== null)
    .sort((a, b) => (b.severity - a.severity) || (a.agingSinceAt - b.agingSinceAt));
  const topAnomaly = anomalies[0] ?? null;
  const hasExecutionAnomaly = topAnomaly !== null;
  const anomalySummary = topAnomaly ? `${topAnomaly.subLabel}：${topAnomaly.detail}` : null;

  if (needsDecision) {
    const oldestDecision = input.openDecisions.length > 0
      ? input.openDecisions.reduce((best, cur) => (cur.createdAt < best.createdAt ? cur : best), input.openDecisions[0]!)
      : null;
    const oldestRequest = workerRequests.length > 0
      ? workerRequests.reduce((best, cur) => (cur.observedAt < best.observedAt ? cur : best), workerRequests[0]!)
      : null;
    const totalPendingCount = input.openDecisions.length + workerRequests.length;

    if (oldestDecision && (!oldestRequest || oldestDecision.createdAt <= oldestRequest.observedAt)) {
      return {
        declaredStatus: input.declaredStatus,
        derivedSubStatus,
        needsDecision,
        hasExecutionAnomaly,
        anomalySummary,
        activeWorkerCount: activeWorkers.length,
        runningWorkerCount: runningWorkers.length,
        supervisoryBucket: 'needs_decision',
        subStatus: 'decision',
        subLabel: totalPendingCount > 1 ? `待拍板 (${totalPendingCount})` : '待你拍板',
        tone: 'warn',
        rank: 5,
        priorityOrder: 1,
        requiresTriage: true,
        agingSinceAt: oldestDecision.createdAt,
        detail: oldestDecision.title,
      };
    }

    const req = oldestRequest!;
    const reqView = nativeRequestView(req.kind);
    return {
      declaredStatus: input.declaredStatus,
      derivedSubStatus,
      needsDecision,
      hasExecutionAnomaly,
      anomalySummary,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: runningWorkers.length,
      supervisoryBucket: 'needs_decision',
      subStatus: reqView.subStatus,
      subLabel: reqView.subLabel,
      tone: 'warn',
      rank: 5,
      priorityOrder: 1,
      requiresTriage: true,
      agingSinceAt: req.observedAt,
      detail: req.prompt,
    };
  }

  if (topAnomaly) {
    return {
      declaredStatus: input.declaredStatus,
      derivedSubStatus,
      needsDecision,
      hasExecutionAnomaly,
      anomalySummary,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: runningWorkers.length,
      supervisoryBucket: 'blocked',
      subStatus: topAnomaly.subStatus,
      subLabel: topAnomaly.subLabel,
      tone: topAnomaly.tone,
      rank: 4,
      priorityOrder: 2,
      requiresTriage: topAnomaly.requiresTriage,
      agingSinceAt: topAnomaly.agingSinceAt,
      detail: topAnomaly.detail,
    };
  }

  if (input.declaredStatus === 'blocked') {
    return {
      declaredStatus: 'blocked',
      derivedSubStatus: null,
      needsDecision,
      hasExecutionAnomaly,
      anomalySummary,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: runningWorkers.length,
      supervisoryBucket: 'blocked',
      subStatus: 'declared_blocked',
      subLabel: '已阻塞',
      tone: 'err',
      rank: 4,
      priorityOrder: 2,
      requiresTriage: true,
      agingSinceAt: input.statusUpdatedAt,
      detail: input.statusNote || null,
    };
  }

  if (input.declaredStatus === 'open' && derivedSubStatus === 'in_progress') {
    if (runningWorkers.length > 0) {
      return {
        declaredStatus: 'open',
        derivedSubStatus,
        needsDecision,
        hasExecutionAnomaly,
        anomalySummary,
        activeWorkerCount: activeWorkers.length,
        runningWorkerCount: runningWorkers.length,
        supervisoryBucket: 'in_progress',
        subStatus: 'running',
        subLabel: runningWorkers.length > 1 ? `推进中 · ${runningWorkers.length} 执行者` : '推进中',
        tone: 'calm',
        rank: 3,
        priorityOrder: 3,
        requiresTriage: false,
        agingSinceAt: null,
        detail: null,
      };
    }

    const slotQueuedWorker = activeWorkers.find(isWorkerWaitingForSlot);
    if (slotQueuedWorker) {
      const q = slotQueuedWorker.slotQueued;
      const detail = q
        ? formatWorkerSlotQueuedReason(q)
        : (slotQueuedWorker.reason?.trim() || '排队等待物理机槽位');
      return {
        declaredStatus: 'open',
        derivedSubStatus,
        needsDecision,
        hasExecutionAnomaly,
        anomalySummary,
        activeWorkerCount: activeWorkers.length,
        runningWorkerCount: 0,
        supervisoryBucket: 'in_progress',
        subStatus: 'slot_queued',
        subLabel: '排队等槽位',
        tone: 'calm',
        rank: 3,
        priorityOrder: 3,
        requiresTriage: false,
        agingSinceAt: q?.queuedAt ?? slotQueuedWorker.updatedAt,
        detail,
      };
    }

    const pendingStartWorker = activeWorkers.find(worker => worker.runtimeStatus === 'pending');
    if (pendingStartWorker) {
      return {
        declaredStatus: 'open',
        derivedSubStatus,
        needsDecision,
        hasExecutionAnomaly,
        anomalySummary,
        activeWorkerCount: activeWorkers.length,
        runningWorkerCount: 0,
        supervisoryBucket: 'in_progress',
        subStatus: 'starting',
        subLabel: '启动中',
        tone: 'calm',
        rank: 3,
        priorityOrder: 3,
        requiresTriage: false,
        agingSinceAt: pendingStartWorker.updatedAt,
        detail: '已委派执行者，等待首次启动运行',
      };
    }

    const reminderWorker = activeWorkers
      .filter((worker): worker is WorkerSignalSnapshot & { nextReminder: NonNullable<WorkerSignalSnapshot['nextReminder']> } => worker.nextReminder !== null)
      .sort((a, b) => a.nextReminder.dueAt - b.nextReminder.dueAt)[0];
    const clock = reminderWorker ? formatReminderClock(reminderWorker.nextReminder.dueAt) : '';
    return {
      declaredStatus: 'open',
      derivedSubStatus,
      needsDecision,
      hasExecutionAnomaly,
      anomalySummary,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: 0,
      supervisoryBucket: 'in_progress',
      subStatus: 'scheduled_wakeup',
      subLabel: clock ? `定时唤醒 ${clock}` : '定时唤醒',
      tone: 'calm',
      rank: 3,
      priorityOrder: 3,
      requiresTriage: false,
      agingSinceAt: null,
      detail: reminderWorker
        ? `${clock ? `定时 ${clock} · ` : ''}${reminderWorker.nextReminder.text.replace(/\s+/g, ' ').trim().slice(0, 120)}`
        : null,
    };
  }

  if (input.declaredStatus === 'waiting') {
    const waitingCategory = input.waitingCategory ?? null;
    const waitingSummary = input.waitingSummary?.trim() ?? '';
    const depNames = input.activeDependencies
      .map(dep => dep.title?.trim() || dep.taskId)
      .filter(Boolean);
    const detail = waitingSummary
      || input.statusNote.trim()
      || (depNames.length > 0 ? `等待前置任务：${depNames.join('、')}` : null);
    return {
      declaredStatus: 'waiting',
      derivedSubStatus: null,
      needsDecision,
      hasExecutionAnomaly,
      anomalySummary,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: runningWorkers.length,
      supervisoryBucket: 'queued_waiting',
      subStatus: 'waiting',
      subLabel: waitingCategory ? waitingCategoryLabel(waitingCategory) : '等待中',
      tone: 'calm',
      rank: 2,
      priorityOrder: 5,
      requiresTriage: false,
      agingSinceAt: input.statusUpdatedAt,
      detail,
    };
  }

  if (derivedSubStatus === 'awaiting_coordinator') {
    const relevantWorkers = activeWorkers.length > 0 ? activeWorkers : input.workers;
    const latestWorkerAt = relevantWorkers.reduce<number | null>((best, worker) => {
      const candidate = worker.completedAt ?? worker.updatedAt;
      return best === null || candidate > best ? candidate : best;
    }, null);
    return {
      declaredStatus: 'open',
      derivedSubStatus: 'awaiting_coordinator',
      needsDecision,
      hasExecutionAnomaly,
      anomalySummary,
      activeWorkerCount: activeWorkers.length,
      runningWorkerCount: 0,
      supervisoryBucket: 'queued_waiting',
      subStatus: 'awaiting_coordinator',
      subLabel: '待协调者推进',
      tone: 'calm',
      rank: 2,
      priorityOrder: 4,
      requiresTriage: false,
      agingSinceAt: latestWorkerAt ?? input.updatedAt,
      detail: activeWorkers.length > 0
        ? '在用执行者已停下，等待协调者推进或收口'
        : '全部执行者已收口，等待协调者汇总、派发下一步或关闭任务',
    };
  }

  return {
    declaredStatus: 'open',
    derivedSubStatus: 'pending_dispatch',
    needsDecision,
    hasExecutionAnomaly,
    anomalySummary,
    activeWorkerCount: activeWorkers.length,
    runningWorkerCount: 0,
    supervisoryBucket: 'queued_waiting',
    subStatus: 'pending_dispatch',
    subLabel: '待派发',
    tone: 'calm',
    rank: 2,
    priorityOrder: 5,
    requiresTriage: false,
    agingSinceAt: input.createdAt,
    detail: '已建档，尚未委派执行者，等待协调者排期派发',
  };
}
