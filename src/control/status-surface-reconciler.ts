import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import { errorMessage } from '../domain.js';
import type { ProjectDashboardReader } from '../dashboard/reader.js';
import {
  FeishuRateLimitError,
  StatusCardUnrecoverableError,
  TaskGroupUnavailable,
  TopNoticePermissionError,
  type FeishuPort,
} from '../ports.js';
import type { ControlPlaneStore, ProjectStatusSurfaceRecord } from '../storage/index.js';
import { KeyedLaneQueue } from './lanes.js';
import {
  buildProjectStatusSurfaceModel,
  renderArchivedStatusCardJson,
  renderStatusCardJson,
  type ProjectStatusSurfaceModel,
} from './status-surface-model.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const CARD_TTL_MS = 14 * DAY_MS;
const SEQUENCE_ROTATION_THRESHOLD = 2_000_000_000;
const BACKOFF_STEPS_MS = [5_000, 15_000, 45_000, 120_000] as const;

export type StatusSurfaceDecision =
  | { kind: 'noop' }
  | { kind: 'provision'; reason: 'missing' | 'group_changed' }
  | { kind: 'rotate'; reason: 'ttl_expiring' | 'unrecoverable' | 'sequence_limit' }
  | { kind: 'ensure_pin' }
  | { kind: 'update'; reason: 'digest_changed' | 'elapsed_refresh' }
  | { kind: 'defer'; waitMs: number; reason: 'backoff' | 'min_interval' };

export interface StatusSurfaceDecisionInput {
  readonly record: ProjectStatusSurfaceRecord | null;
  readonly chatId: string | null;
  readonly groupGeneration: number;
  readonly model: ProjectStatusSurfaceModel;
  readonly now: number;
  readonly options: {
    readonly enabled: boolean;
    readonly pinTopNotice: boolean;
    readonly minUpdateIntervalMs: number;
    readonly activeElapsedRefreshMs: number;
    readonly rotateAfterDays: number;
  };
}

export function decideStatusSurfaceAction(input: StatusSurfaceDecisionInput): StatusSurfaceDecision {
  const { record, chatId, groupGeneration, model, now, options } = input;
  if (!options.enabled || !chatId) return { kind: 'noop' };

  if (!record) return { kind: 'provision', reason: 'missing' };
  if (record.chatId !== chatId || record.groupGeneration !== groupGeneration) {
    return { kind: 'provision', reason: 'group_changed' };
  }

  if (record.nextRetryAt !== null && now < record.nextRetryAt) {
    return { kind: 'defer', waitMs: record.nextRetryAt - now, reason: 'backoff' };
  }

  if (record.state === 'rotating') {
    return { kind: 'rotate', reason: 'unrecoverable' };
  }

  if (!record.cardId || !record.messageId || record.cardCreatedAt === null || record.cardExpiresAt === null) {
    return { kind: 'provision', reason: 'missing' };
  }

  if (record.sequence >= SEQUENCE_ROTATION_THRESHOLD) {
    return { kind: 'rotate', reason: 'sequence_limit' };
  }

  const rotateAfterMs = options.rotateAfterDays * DAY_MS;
  if (now - record.cardCreatedAt >= rotateAfterMs || now >= record.cardExpiresAt) {
    return { kind: 'rotate', reason: 'ttl_expiring' };
  }

  const digestChanged = record.lastDigest !== model.semanticDigest;
  const urgentFastPath = digestChanged && (record.lastUrgencyTier === 'urgent' || model.tier === 'urgent');
  const elapsedRefresh = model.tier !== 'idle'
    && record.lastSyncedAt !== null
    && (now - record.lastSyncedAt >= options.activeElapsedRefreshMs);

  if (digestChanged || elapsedRefresh) {
    if (!urgentFastPath && record.lastSyncedAt !== null && (now - record.lastSyncedAt < options.minUpdateIntervalMs)) {
      return {
        kind: 'defer',
        waitMs: options.minUpdateIntervalMs - (now - record.lastSyncedAt),
        reason: 'min_interval',
      };
    }
    return { kind: 'update', reason: digestChanged ? 'digest_changed' : 'elapsed_refresh' };
  }

  if (options.pinTopNotice && record.pinnedMessageId !== record.messageId && record.pinnedMessageId !== 'permission_denied') {
    return { kind: 'ensure_pin' };
  }

  return { kind: 'noop' };
}

function stableUuid(seed: string): string {
  const hash = createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20)}`;
}

function computeBackoffMs(consecutiveFailures: number): number {
  const idx = Math.min(Math.max(0, consecutiveFailures - 1), BACKOFF_STEPS_MS.length - 1);
  return BACKOFF_STEPS_MS[idx]!;
}

export interface ProjectStatusSurfaceReconcilerDependencies {
  readonly config: Config;
  readonly store: ControlPlaneStore;
  readonly feishu: FeishuPort;
  readonly reader: ProjectDashboardReader;
  readonly retireGroup?: (actorId: string, chatId: string) => Promise<void> | void;
  readonly isStopping?: () => boolean;
  readonly reportProblem?: (scope: string, error: unknown) => void;
  readonly now?: () => number;
}

interface PendingSchedule {
  timer: ReturnType<typeof setTimeout>;
  dueAt: number;
  urgent: boolean;
}

export class ProjectStatusSurfaceReconciler {
  readonly lanes = new KeyedLaneQueue();
  private readonly pending = new Map<string, PendingSchedule>();
  private readonly nowFn: () => number;
  private closed = false;

  constructor(private readonly deps: ProjectStatusSurfaceReconcilerDependencies) {
    this.nowFn = deps.now ?? (() => Date.now());
  }

  private get options() {
    return this.deps.config.feishu.statusSurface;
  }

  private isStopping(): boolean {
    return this.closed || (this.deps.isStopping?.() ?? false);
  }

  private supportsFeishuCards(): boolean {
    const feishu = this.deps.feishu as FeishuPort & { supportsStatusCards?: boolean };
    if (!feishu.createStatusCard || !feishu.updateStatusCard) return false;
    return feishu.supportsStatusCards !== false;
  }

  private knownProjectIds(): string[] {
    const ids = new Set<string>();
    for (const project of this.deps.config.projects) ids.add(project.id);
    for (const id of this.deps.store.projects.projectIds()) ids.add(id);
    for (const row of this.deps.store.statusSurfaces.list()) ids.add(row.projectId);
    return [...ids];
  }

  private report(projectId: string, error: unknown): void {
    this.deps.reportProblem?.(`status-surface:${projectId}`, error);
  }

  schedule(projectId?: string, options?: { urgent?: boolean }): void {
    if (!this.options.enabled || this.isStopping() || !this.supportsFeishuCards()) return;
    const targets = projectId ? [projectId] : this.knownProjectIds();
    const urgent = Boolean(options?.urgent);
    const delayMs = urgent ? this.options.urgentDebounceMs : this.options.debounceMs;
    const dueAt = this.nowFn() + delayMs;

    for (const target of targets) {
      this.scheduleTimer(target, delayMs, dueAt, urgent);
    }
  }

  private scheduleTimer(projectId: string, delayMs: number, dueAt: number, urgent: boolean): void {
    if (this.isStopping()) return;
    const existing = this.pending.get(projectId);
    if (existing) {
      if (!urgent && existing.dueAt <= dueAt) return;
      if (existing.urgent && existing.dueAt <= dueAt) return;
      clearTimeout(existing.timer);
      this.pending.delete(projectId);
    }
    const timer = setTimeout(() => {
      const current = this.pending.get(projectId);
      if (current?.timer === timer) this.pending.delete(projectId);
      if (this.isStopping()) return;
      void this.reconcileProject(projectId).catch(error => this.report(projectId, error));
    }, Math.max(0, delayMs));
    this.pending.set(projectId, { timer, dueAt, urgent });
  }

  async reconcileAll(options?: { respectPendingDebounce?: boolean }): Promise<void> {
    if (!this.options.enabled || this.isStopping() || !this.supportsFeishuCards()) return;
    const ids = this.knownProjectIds();
    await Promise.allSettled(ids.map(id => this.reconcileProject(id, options)));
  }

  async reconcileProject(projectId: string, options?: { respectPendingDebounce?: boolean }): Promise<void> {
    if (!this.options.enabled || this.isStopping() || !this.supportsFeishuCards()) return;
    if (options?.respectPendingDebounce) {
      const scheduled = this.pending.get(projectId);
      if (scheduled && this.nowFn() < scheduled.dueAt) return;
    }
    await this.lanes.run(projectId, async () => {
      await this.reconcileProjectSerial(projectId, true);
    });
  }

  private async reconcileProjectSerial(projectId: string, allowSelfHeal: boolean): Promise<void> {
    if (!this.options.enabled || this.isStopping() || !this.supportsFeishuCards()) return;

    const coordinatorId = this.deps.store.actors.coordinatorIdForProject(projectId);
    if (!coordinatorId) return;
    const coordinator = this.deps.store.actors.task(coordinatorId);
    const chatId = coordinator.chatId;
    if (!chatId) return;
    const groupGeneration = this.deps.store.actors.groupGeneration(coordinatorId);

    const now = this.nowFn();
    const overview = this.deps.reader.overview();
    const openDecisions = this.deps.store.decisions.listOpen(projectId);
    const model = buildProjectStatusSurfaceModel(overview, projectId, now, openDecisions);
    if (!model) return;

    const record = this.deps.store.statusSurfaces.get(projectId);
    const decision = decideStatusSurfaceAction({
      record,
      chatId,
      groupGeneration,
      model,
      now,
      options: {
        enabled: this.options.enabled,
        pinTopNotice: this.options.pinTopNotice,
        minUpdateIntervalMs: this.options.minUpdateIntervalMs,
        activeElapsedRefreshMs: this.options.activeElapsedRefreshMs,
        rotateAfterDays: this.options.rotateAfterDays,
      },
    });

    switch (decision.kind) {
      case 'noop':
        return;
      case 'defer':
        if (decision.reason === 'min_interval') {
          this.scheduleTimer(projectId, decision.waitMs, now + decision.waitMs, false);
        }
        return;
      case 'provision':
      case 'rotate':
        await this.provisionOrRotate({
          projectId,
          coordinatorId,
          chatId,
          groupGeneration,
          model,
          now,
          oldRecord: record,
          isRotate: decision.kind === 'rotate',
        });
        return;
      case 'ensure_pin':
        if (record?.messageId) {
          await this.ensurePin(projectId, coordinatorId, chatId, record.messageId, now);
        }
        return;
      case 'update':
        await this.performUpdate({
          projectId,
          coordinatorId,
          chatId,
          groupGeneration,
          model,
          now,
          record: record!,
          allowSelfHeal,
        });
        return;
    }
  }

  private async retireCoordinator(coordinatorId: string, chatId: string): Promise<void> {
    if (this.deps.retireGroup) {
      await this.deps.retireGroup(coordinatorId, chatId);
      return;
    }
    this.deps.store.transaction(() => {
      if (this.deps.store.actors.retireGroup(coordinatorId, chatId)) {
        this.deps.store.outbox.retirePendingOutputs(coordinatorId);
      }
    });
  }

  private async ensurePin(
    projectId: string,
    coordinatorId: string,
    chatId: string,
    messageId: string,
    now: number,
  ): Promise<void> {
    if (!this.options.pinTopNotice || !this.deps.feishu.putChatTopNotice) return;
    try {
      await this.deps.feishu.putChatTopNotice({ chatId, messageId });
      this.deps.store.statusSurfaces.markPinned(projectId, messageId, now);
    } catch (error) {
      if (error instanceof TopNoticePermissionError) {
        this.deps.store.statusSurfaces.markPinned(projectId, 'permission_denied', now);
        this.report(projectId, error);
        return;
      }
      if (error instanceof TaskGroupUnavailable) {
        await this.retireCoordinator(coordinatorId, chatId);
        this.report(projectId, error);
        return;
      }
      if (error instanceof StatusCardUnrecoverableError) {
        this.deps.store.statusSurfaces.markRotating(projectId, now);
        this.report(projectId, error);
        return;
      }
      this.report(projectId, error);
    }
  }

  private async provisionOrRotate(input: {
    projectId: string;
    coordinatorId: string;
    chatId: string;
    groupGeneration: number;
    model: ProjectStatusSurfaceModel;
    now: number;
    oldRecord: ProjectStatusSurfaceRecord | null;
    isRotate: boolean;
  }): Promise<void> {
    const { projectId, coordinatorId, chatId, groupGeneration, model, now, oldRecord, isRotate } = input;
    const isSameGroup = Boolean(oldRecord && oldRecord.chatId === chatId && oldRecord.groupGeneration === groupGeneration);
    const oldCardId = isSameGroup ? oldRecord?.cardId ?? null : null;
    const oldSequence = isSameGroup ? oldRecord?.sequence ?? 0 : 0;

    if (isRotate && isSameGroup && oldRecord?.state !== 'rotating') {
      this.deps.store.statusSurfaces.markRotating(projectId, now);
    }

    const opKey = `${projectId}:g${groupGeneration}:${oldCardId ?? 'init'}`;
    const cardExpiresAt = now + CARD_TTL_MS;
    const cardJson = renderStatusCardJson(model, { syncedAt: now, cardExpiresAt });

    let delivery: Awaited<ReturnType<NonNullable<FeishuPort['createStatusCard']>>>;
    try {
      delivery = await this.deps.feishu.createStatusCard!({
        chatId,
        id: opKey,
        cardJson,
      });
    } catch (error) {
      if (error instanceof TaskGroupUnavailable) {
        await this.retireCoordinator(coordinatorId, chatId);
        this.report(projectId, error);
        return;
      }
      const failures = (isSameGroup ? oldRecord?.consecutiveFailures ?? 0 : 0) + 1;
      const backoffMs = error instanceof FeishuRateLimitError && error.retryAfterMs !== null
        ? error.retryAfterMs
        : computeBackoffMs(failures);
      const nextRetryAt = now + backoffMs;
      const errText = errorMessage(error);
      if (oldRecord && isSameGroup) {
        this.deps.store.statusSurfaces.markFailure({
          projectId,
          state: isRotate ? 'rotating' : 'degraded',
          consecutiveFailures: failures,
          nextRetryAt,
          lastError: errText,
          updatedAt: now,
        });
      } else {
        this.deps.store.statusSurfaces.upsert({
          projectId,
          chatId,
          groupGeneration,
          cardId: null,
          messageId: null,
          cardCreatedAt: null,
          cardExpiresAt: null,
          sequence: 0,
          lastDigest: null,
          lastUrgencyTier: null,
          lastSyncedAt: null,
          pinnedMessageId: null,
          state: 'degraded',
          consecutiveFailures: failures,
          nextRetryAt,
          lastError: errText,
          updatedAt: now,
        });
      }
      this.report(projectId, error);
      return;
    }

    this.deps.store.statusSurfaces.upsert({
      projectId,
      chatId,
      groupGeneration,
      cardId: delivery.cardId,
      messageId: delivery.messageId,
      cardCreatedAt: now,
      cardExpiresAt,
      sequence: 0,
      lastDigest: model.semanticDigest,
      lastUrgencyTier: model.tier,
      lastSyncedAt: now,
      pinnedMessageId: null,
      state: 'active',
      consecutiveFailures: 0,
      nextRetryAt: null,
      lastError: null,
      updatedAt: now,
    });

    await this.ensurePin(projectId, coordinatorId, chatId, delivery.messageId, now);

    if (isSameGroup && oldCardId && oldCardId !== delivery.cardId && this.deps.feishu.updateStatusCard) {
      try {
        const archiveSeq = oldSequence + 1;
        await this.deps.feishu.updateStatusCard({
          cardId: oldCardId,
          sequence: archiveSeq,
          uuid: stableUuid(`archive:${oldCardId}:${archiveSeq}`),
          cardJson: renderArchivedStatusCardJson(model.projectName, now),
        });
      } catch (error) {
        this.report(projectId, error);
      }
    }
  }

  private async performUpdate(input: {
    projectId: string;
    coordinatorId: string;
    chatId: string;
    groupGeneration: number;
    model: ProjectStatusSurfaceModel;
    now: number;
    record: ProjectStatusSurfaceRecord;
    allowSelfHeal: boolean;
  }): Promise<void> {
    const { projectId, coordinatorId, chatId, model, now, record, allowSelfHeal } = input;
    const cardId = record.cardId!;
    const cardExpiresAt = record.cardExpiresAt!;

    const nextSeq = this.deps.store.statusSurfaces.reserveNextSequence(projectId, now);
    const cardJson = renderStatusCardJson(model, { syncedAt: now, cardExpiresAt });
    const uuid = stableUuid(`status-update:${cardId}:${nextSeq}`);

    try {
      await this.deps.feishu.updateStatusCard!({
        cardId,
        sequence: nextSeq,
        uuid,
        cardJson,
      });
    } catch (error) {
      if (error instanceof StatusCardUnrecoverableError) {
        this.report(projectId, error);
        this.deps.store.statusSurfaces.markRotating(projectId, now);
        if (allowSelfHeal) {
          await this.reconcileProjectSerial(projectId, false);
        }
        return;
      }
      if (error instanceof TaskGroupUnavailable) {
        await this.retireCoordinator(coordinatorId, chatId);
        this.report(projectId, error);
        return;
      }
      const failures = record.consecutiveFailures + 1;
      const backoffMs = error instanceof FeishuRateLimitError && error.retryAfterMs !== null
        ? error.retryAfterMs
        : computeBackoffMs(failures);
      this.deps.store.statusSurfaces.markFailure({
        projectId,
        state: 'degraded',
        consecutiveFailures: failures,
        nextRetryAt: now + backoffMs,
        lastError: errorMessage(error),
        updatedAt: now,
      });
      this.report(projectId, error);
      return;
    }

    this.deps.store.statusSurfaces.markSynced({
      projectId,
      lastDigest: model.semanticDigest,
      lastUrgencyTier: model.tier,
      lastSyncedAt: now,
      updatedAt: now,
    });

    if (this.options.pinTopNotice && record.messageId && record.pinnedMessageId !== record.messageId && record.pinnedMessageId !== 'permission_denied') {
      await this.ensurePin(projectId, coordinatorId, chatId, record.messageId, now);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
    }
    this.pending.clear();
    await this.lanes.drain();
  }
}
