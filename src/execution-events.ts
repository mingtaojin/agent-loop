import { z } from 'zod';

export const PLAN_EVENT_ITEM_ID = 'plan';
export const MAX_PLAN_STEPS = 40;
export const MAX_PLAN_STEP_TITLE_LENGTH = 240;
export const MAX_PLAN_EXPLANATION_LENGTH = 500;

export const planStepStatusSchema = z.enum(['pending', 'in_progress', 'done', 'skipped', 'failed']);
export type PlanStepStatus = z.infer<typeof planStepStatusSchema>;

export const executionPlanStepSchema = z.strictObject({
  title: z.string().min(1).max(MAX_PLAN_STEP_TITLE_LENGTH),
  status: planStepStatusSchema,
  startedAt: z.number().int().nullable().default(null),
  updatedAt: z.number().int().nullable().default(null),
});
export type ExecutionPlanStep = z.infer<typeof executionPlanStepSchema>;

export const storedExecutionPlanSchema = z.strictObject({
  v: z.literal(1),
  explanation: z.string().max(MAX_PLAN_EXPLANATION_LENGTH).nullable().default(null),
  steps: z.array(executionPlanStepSchema).min(1).max(MAX_PLAN_STEPS),
  totalCount: z.number().int().positive(),
  completedCount: z.number().int().nonnegative(),
  inProgressCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  currentStepIndex: z.number().int().nonnegative().nullable(),
  currentStepTitle: z.string().nullable(),
  currentStepStartedAt: z.number().int().nullable(),
  updatedAt: z.number().int(),
});
export type StoredExecutionPlan = z.infer<typeof storedExecutionPlanSchema>;

export const executionEventSchema = z.object({
  threadId: z.string(), turnId: z.string().nullable(), itemId: z.string().nullable(),
  kind: z.enum(['agent_start', 'agent_delta', 'agent_message', 'tool_start', 'tool_output', 'tool_end', 'turn_start', 'turn_end', 'turn_status', 'plan_update', 'error']),
  label: z.string(), text: z.string(), createdAt: z.number(), isFinalAnswer: z.boolean().optional(),
});
export type ExecutionEvent = z.infer<typeof executionEventSchema>;
export type VisibleExecution = Omit<ExecutionEvent, 'createdAt'> & { key: string; seq: number; taskId: string; createdAt: number | null };
export type ExecutionHistory = Omit<VisibleExecution, 'taskId' | 'seq'>[];
export const executionTextLimit = 32_768;

export const summaryExecutionEventKinds = ['agent_message', 'error'] as const;
export function isSummaryExecutionEvent(event: Pick<ExecutionEvent, 'kind' | 'text'>): boolean {
  return (event.kind === 'agent_message' || event.kind === 'error') && event.text.trim().length > 0;
}

export function boundedExecutionText(text: string): string {
  if (text.length <= executionTextLimit) return text;
  let end = executionTextLimit;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}\n…`;
}

export function executionKey(event: Pick<ExecutionEvent, 'threadId' | 'turnId' | 'itemId' | 'kind'>): string {
  const category = event.kind.startsWith('agent_') ? 'agent' : event.kind.startsWith('tool_') ? 'tool' : event.kind.startsWith('turn_') ? 'turn' : event.kind;
  return JSON.stringify([event.threadId, event.turnId, event.itemId, category]);
}

const NON_WHITESPACE_CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g;

function normalizeBoundedPlanText(raw: string, maxLength: number): string {
  const normalized = raw
    .replace(NON_WHITESPACE_CONTROL_CHARS, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= maxLength) return normalized;
  let end = maxLength - 1;
  if (end <= 0) return '…'.slice(0, maxLength);
  const last = normalized.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${normalized.slice(0, end).trimEnd()}…`;
}

function selectBoundedPlanWindow<T extends { status: PlanStepStatus }>(steps: readonly T[]): T[] {
  if (steps.length <= MAX_PLAN_STEPS) return [...steps];
  let anchorIndex = steps.findIndex(step => step.status === 'in_progress');
  if (anchorIndex === -1) {
    anchorIndex = steps.findIndex(step => step.status === 'failed' || step.status === 'pending');
  }
  if (anchorIndex === -1 || anchorIndex < MAX_PLAN_STEPS) {
    return steps.slice(0, MAX_PLAN_STEPS);
  }
  const preferredOffset = Math.floor(MAX_PLAN_STEPS * 0.75);
  const start = Math.min(steps.length - MAX_PLAN_STEPS, Math.max(0, anchorIndex - preferredOffset));
  return steps.slice(start, start + MAX_PLAN_STEPS);
}

export function normalizePlanStepStatus(raw: unknown): PlanStepStatus {
  if (typeof raw !== 'string') return 'pending';
  switch (raw.trim().toLowerCase()) {
    case 'in_progress':
    case 'inprogress':
    case 'in-progress':
    case 'running':
    case 'active':
    case 'working':
      return 'in_progress';
    case 'done':
    case 'completed':
    case 'complete':
    case 'finished':
    case 'success':
    case 'succeeded':
      return 'done';
    case 'skipped':
    case 'skip':
    case 'cancelled':
    case 'canceled':
    case 'omitted':
      return 'skipped';
    case 'failed':
    case 'fail':
    case 'error':
    case 'errored':
    case 'blocked':
      return 'failed';
    default:
      return 'pending';
  }
}

export function normalizeRawPlanSteps(rawSteps: unknown): Array<{ title: string; status: PlanStepStatus }> | null {
  if (!Array.isArray(rawSteps)) return null;
  const steps: Array<{ title: string; status: PlanStepStatus }> = [];
  const scanLimit = Math.min(rawSteps.length, 2_000);
  for (let index = 0; index < scanLimit; index++) {
    const entry = rawSteps[index];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawTitle = [record.title, record.step, record.content, record.text, record.description]
      .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
    if (!rawTitle) continue;
    const title = normalizeBoundedPlanText(rawTitle, MAX_PLAN_STEP_TITLE_LENGTH);
    if (!title) continue;
    const status = normalizePlanStepStatus(record.status !== undefined ? record.status : record.state);
    steps.push({ title, status });
  }
  if (steps.length === 0) return null;
  return selectBoundedPlanWindow(steps);
}

export function buildStoredExecutionPlan(
  input: {
    steps: ReadonlyArray<{ title: string; status: PlanStepStatus }>;
    explanation?: string | null;
    updatedAt: number;
  },
  previous?: StoredExecutionPlan | null,
): StoredExecutionPlan {
  const updatedAt = Number.isFinite(input.updatedAt) ? Math.trunc(input.updatedAt) : Date.now();
  const normalizedSteps = selectBoundedPlanWindow(
    input.steps
      .map(step => ({
        title: normalizeBoundedPlanText(step.title, MAX_PLAN_STEP_TITLE_LENGTH),
        status: step.status,
      }))
      .filter(step => step.title.length > 0),
  );

  const prevSteps = previous?.steps ?? [];
  const matchedPrev: Array<ExecutionPlanStep | null> = new Array(normalizedSteps.length).fill(null);
  const usedPrevIndices = new Set<number>();

  for (let index = 0; index < normalizedSteps.length; index++) {
    const prev = prevSteps[index];
    if (prev && prev.title === normalizedSteps[index]!.title) {
      matchedPrev[index] = prev;
      usedPrevIndices.add(index);
    }
  }

  for (let index = 0; index < normalizedSteps.length; index++) {
    if (matchedPrev[index] !== null) continue;
    const title = normalizedSteps[index]!.title;
    for (let prevIndex = 0; prevIndex < prevSteps.length; prevIndex++) {
      if (usedPrevIndices.has(prevIndex)) continue;
      if (prevSteps[prevIndex]!.title === title) {
        matchedPrev[index] = prevSteps[prevIndex]!;
        usedPrevIndices.add(prevIndex);
        break;
      }
    }
  }

  let completedCount = 0;
  let inProgressCount = 0;
  let pendingCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let currentStepIndex: number | null = null;

  const steps: ExecutionPlanStep[] = normalizedSteps.map((step, index) => {
    const prev = matchedPrev[index];
    const prevStartedAt = prev && typeof prev.startedAt === 'number' && Number.isFinite(prev.startedAt)
      ? Math.trunc(prev.startedAt)
      : null;
    const prevUpdatedAt = prev && typeof prev.updatedAt === 'number' && Number.isFinite(prev.updatedAt)
      ? Math.trunc(prev.updatedAt)
      : null;

    const startedAt = step.status === 'in_progress'
      ? (prev && prev.status === 'in_progress' && prevStartedAt !== null ? prevStartedAt : updatedAt)
      : prevStartedAt;
    const stepUpdatedAt = prev && prev.status === step.status && prevUpdatedAt !== null
      ? prevUpdatedAt
      : updatedAt;

    switch (step.status) {
      case 'done': completedCount += 1; break;
      case 'in_progress':
        inProgressCount += 1;
        if (currentStepIndex === null) currentStepIndex = index;
        break;
      case 'pending': pendingCount += 1; break;
      case 'skipped': skippedCount += 1; break;
      case 'failed': failedCount += 1; break;
    }

    return {
      title: step.title,
      status: step.status,
      startedAt,
      updatedAt: stepUpdatedAt,
    };
  });

  const explanation = typeof input.explanation === 'string'
    ? (normalizeBoundedPlanText(input.explanation, MAX_PLAN_EXPLANATION_LENGTH) || null)
    : null;
  const buildCandidate = (nextSteps: ExecutionPlanStep[], nextExplanation: string | null): StoredExecutionPlan => {
    const active = currentStepIndex !== null ? nextSteps[currentStepIndex]! : null;
    return storedExecutionPlanSchema.parse({
      v: 1,
      explanation: nextExplanation,
      steps: nextSteps,
      totalCount: nextSteps.length,
      completedCount,
      inProgressCount,
      pendingCount,
      skippedCount,
      failedCount,
      currentStepIndex,
      currentStepTitle: active ? active.title : null,
      currentStepStartedAt: active ? (active.startedAt ?? updatedAt) : null,
      updatedAt,
    });
  };

  let candidate = buildCandidate(steps, explanation);
  if (JSON.stringify(candidate).length > executionTextLimit) {
    let trimmedExplanation: string | null = explanation ? normalizeBoundedPlanText(explanation, 120) : null;
    let titleBudget = MAX_PLAN_STEP_TITLE_LENGTH;
    while (JSON.stringify(candidate).length > executionTextLimit && titleBudget > 32) {
      titleBudget = Math.max(32, Math.floor(titleBudget * 0.75));
      if (titleBudget <= 120) trimmedExplanation = null;
      const tightened = steps.map(step => ({
        ...step,
        title: normalizeBoundedPlanText(step.title, titleBudget),
      }));
      candidate = buildCandidate(tightened, trimmedExplanation);
    }
  }
  return candidate;
}

export function mergeStoredExecutionPlan(
  previous: StoredExecutionPlan | null,
  incoming: StoredExecutionPlan,
): StoredExecutionPlan {
  return buildStoredExecutionPlan(
    {
      steps: incoming.steps,
      explanation: incoming.explanation ?? null,
      updatedAt: incoming.updatedAt,
    },
    previous,
  );
}

export function sameExecutionPlanSteps(a: StoredExecutionPlan, b: StoredExecutionPlan): boolean {
  if ((a.explanation ?? null) !== (b.explanation ?? null)) return false;
  if (a.steps.length !== b.steps.length) return false;
  for (let index = 0; index < a.steps.length; index++) {
    if (a.steps[index]!.title !== b.steps[index]!.title || a.steps[index]!.status !== b.steps[index]!.status) {
      return false;
    }
  }
  return true;
}

export function serializeExecutionPlan(plan: StoredExecutionPlan): string {
  return JSON.stringify(plan);
}

export function parseStoredExecutionPlan(raw: string): StoredExecutionPlan | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = storedExecutionPlanSchema.safeParse(parsed);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

export function planEventLabel(plan: Pick<StoredExecutionPlan, 'completedCount' | 'totalCount'>): string {
  return `任务步骤 · ${plan.completedCount}/${plan.totalCount}`;
}

export function createPlanUpdateEvent(input: {
  threadId: string;
  turnId: string | null;
  steps: unknown;
  explanation?: unknown;
  createdAt?: number;
  previous?: StoredExecutionPlan | null;
}): ExecutionEvent | null {
  const normalizedSteps = normalizeRawPlanSteps(input.steps);
  if (!normalizedSteps) return null;
  const createdAt = typeof input.createdAt === 'number' && Number.isFinite(input.createdAt)
    ? Math.trunc(input.createdAt)
    : Date.now();
  const explanation = typeof input.explanation === 'string' ? input.explanation : null;
  const plan = buildStoredExecutionPlan(
    {
      steps: normalizedSteps,
      explanation,
      updatedAt: createdAt,
    },
    input.previous,
  );
  return {
    threadId: input.threadId,
    turnId: input.turnId,
    itemId: PLAN_EVENT_ITEM_ID,
    kind: 'plan_update',
    label: planEventLabel(plan),
    text: serializeExecutionPlan(plan),
    createdAt,
  };
}
