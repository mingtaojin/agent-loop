import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  businessTaskIdSchema,
  decisionBriefSchema,
  decisionDeliverySchema,
  decisionDeliveryStateSchema,
  decisionEscalationReasonSchema,
  decisionInterruptSchema,
  decisionKindSchema,
  decisionOptionSchema,
  decisionResolutionActionSchema,
  decisionReviewStageSchema,
  decisionStatusSchema,
  decisionSubmissionSchema,
  epochMillisecondsSchema,
  idSchema,
  type CancelDecisionResult,
  type DecisionBrief,
  type DecisionDelivery,
  type DecisionInterrupt,
  type DecisionOption,
  type ResolveDecisionResult,
} from '../domain.js';
import { sanitizeSecretText } from '../security.js';
import type { ControlPlaneDatabase } from './database.js';

const decisionRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  business_task_id: z.string(),
  coordinator_id: z.string(),
  kind: decisionKindSchema,
  review_stage: decisionReviewStageSchema.nullable(),
  title: z.string(),
  summary: z.string(),
  recommendation: z.string(),
  options_json: z.string(),
  artifacts_json: z.string(),
  escalation_reason: z.string().nullable().optional(),
  brief_json: z.string().nullable().optional(),
  request_id: z.string(),
  version: z.number(),
  status: decisionStatusSchema,
  superseded_by_id: z.string().nullable(),
  resolution_action: decisionResolutionActionSchema.nullable(),
  resolution_option: z.string().nullable(),
  resolution_note: z.string().nullable(),
  resolved_channel: z.string().nullable(),
  resolved_actor: z.string().nullable(),
  resolved_ref: z.string().nullable(),
  resolved_at: z.number().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const deliveryRowSchema = z.object({
  decision_id: z.string(),
  channel: z.string(),
  target_key: z.string(),
  external_card_id: z.string().nullable(),
  external_message_id: z.string().nullable(),
  sequence: z.number(),
  state: decisionDeliveryStateSchema,
  consecutive_failures: z.number(),
  next_retry_at: z.number().nullable(),
  last_error: z.string().nullable(),
  updated_at: z.number(),
});

const createDecisionInputSchema = z.strictObject({
  id: idSchema.optional(),
  projectId: idSchema,
  businessTaskId: businessTaskIdSchema,
  coordinatorId: idSchema,
  kind: decisionKindSchema,
  reviewStage: decisionReviewStageSchema.nullable().optional(),
  title: decisionInterruptSchema.shape.title,
  summary: decisionInterruptSchema.shape.summary.optional(),
  brief: decisionBriefSchema.nullable().optional(),
  recommendation: decisionInterruptSchema.shape.recommendation,
  escalationReason: decisionEscalationReasonSchema.nullable().optional(),
  options: z.array(decisionOptionSchema).max(32).optional(),
  artifacts: decisionInterruptSchema.shape.artifacts.optional(),
  requestId: idSchema,
  replaceExisting: z.boolean().optional(),
  now: epochMillisecondsSchema.optional(),
});

export type CreateDecisionInput = z.input<typeof createDecisionInputSchema>;

export interface CreateDecisionResult {
  decision: DecisionInterrupt;
  created: boolean;
  supersededId: string | null;
}

const resolveDecisionInputSchema = decisionSubmissionSchema.extend({
  now: epochMillisecondsSchema.optional(),
});

export type ResolveDecisionInput = z.input<typeof resolveDecisionInputSchema>;

export type { CancelDecisionResult, ResolveDecisionResult };

const cancelDecisionInputSchema = z.strictObject({
  decisionId: idSchema,
  reason: z.string().max(131_072).optional(),
  actor: idSchema.optional(),
  channel: idSchema.optional(),
  expectedVersion: z.number().int().positive().optional(),
  now: epochMillisecondsSchema.optional(),
});

export type CancelDecisionInput = z.input<typeof cancelDecisionInputSchema>;

const upsertDeliveryInputSchema = z.strictObject({
  decisionId: idSchema,
  channel: idSchema,
  targetKey: idSchema,
  now: epochMillisecondsSchema.optional(),
});

const markDeliverySentInputSchema = z.strictObject({
  decisionId: idSchema,
  channel: idSchema,
  targetKey: idSchema,
  externalCardId: z.string().min(1).nullable().optional(),
  externalMessageId: z.string().min(1).nullable().optional(),
  sequence: z.number().int().nonnegative().optional(),
  now: epochMillisecondsSchema.optional(),
});

const markDeliveryClosingInputSchema = z.strictObject({
  decisionId: idSchema,
  channel: idSchema,
  targetKey: idSchema,
  now: epochMillisecondsSchema.optional(),
});

const markDeliveryClosedInputSchema = z.strictObject({
  decisionId: idSchema,
  channel: idSchema,
  targetKey: idSchema,
  sequence: z.number().int().nonnegative().optional(),
  now: epochMillisecondsSchema.optional(),
});

const recordDeliveryFailureInputSchema = z.strictObject({
  decisionId: idSchema,
  channel: idSchema,
  targetKey: idSchema,
  error: z.string().min(1),
  nextRetryAt: epochMillisecondsSchema.nullable(),
  now: epochMillisecondsSchema.optional(),
});

function decisionFingerprint(input: {
  projectId: string;
  businessTaskId: string;
  coordinatorId: string;
  kind: DecisionInterrupt['kind'];
  reviewStage: DecisionInterrupt['reviewStage'];
  title: string;
  summary: string;
  recommendation: string;
  escalationReason: string | null;
  brief: DecisionBrief | null;
  options: readonly DecisionOption[];
  artifacts: readonly string[];
}): string {
  return createHash('sha256').update(JSON.stringify({
    projectId: input.projectId,
    businessTaskId: input.businessTaskId,
    coordinatorId: input.coordinatorId,
    kind: input.kind,
    reviewStage: input.reviewStage,
    title: input.title,
    summary: input.summary,
    recommendation: input.recommendation,
    escalationReason: input.escalationReason,
    brief: input.brief,
    options: input.options,
    artifacts: input.artifacts,
  })).digest('hex');
}

function hydrateDecision(raw: unknown): DecisionInterrupt {
  const row = decisionRowSchema.parse(raw);
  return decisionInterruptSchema.parse({
    id: row.id,
    projectId: row.project_id,
    businessTaskId: row.business_task_id,
    coordinatorId: row.coordinator_id,
    kind: row.kind,
    reviewStage: row.review_stage,
    title: row.title,
    summary: row.summary,
    recommendation: row.recommendation,
    escalationReason: row.escalation_reason ?? null,
    brief: row.brief_json ? decisionBriefSchema.parse(JSON.parse(row.brief_json)) : null,
    options: z.array(decisionOptionSchema).parse(JSON.parse(row.options_json)),
    artifacts: decisionInterruptSchema.shape.artifacts.parse(JSON.parse(row.artifacts_json)),
    requestId: row.request_id,
    version: row.version,
    status: row.status,
    supersededById: row.superseded_by_id,
    resolutionAction: row.resolution_action,
    resolutionOption: row.resolution_option,
    resolutionNote: row.resolution_note,
    resolvedChannel: row.resolved_channel,
    resolvedActor: row.resolved_actor,
    resolvedRef: row.resolved_ref,
    resolvedAt: row.resolved_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function hydrateDelivery(raw: unknown): DecisionDelivery {
  const row = deliveryRowSchema.parse(raw);
  return decisionDeliverySchema.parse({
    decisionId: row.decision_id,
    channel: row.channel,
    targetKey: row.target_key,
    externalCardId: row.external_card_id,
    externalMessageId: row.external_message_id,
    sequence: row.sequence,
    state: row.state,
    consecutiveFailures: row.consecutive_failures,
    nextRetryAt: row.next_retry_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  });
}

export class DecisionRepository {
  constructor(private readonly db: ControlPlaneDatabase) {}

  private hasTables(): boolean {
    return this.db.isAvailable() && this.db.dbSchemaVersion >= 6;
  }

  private transitionActiveDeliveriesToClosing(decisionId: string, now: number): void {
    this.db.prepare(`
      UPDATE decision_deliveries
      SET state = 'closing',
          next_retry_at = NULL,
          updated_at = ?
      WHERE decision_id = ?
        AND state IN ('pending', 'sent', 'failed')
    `).run(now, decisionId);
  }

  private getDelivery(decisionId: string, channel: string, targetKey: string): DecisionDelivery | null {
    if (!this.hasTables()) return null;
    const raw = this.db.prepare(
      'SELECT * FROM decision_deliveries WHERE decision_id = ? AND channel = ? AND target_key = ?',
    ).get(decisionId, channel, targetKey);
    return raw ? hydrateDelivery(raw) : null;
  }

  createDecision(input: CreateDecisionInput): CreateDecisionResult {
    const parsed = createDecisionInputSchema.parse(input);
    const options = parsed.options ?? [];
    const artifacts = parsed.artifacts ?? [];
    const reviewStage = parsed.reviewStage ?? null;
    const brief = parsed.brief ?? null;
    const escalationReason = parsed.escalationReason ?? null;
    const summary = parsed.summary?.trim().length
      ? parsed.summary
      : (brief?.headline ?? brief?.situation?.observedPhenomenon);
    if (!summary || summary.trim().length === 0) {
      throw new Error('Decision requires either brief or a non-blank summary');
    }
    if (brief?.recommendedOptionId !== undefined && !options.some(option => option.id === brief.recommendedOptionId)) {
      throw new Error(`Decision brief recommendedOptionId "${brief.recommendedOptionId}" does not match any supplied option`);
    }
    const now = parsed.now ?? Date.now();
    const incomingHash = decisionFingerprint({
      projectId: parsed.projectId,
      businessTaskId: parsed.businessTaskId,
      coordinatorId: parsed.coordinatorId,
      kind: parsed.kind,
      reviewStage,
      title: parsed.title,
      summary,
      recommendation: parsed.recommendation,
      escalationReason,
      brief,
      options,
      artifacts,
    });

    return this.db.transaction(() => {
      const replayRaw = this.db.prepare(
        'SELECT * FROM decision_interrupts WHERE project_id = ? AND coordinator_id = ? AND request_id = ?',
      ).get(parsed.projectId, parsed.coordinatorId, parsed.requestId);
      if (replayRaw) {
        const existing = hydrateDecision(replayRaw);
        const existingHash = decisionFingerprint(existing);
        if (existingHash !== incomingHash) {
          throw new Error('Decision request ID already exists with different content');
        }
        const priorRow = this.db.prepare(
          'SELECT id FROM decision_interrupts WHERE superseded_by_id = ?',
        ).get(existing.id) as { id: string } | undefined;
        return { decision: existing, created: false, supersededId: priorRow?.id ?? null };
      }

      const openRaw = this.db.prepare(
        "SELECT * FROM decision_interrupts WHERE business_task_id = ? AND status = 'open'",
      ).get(parsed.businessTaskId);
      const existingOpen = openRaw ? hydrateDecision(openRaw) : null;

      if (existingOpen && !parsed.replaceExisting) {
        throw new Error(`Business task ${parsed.businessTaskId} already has an open decision interrupt (${existingOpen.id})`);
      }

      if (existingOpen) {
        // Release the partial unique index slot first; link superseded_by_id after inserting the replacement row.
        this.db.prepare(
          "UPDATE decision_interrupts SET status = 'superseded', updated_at = ? WHERE id = ? AND status = 'open'",
        ).run(now, existingOpen.id);
      }

      const id = parsed.id
        ?? `decision:${createHash('sha256').update(JSON.stringify([parsed.projectId, parsed.coordinatorId, parsed.requestId])).digest('hex').slice(0, 32)}`;

      this.db.prepare(`
        INSERT INTO decision_interrupts (
          id, project_id, business_task_id, coordinator_id, kind, review_stage,
          title, summary, recommendation, options_json, artifacts_json,
          escalation_reason, brief_json,
          request_id, version, status, superseded_by_id,
          resolution_action, resolution_option, resolution_note,
          resolved_channel, resolved_actor, resolved_ref, resolved_at,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)
      `).run(
        id,
        parsed.projectId,
        parsed.businessTaskId,
        parsed.coordinatorId,
        parsed.kind,
        reviewStage,
        parsed.title,
        summary,
        parsed.recommendation,
        JSON.stringify(options),
        JSON.stringify(artifacts),
        escalationReason,
        brief ? JSON.stringify(brief) : null,
        parsed.requestId,
        now,
        now,
      );

      if (existingOpen) {
        this.db.prepare(
          'UPDATE decision_interrupts SET superseded_by_id = ? WHERE id = ?',
        ).run(id, existingOpen.id);
        this.transitionActiveDeliveriesToClosing(existingOpen.id, now);
      }

      const created = this.getById(id);
      if (!created) throw new Error(`Inserted decision interrupt ${id} could not be reloaded`);
      return { decision: created, created: true, supersededId: existingOpen?.id ?? null };
    });
  }

  getById(id: string): DecisionInterrupt | null {
    if (!this.hasTables()) return null;
    const parsedId = idSchema.parse(id);
    const raw = this.db.prepare('SELECT * FROM decision_interrupts WHERE id = ?').get(parsedId);
    return raw ? hydrateDecision(raw) : null;
  }

  getOpenForBusinessTask(businessTaskId: string): DecisionInterrupt | null {
    if (!this.hasTables()) return null;
    const parsedId = businessTaskIdSchema.parse(businessTaskId);
    const raw = this.db.prepare(
      "SELECT * FROM decision_interrupts WHERE business_task_id = ? AND status = 'open'",
    ).get(parsedId);
    return raw ? hydrateDecision(raw) : null;
  }

  listOpen(projectId?: string): DecisionInterrupt[] {
    if (!this.hasTables()) return [];
    if (projectId !== undefined) {
      const parsedProjectId = idSchema.parse(projectId);
      return this.db.prepare(
        "SELECT * FROM decision_interrupts WHERE project_id = ? AND status = 'open' ORDER BY created_at ASC, id ASC",
      ).all(parsedProjectId).map(hydrateDecision);
    }
    return this.db.prepare(
      "SELECT * FROM decision_interrupts WHERE status = 'open' ORDER BY created_at ASC, id ASC",
    ).all().map(hydrateDecision);
  }

  listByBusinessTask(businessTaskId: string): DecisionInterrupt[] {
    if (!this.hasTables()) return [];
    const parsedId = businessTaskIdSchema.parse(businessTaskId);
    return this.db.prepare(
      'SELECT * FROM decision_interrupts WHERE business_task_id = ? ORDER BY created_at ASC, id ASC',
    ).all(parsedId).map(hydrateDecision);
  }

  listRecent(projectId?: string, limit = 50): DecisionInterrupt[] {
    if (!this.hasTables()) return [];
    const bounded = Math.max(1, Math.min(Math.trunc(limit), 500));
    if (projectId !== undefined) {
      const parsedProjectId = idSchema.parse(projectId);
      return this.db.prepare(
        'SELECT * FROM decision_interrupts WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT ?',
      ).all(parsedProjectId, bounded).map(hydrateDecision);
    }
    return this.db.prepare(
      'SELECT * FROM decision_interrupts ORDER BY updated_at DESC, created_at DESC, id ASC LIMIT ?',
    ).all(bounded).map(hydrateDecision);
  }

  hasOpenDecision(businessTaskId: string): boolean {
    if (!this.hasTables()) return false;
    const parsedId = businessTaskIdSchema.parse(businessTaskId);
    return this.db.prepare(
      "SELECT 1 FROM decision_interrupts WHERE business_task_id = ? AND status = 'open' LIMIT 1",
    ).get(parsedId) !== undefined;
  }

  resolveDecision(input: ResolveDecisionInput): ResolveDecisionResult {
    const parsed = resolveDecisionInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    return this.db.transaction(() => {
      const result = this.db.prepare(`
        UPDATE decision_interrupts
        SET status = 'resolved',
            version = version + 1,
            resolution_action = ?,
            resolution_option = ?,
            resolution_note = ?,
            resolved_channel = ?,
            resolved_actor = ?,
            resolved_ref = ?,
            resolved_at = ?,
            updated_at = ?
        WHERE id = ? AND version = ? AND status = 'open'
      `).run(
        parsed.action,
        parsed.optionId ?? null,
        parsed.note ?? null,
        parsed.channel,
        parsed.actorIdentity,
        parsed.channelRef ?? null,
        now,
        now,
        parsed.decisionId,
        parsed.expectedVersion,
      );

      if (result.changes === 1) {
        this.transitionActiveDeliveriesToClosing(parsed.decisionId, now);
        const updated = this.getById(parsed.decisionId);
        if (!updated) throw new Error(`Resolved decision interrupt ${parsed.decisionId} missing`);
        return { outcome: 'resolved', decision: updated };
      }

      const current = this.getById(parsed.decisionId);
      if (!current) return { outcome: 'not_found', current: null };
      if (current.status !== 'open') return { outcome: 'already_resolved', current };
      return { outcome: 'stale_version', current };
    });
  }

  cancelDecision(input: CancelDecisionInput): CancelDecisionResult {
    const parsed = cancelDecisionInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    return this.db.transaction(() => {
      const sql = parsed.expectedVersion !== undefined
        ? `
          UPDATE decision_interrupts
          SET status = 'cancelled',
              version = version + 1,
              resolution_note = COALESCE(?, resolution_note),
              resolved_channel = COALESCE(?, resolved_channel),
              resolved_actor = COALESCE(?, resolved_actor),
              resolved_at = ?,
              updated_at = ?
          WHERE id = ? AND version = ? AND status = 'open'
        `
        : `
          UPDATE decision_interrupts
          SET status = 'cancelled',
              version = version + 1,
              resolution_note = COALESCE(?, resolution_note),
              resolved_channel = COALESCE(?, resolved_channel),
              resolved_actor = COALESCE(?, resolved_actor),
              resolved_at = ?,
              updated_at = ?
          WHERE id = ? AND status = 'open'
        `;
      const params: Array<string | number | null> = [
        parsed.reason ?? null,
        parsed.channel ?? null,
        parsed.actor ?? null,
        now,
        now,
        parsed.decisionId,
      ];
      if (parsed.expectedVersion !== undefined) {
        params.push(parsed.expectedVersion);
      }
      const result = this.db.prepare(sql).run(...params);

      if (result.changes === 1) {
        this.transitionActiveDeliveriesToClosing(parsed.decisionId, now);
        const updated = this.getById(parsed.decisionId);
        if (!updated) throw new Error(`Cancelled decision interrupt ${parsed.decisionId} missing`);
        return { outcome: 'cancelled', decision: updated };
      }

      const current = this.getById(parsed.decisionId);
      if (!current) return { outcome: 'not_found', current: null };
      if (current.status !== 'open') return { outcome: 'already_resolved', current };
      return { outcome: 'stale_version', current };
    });
  }

  upsertPendingDelivery(input: z.input<typeof upsertDeliveryInputSchema>): DecisionDelivery {
    const parsed = upsertDeliveryInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    this.db.prepare(`
      INSERT INTO decision_deliveries (
        decision_id, channel, target_key, external_card_id, external_message_id,
        sequence, state, consecutive_failures, next_retry_at, last_error, updated_at
      ) VALUES (?, ?, ?, NULL, NULL, 0, 'pending', 0, NULL, NULL, ?)
      ON CONFLICT(decision_id, channel, target_key) DO NOTHING
    `).run(parsed.decisionId, parsed.channel, parsed.targetKey, now);
    const delivery = this.getDelivery(parsed.decisionId, parsed.channel, parsed.targetKey);
    if (!delivery) throw new Error(`Decision delivery ${parsed.decisionId}/${parsed.channel}/${parsed.targetKey} missing`);
    return delivery;
  }

  markDeliverySent(input: z.input<typeof markDeliverySentInputSchema>): DecisionDelivery | null {
    const parsed = markDeliverySentInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    const seq = parsed.sequence ?? null;
    this.db.prepare(`
      UPDATE decision_deliveries
      SET external_card_id = COALESCE(?, external_card_id),
          external_message_id = COALESCE(?, external_message_id),
          sequence = CASE WHEN ? IS NOT NULL THEN ? ELSE sequence END,
          state = CASE WHEN state IN ('pending', 'failed') THEN 'sent' ELSE state END,
          consecutive_failures = 0,
          next_retry_at = NULL,
          last_error = NULL,
          updated_at = ?
      WHERE decision_id = ? AND channel = ? AND target_key = ?
    `).run(
      parsed.externalCardId ?? null,
      parsed.externalMessageId ?? null,
      seq,
      seq,
      now,
      parsed.decisionId,
      parsed.channel,
      parsed.targetKey,
    );
    return this.getDelivery(parsed.decisionId, parsed.channel, parsed.targetKey);
  }

  markDeliveryClosing(input: z.input<typeof markDeliveryClosingInputSchema>): DecisionDelivery | null {
    const parsed = markDeliveryClosingInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    this.db.prepare(`
      UPDATE decision_deliveries
      SET state = 'closing',
          next_retry_at = NULL,
          updated_at = ?
      WHERE decision_id = ? AND channel = ? AND target_key = ? AND state != 'closed'
    `).run(now, parsed.decisionId, parsed.channel, parsed.targetKey);
    return this.getDelivery(parsed.decisionId, parsed.channel, parsed.targetKey);
  }

  markDeliveryClosed(input: z.input<typeof markDeliveryClosedInputSchema>): DecisionDelivery | null {
    const parsed = markDeliveryClosedInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    const seq = parsed.sequence ?? null;
    this.db.prepare(`
      UPDATE decision_deliveries
      SET state = 'closed',
          sequence = CASE WHEN ? IS NOT NULL THEN ? ELSE sequence END,
          consecutive_failures = 0,
          next_retry_at = NULL,
          last_error = NULL,
          updated_at = ?
      WHERE decision_id = ? AND channel = ? AND target_key = ?
    `).run(seq, seq, now, parsed.decisionId, parsed.channel, parsed.targetKey);
    return this.getDelivery(parsed.decisionId, parsed.channel, parsed.targetKey);
  }

  recordDeliveryFailure(input: z.input<typeof recordDeliveryFailureInputSchema>): DecisionDelivery | null {
    const parsed = recordDeliveryFailureInputSchema.parse(input);
    const now = parsed.now ?? Date.now();
    const sanitizedError = sanitizeSecretText(parsed.error);
    this.db.prepare(`
      UPDATE decision_deliveries
      SET state = CASE WHEN state IN ('closing', 'closed') THEN state ELSE 'failed' END,
          consecutive_failures = consecutive_failures + 1,
          next_retry_at = ?,
          last_error = ?,
          updated_at = ?
      WHERE decision_id = ? AND channel = ? AND target_key = ?
    `).run(parsed.nextRetryAt, sanitizedError, now, parsed.decisionId, parsed.channel, parsed.targetKey);
    return this.getDelivery(parsed.decisionId, parsed.channel, parsed.targetKey);
  }

  listDeliveries(decisionId: string): DecisionDelivery[] {
    if (!this.hasTables()) return [];
    const parsedId = idSchema.parse(decisionId);
    return this.db.prepare(
      'SELECT * FROM decision_deliveries WHERE decision_id = ? ORDER BY channel ASC, target_key ASC',
    ).all(parsedId).map(hydrateDelivery);
  }

  listActionableDeliveries(channel: string, now = Date.now()): DecisionDelivery[] {
    if (!this.hasTables()) return [];
    const parsedChannel = idSchema.parse(channel);
    const parsedNow = epochMillisecondsSchema.parse(now);
    return this.db.prepare(`
      SELECT d.*
      FROM decision_deliveries d
      JOIN decision_interrupts i ON i.id = d.decision_id
      WHERE d.channel = ?
        AND (d.next_retry_at IS NULL OR d.next_retry_at <= ?)
        AND (
          d.state = 'closing'
          OR (d.state IN ('pending', 'failed') AND i.status = 'open')
        )
      ORDER BY d.updated_at ASC, d.decision_id ASC, d.target_key ASC
    `).all(parsedChannel, parsedNow).map(hydrateDelivery);
  }
}
