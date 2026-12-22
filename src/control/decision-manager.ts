import {
  DEFAULT_TRUST_POLICY,
  businessTaskIdSchema,
  decisionBriefSchema,
  decisionEscalationReasonSchema,
  decisionSubmissionSchema,
  errorMessage,
  idSchema,
  trustLevelSchema,
  type BusinessTask,
  type BusinessTaskId,
  type CancelDecisionResult,
  type DecisionBrief,
  type DecisionDelivery,
  type DecisionInterrupt,
  type DecisionKind,
  type DecisionOption,
  type DecisionReviewStage,
  type DecisionSubmission,
  type InputProvenance,
  type ResolveDecisionResult,
  type TrustPolicy,
} from '../domain.js';
import { FeishuRateLimitError, type DecisionChannelAdapter, type UpdateTrustCommandInput } from '../ports.js';
import { sanitizeSecretText } from '../security.js';
import type { ControlPlaneStore, CreateDecisionResult } from '../storage/index.js';
import { KeyedLaneQueue, type ActorWakeup, type RuntimeLifecycle } from './lanes.js';

const BACKOFF_STEPS_MS = [5_000, 15_000, 45_000, 120_000] as const;
const MIN_AUTO_ESCALATION_REASON_CHARS = 6;

function computeBackoffMs(consecutiveFailures: number): number {
  const idx = Math.min(Math.max(0, consecutiveFailures - 1), BACKOFF_STEPS_MS.length - 1);
  return BACKOFF_STEPS_MS[idx]!;
}

function nextRetryDelayMs(error: unknown, nextFailures: number): number {
  if (error instanceof FeishuRateLimitError && error.retryAfterMs !== null) {
    return Math.max(0, error.retryAfterMs);
  }
  return computeBackoffMs(nextFailures);
}

function formatDecisionResolutionText(decision: DecisionInterrupt): string {
  const optionTitle = decision.resolutionOption
    ? decision.options.find(option => option.id === decision.resolutionOption)?.title
    : undefined;
  const lines = [
    `Decision resolved (${decision.kind}${decision.reviewStage ? `:${decision.reviewStage}` : ''}).`,
    `businessTaskId: ${decision.businessTaskId}`,
    `decisionId: ${decision.id}`,
    `version: ${decision.version}`,
    `title: ${decision.title}`,
    `action: ${decision.resolutionAction}`,
    ...(decision.resolutionOption
      ? [`option: ${decision.resolutionOption}${optionTitle ? ` (${optionTitle})` : ''}`]
      : []),
    ...(decision.resolutionNote ? [`note: ${decision.resolutionNote}`] : []),
    `channel: ${decision.resolvedChannel}`,
    `actor: ${decision.resolvedActor}`,
  ];
  return lines.join('\n');
}

export interface RequestDecisionInput {
  projectId: string;
  businessTaskId?: BusinessTaskId;
  ensureBusinessTask?: () => BusinessTask;
  coordinatorId: string;
  kind: DecisionKind;
  reviewStage?: DecisionReviewStage | null;
  title: string;
  summary?: string;
  brief?: DecisionBrief | null;
  recommendation: string;
  options?: DecisionOption[];
  artifacts?: string[];
  requestId: string;
  replaceExisting?: boolean;
  escalationReason?: string | null;
  now?: number;
}

export interface CancelDecisionCommandInput {
  projectId: string;
  decisionId: string;
  reason: string;
  actor: string;
  channel?: string;
  expectedVersion?: number;
  now?: number;
}

export interface DecisionManagerDependencies {
  readonly store: ControlPlaneStore;
  readonly wakeup: ActorWakeup;
  readonly lifecycle: RuntimeLifecycle;
  readonly trustPolicy?: (projectId: string) => TrustPolicy | null | undefined;
  readonly statusSurface?: {
    schedule(projectId?: string, options?: { urgent?: boolean }): void;
  };
  readonly publishControlEvent?: (event: {
    kind: 'decision_updated' | 'trust_updated';
    projectId: string;
    businessTaskId?: string;
    decisionId?: string;
  }) => void;
  readonly reportProblem: (scope: string, error: unknown) => void;
  readonly now?: () => number;
}

export class DecisionManager {
  private readonly decisionLanes = new KeyedLaneQueue();
  private readonly adapters = new Map<string, DecisionChannelAdapter>();
  private readonly nowFn: () => number;
  private closed = false;

  constructor(private readonly deps: DecisionManagerDependencies) {
    this.nowFn = deps.now ?? (() => Date.now());
  }

  private get store(): ControlPlaneStore {
    return this.deps.store;
  }

  private isStopping(): boolean {
    return this.closed || this.deps.lifecycle.isStopping();
  }

  private assertOpen(): void {
    if (this.isStopping()) throw new Error('Agent Loop is closing');
  }

  private wakeActor(actorId: string): void {
    if (this.isStopping()) return;
    if (this.deps.lifecycle.isRunning() || !this.deps.lifecycle.isStarted()) {
      void this.deps.wakeup.advance(actorId).catch(error => this.deps.reportProblem(actorId, error));
    }
  }

  private triggerSyncDecision(decisionId: string): void {
    if (this.isStopping()) return;
    void this.syncDecision(decisionId).catch(error => this.deps.reportProblem(`decision-sync:${decisionId}`, error));
  }

  registerChannel(adapter: DecisionChannelAdapter): void {
    const channel = idSchema.parse(adapter.channel);
    this.adapters.set(channel, adapter);
  }

  async requestDecision(input: RequestDecisionInput): Promise<CreateDecisionResult> {
    this.assertOpen();
    const explicitBusinessTaskId = input.businessTaskId !== undefined
      ? businessTaskIdSchema.parse(input.businessTaskId)
      : null;
    if (!explicitBusinessTaskId && !input.ensureBusinessTask) {
      throw new Error('Business task source or ID is required');
    }
    const now = input.now ?? this.nowFn();
    const policy = this.deps.trustPolicy?.(input.projectId) ?? DEFAULT_TRUST_POLICY;
    const rawEscalationReason = input.escalationReason?.trim() ?? '';
    const escalationReason = rawEscalationReason.length > 0
      ? decisionEscalationReasonSchema.parse(rawEscalationReason)
      : null;
    const brief = input.brief !== undefined && input.brief !== null
      ? decisionBriefSchema.parse(input.brief)
      : null;
    const summary = input.summary?.trim().length
      ? input.summary
      : (brief?.headline ?? brief?.situation?.observedPhenomenon);
    if (!summary) {
      throw new Error('Decision requires either brief or a non-blank summary');
    }
    if (brief?.category === 'product_rule_conflict') {
      if (!brief.situation || !brief.contrastiveRootCause || !brief.ibis) {
        throw new Error('Decision with category "product_rule_conflict" requires brief.situation, brief.contrastiveRootCause, and brief.ibis');
      }
      if (brief.ibis.positions.length < 2) {
        throw new Error('Decision with category "product_rule_conflict" requires brief.ibis.positions to include at least 2 competing positions');
      }
      const options = input.options ?? [];
      if (options.length < 2) {
        throw new Error('Decision with category "product_rule_conflict" requires at least 2 options');
      }
      for (const option of options) {
        if (!option.businessConsequence?.trim() || !option.engineeringConsequence?.trim()) {
          throw new Error(`Decision with category "product_rule_conflict" requires businessConsequence and engineeringConsequence on every option ("${option.id}")`);
        }
      }
    }
    if (brief?.recommendedOptionId !== undefined) {
      const hasMatchingOption = (input.options ?? []).some(option => option.id === brief.recommendedOptionId);
      if (!hasMatchingOption) {
        throw new Error(`Decision brief recommendedOptionId "${brief.recommendedOptionId}" does not match any supplied option`);
      }
    }
    const created = this.store.transaction(() => {
      const routing = this.store.projects.routing(input.projectId);
      if (!routing || routing.coordinatorTaskId !== input.coordinatorId) {
        throw new Error('Only the project coordinator can request a decision');
      }
      const task = input.ensureBusinessTask
        ? input.ensureBusinessTask()
        : this.store.projects.getBusinessTask(input.projectId, explicitBusinessTaskId!);
      if (task.lifecycle.kind !== 'active') {
        throw new Error('Business task is historical; reopen it before requesting a decision');
      }
      if (task.trustLevel === 'auto' && input.kind === 'review') {
        const isMerge = input.reviewStage === 'merge';
        const requiresEscalation = !isMerge || !policy.autoMergeReview;
        if (requiresEscalation && rawEscalationReason.length < MIN_AUTO_ESCALATION_REASON_CHARS) {
          throw new Error(
            isMerge
              ? 'Business task is on trustLevel=auto with autoMergeReview=false; routine merge reviews are skipped. Once verified with no unresolved risk, finish delivery directly and post a concise notice. Only retry with a concrete escalationReason when human judgment or approval is strictly required.'
              : 'Business task is on trustLevel=auto; routine plan/stage reviews are skipped. Proceed directly with the recommended safe approach (even when multiple valid technical options exist), or retry with a concrete escalationReason explaining why human judgment is strictly required (e.g. requirement ambiguity, product/UI boundary, breaking contract change, validation blocker, or production deployment).',
          );
        }
      }
      return this.store.decisions.createDecision({
        projectId: input.projectId,
        businessTaskId: task.id,
        coordinatorId: input.coordinatorId,
        kind: input.kind,
        ...(input.reviewStage !== undefined ? { reviewStage: input.reviewStage } : {}),
        title: input.title,
        summary,
        brief,
        recommendation: input.recommendation,
        ...(input.options !== undefined ? { options: input.options } : {}),
        ...(input.artifacts !== undefined ? { artifacts: input.artifacts } : {}),
        requestId: input.requestId,
        ...(input.replaceExisting !== undefined ? { replaceExisting: input.replaceExisting } : {}),
        escalationReason,
        now,
      });
    });

    if (created.decision.status === 'open') {
      await this.enqueueDeliveriesForDecision(created.decision);
      this.triggerSyncDecision(created.decision.id);
    }
    if (created.supersededId) {
      this.triggerSyncDecision(created.supersededId);
    }
    if (created.created) {
      this.deps.publishControlEvent?.({
        kind: 'decision_updated',
        projectId: created.decision.projectId,
        businessTaskId: created.decision.businessTaskId,
        decisionId: created.decision.id,
      });
      this.deps.statusSurface?.schedule(created.decision.projectId, { urgent: true });
    }
    return created;
  }

  async cancelDecision(input: CancelDecisionCommandInput): Promise<CancelDecisionResult> {
    this.assertOpen();
    const decisionId = idSchema.parse(input.decisionId);
    const now = input.now ?? this.nowFn();
    const result = this.store.transaction(() => {
      const existing = this.store.decisions.getById(decisionId);
      if (!existing) return { outcome: 'not_found' as const, current: null };
      if (existing.projectId !== input.projectId) {
        throw new Error('Decision interrupt is not owned by this project');
      }
      return this.store.decisions.cancelDecision({
        decisionId,
        reason: input.reason,
        actor: input.actor,
        channel: input.channel ?? 'coordinator',
        ...(input.expectedVersion !== undefined ? { expectedVersion: input.expectedVersion } : {}),
        now,
      });
    });

    if (result.outcome === 'cancelled') {
      this.triggerSyncDecision(result.decision.id);
      this.deps.publishControlEvent?.({
        kind: 'decision_updated',
        projectId: result.decision.projectId,
        businessTaskId: result.decision.businessTaskId,
        decisionId: result.decision.id,
      });
      this.deps.statusSurface?.schedule(result.decision.projectId, { urgent: true });
    } else if (
      (result.outcome === 'already_resolved' || result.outcome === 'stale_version')
      && result.current.status !== 'open'
      && this.store.decisions.listDeliveries(result.current.id).some(delivery => delivery.state !== 'closed')
    ) {
      this.triggerSyncDecision(result.current.id);
    }
    return result;
  }

  async resolveDecision(input: DecisionSubmission): Promise<ResolveDecisionResult> {
    this.assertOpen();
    const parsed = decisionSubmissionSchema.parse(input);
    const now = this.nowFn();
    const result = this.store.transaction(() => {
      if (parsed.optionId !== undefined) {
        const existing = this.store.decisions.getById(parsed.decisionId);
        if (
          existing
          && existing.status === 'open'
          && existing.options.length > 0
          && !existing.options.some(opt => opt.id === parsed.optionId)
        ) {
          throw new Error(`Decision option "${parsed.optionId}" does not match any supplied option`);
        }
      }
      const outcome = this.store.decisions.resolveDecision({
        ...parsed,
        now,
      });
      if (outcome.outcome === 'resolved') {
        const coordinator = this.store.actors.task(outcome.decision.coordinatorId);
        const provenance: InputProvenance = {
          kind: 'decision_resolution',
          projectId: outcome.decision.projectId,
          businessTaskId: outcome.decision.businessTaskId,
          decisionId: outcome.decision.id,
          version: outcome.decision.version,
          action: parsed.action,
          ...(parsed.optionId !== undefined ? { optionId: parsed.optionId } : {}),
          ...(parsed.note !== undefined ? { note: parsed.note } : {}),
          channel: parsed.channel,
          actorIdentity: parsed.actorIdentity,
        };
        this.store.mailbox.receive(
          coordinator.id,
          {
            id: `decision:${outcome.decision.id}:v${outcome.decision.version}`,
            chatId: coordinator.chatId ?? '',
            senderId: parsed.actorIdentity,
            chatType: 'group',
            text: formatDecisionResolutionText(outcome.decision),
            attachments: [],
            createdAt: outcome.decision.resolvedAt ?? now,
          },
          'user',
          provenance,
        );
      }
      return outcome;
    });

    if (result.outcome === 'resolved') {
      this.wakeActor(result.decision.coordinatorId);
      this.triggerSyncDecision(result.decision.id);
      this.deps.publishControlEvent?.({
        kind: 'decision_updated',
        projectId: result.decision.projectId,
        businessTaskId: result.decision.businessTaskId,
        decisionId: result.decision.id,
      });
      this.deps.statusSurface?.schedule(result.decision.projectId, { urgent: true });
    } else if (
      (result.outcome === 'already_resolved' || result.outcome === 'stale_version')
      && result.current.status !== 'open'
      && this.store.decisions.listDeliveries(result.current.id).some(delivery => delivery.state !== 'closed')
    ) {
      this.triggerSyncDecision(result.current.id);
    }
    return result;
  }

  async updateBusinessTaskTrust(input: UpdateTrustCommandInput): Promise<BusinessTask> {
    this.assertOpen();
    const businessTaskId = businessTaskIdSchema.parse(input.businessTaskId);
    const trustLevel = trustLevelSchema.parse(input.trustLevel);
    const channel = idSchema.parse(input.channel);
    const actorIdentity = idSchema.parse(input.actorIdentity);
    const now = this.nowFn();

    const updated = this.store.transaction(() => {
      const existing = this.store.projects.findBusinessTask(businessTaskId);
      if (!existing) throw new Error(`Unknown business task: ${businessTaskId}`);
      const next = this.store.projects.updateBusinessTaskTrust(existing.id, trustLevel, 'manual_override', now);
      if (next.lifecycle.kind === 'active') {
        const coordinator = this.store.actors.task(next.coordinatorTaskId);
        let mailboxId = `trust:${next.id}:${now}`;
        if (this.store.mailbox.input(coordinator.id, mailboxId)) {
          let suffix = 1;
          while (this.store.mailbox.input(coordinator.id, `${mailboxId}:${suffix}`)) suffix++;
          mailboxId = `${mailboxId}:${suffix}`;
        }
        const policy = this.deps.trustPolicy?.(next.projectId) ?? DEFAULT_TRUST_POLICY;
        const policyHint = next.trustLevel === 'auto'
          ? (policy.autoMergeReview
            ? 'Auto trust active: skip routine plan reviews and proceed autonomously through verification; keep a lightweight merge review before pushing.'
            : 'Auto trust active with autoMergeReview=false: skip routine plan and merge reviews, proceed end-to-end autonomously (including delivery/push/reporting once verified), and only escalate via request_decision with escalationReason when human judgment is strictly required.')
          : next.trustLevel === 'supervised'
            ? 'Supervised trust active: pause for plan and merge reviews via request_decision.'
            : 'Manual trust active: pause for human confirmation at every key stage.';
        const text = [
          'Business task trust level updated.',
          `businessTaskId: ${next.id}`,
          `title: ${next.title}`,
          `trustLevel: ${next.trustLevel}`,
          `autoMergeReview: ${policy.autoMergeReview}`,
          `policyHint: ${policyHint}`,
          `channel: ${channel}`,
          `actor: ${actorIdentity}`,
        ].join('\n');
        this.store.mailbox.receive(
          coordinator.id,
          {
            id: mailboxId,
            chatId: coordinator.chatId ?? '',
            senderId: `runtime:trust:${channel}`,
            chatType: 'group',
            text,
            attachments: [],
            createdAt: now,
          },
          'source',
          {
            kind: 'agent',
            projectId: next.projectId,
            taskId: coordinator.id,
            eventId: mailboxId,
            category: 'trust_updated',
          },
        );
      }
      return next;
    });

    if (updated.lifecycle.kind === 'active') {
      this.wakeActor(updated.coordinatorTaskId);
    }
    this.deps.publishControlEvent?.({
      kind: 'trust_updated',
      projectId: updated.projectId,
      businessTaskId: updated.id,
    });
    this.deps.statusSurface?.schedule(updated.projectId);
    return updated;
  }

  async reconcileDeliveries(): Promise<void> {
    if (this.isStopping()) return;
    const openDecisions = this.store.decisions.listOpen();
    for (const adapter of this.adapters.values()) {
      if (this.isStopping()) return;
      if (adapter.isEnabled()) {
        for (const decision of openDecisions) {
          if (this.isStopping()) return;
          const target = await this.safeResolveTarget(adapter, decision);
          if (!target) continue;
          this.store.decisions.upsertPendingDelivery({
            decisionId: decision.id,
            channel: adapter.channel,
            targetKey: target.targetKey,
            now: this.nowFn(),
          });
        }
      }

      const now = this.nowFn();
      const actionable = this.store.decisions.listActionableDeliveries(adapter.channel, now);
      await Promise.allSettled(
        actionable.map(delivery =>
          this.decisionLanes.run(delivery.decisionId, () =>
            this.syncSingleDelivery(delivery.decisionId, delivery.channel, delivery.targetKey),
          ),
        ),
      );
    }
  }

  private async enqueueDeliveriesForDecision(decision: DecisionInterrupt): Promise<void> {
    for (const adapter of this.adapters.values()) {
      if (this.isStopping() || !adapter.isEnabled()) continue;
      const target = await this.safeResolveTarget(adapter, decision);
      if (!target) continue;
      this.store.decisions.upsertPendingDelivery({
        decisionId: decision.id,
        channel: adapter.channel,
        targetKey: target.targetKey,
        now: this.nowFn(),
      });
    }
  }

  private async safeResolveTarget(adapter: DecisionChannelAdapter, decision: DecisionInterrupt) {
    try {
      return await adapter.resolveTarget(decision);
    } catch (error) {
      const sanitized = sanitizeSecretText(errorMessage(error) || 'Target resolution failed');
      this.deps.reportProblem(`decision-target:${adapter.channel}:${decision.id}`, new Error(sanitized));
      return null;
    }
  }

  private async syncDecision(decisionId: string): Promise<void> {
    await this.decisionLanes.run(decisionId, async () => {
      if (this.isStopping()) return;
      const decision = this.store.decisions.getById(decisionId);
      if (!decision) return;
      const deliveries = this.store.decisions.listDeliveries(decisionId);
      const actionable = deliveries.filter(
        delivery => delivery.state === 'closing'
          || (decision.status === 'open' && (delivery.state === 'pending' || delivery.state === 'failed')),
      );
      await Promise.allSettled(
        actionable.map(delivery => this.syncSingleDelivery(decisionId, delivery.channel, delivery.targetKey)),
      );
    });
  }

  private async syncSingleDelivery(decisionId: string, channel: string, targetKey: string): Promise<void> {
    if (this.isStopping()) return;
    const decision = this.store.decisions.getById(decisionId);
    const delivery = this.store.decisions.listDeliveries(decisionId)
      .find(item => item.channel === channel && item.targetKey === targetKey);
    if (!decision || !delivery) return;

    if (delivery.state === 'closing') {
      await this.closeSingleDelivery(decision, delivery);
      return;
    }

    if (delivery.state !== 'pending' && delivery.state !== 'failed') return;

    if (decision.status !== 'open') {
      if (delivery.externalCardId === null && delivery.externalMessageId === null) {
        this.store.decisions.markDeliveryClosed({
          decisionId: decision.id,
          channel,
          targetKey,
          now: this.nowFn(),
        });
        return;
      }
      const closing = this.store.decisions.markDeliveryClosing({
        decisionId: decision.id,
        channel,
        targetKey,
        now: this.nowFn(),
      });
      if (closing) await this.closeSingleDelivery(decision, closing);
      return;
    }

    const adapter = this.adapters.get(channel);
    if (!adapter || !adapter.isEnabled()) return;
    const now = this.nowFn();
    if (delivery.nextRetryAt !== null && delivery.nextRetryAt > now) return;

    try {
      const delivered = await adapter.deliver(decision, delivery);
      const updated = this.store.decisions.markDeliverySent({
        decisionId: decision.id,
        channel,
        targetKey,
        externalCardId: delivered.externalCardId,
        externalMessageId: delivered.externalMessageId,
        sequence: delivered.sequence,
        now: this.nowFn(),
      });
      if (updated?.state === 'closing') {
        await this.closeSingleDelivery(this.store.decisions.getById(decision.id) ?? decision, updated);
      }
    } catch (error) {
      this.recordFailure(decision.id, channel, targetKey, delivery.consecutiveFailures, error);
    }
  }

  private async closeSingleDelivery(decision: DecisionInterrupt, delivery: DecisionDelivery): Promise<void> {
    if (this.isStopping()) return;
    const now = this.nowFn();
    if (delivery.nextRetryAt !== null && delivery.nextRetryAt > now) return;
    if (delivery.externalCardId === null && delivery.externalMessageId === null) {
      this.store.decisions.markDeliveryClosed({
        decisionId: decision.id,
        channel: delivery.channel,
        targetKey: delivery.targetKey,
        now,
      });
      return;
    }

    const adapter = this.adapters.get(delivery.channel);
    if (!adapter || !adapter.isEnabled()) return;

    try {
      await adapter.closeDelivery(decision, delivery);
      this.store.decisions.markDeliveryClosed({
        decisionId: decision.id,
        channel: delivery.channel,
        targetKey: delivery.targetKey,
        now: this.nowFn(),
      });
    } catch (error) {
      this.recordFailure(decision.id, delivery.channel, delivery.targetKey, delivery.consecutiveFailures, error);
    }
  }

  private recordFailure(
    decisionId: string,
    channel: string,
    targetKey: string,
    previousFailures: number,
    error: unknown,
  ): void {
    const now = this.nowFn();
    const nextFailures = previousFailures + 1;
    const delayMs = nextRetryDelayMs(error, nextFailures);
    const sanitized = sanitizeSecretText(errorMessage(error) || 'Delivery error');
    this.store.decisions.recordDeliveryFailure({
      decisionId,
      channel,
      targetKey,
      error: sanitized,
      nextRetryAt: now + delayMs,
      now,
    });
    this.deps.reportProblem(`decision-delivery:${channel}:${decisionId}`, new Error(sanitized));
  }

  async drain(): Promise<void> {
    await this.decisionLanes.drain();
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.decisionLanes.drain();
  }
}
