import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  approvalActionSchema,
  interruptCardRecordSchema,
  requestSchema,
  type ApprovalAction,
  type InterruptCardRecord,
  type PendingRequest,
} from '../domain.js';
import type { ControlPlaneDatabase } from './database.js';

export type OutboxKind = 'system_notice' | 'explicit_group' | 'worker_body' | 'worker_working' | 'worker_ended' | 'approval_card';
export type OutboxStatus = 'pending' | 'sending' | 'sent' | 'uncertain' | 'dropped';

export interface Outbox {
  seq: number;
  id: string;
  task_id: string;
  kind: OutboxKind;
  text: string;
  status: OutboxStatus;
  error: string | null;
  target_chat_id: string | null;
  target_group_generation: number | null;
  project_id: string | null;
  request_id: string | null;
  feishu_message_id: string | null;
  worker_turn_key: string | null;
  interrupt_card_id: string | null;
  created_at: number;
}

export interface GroupDelivery {
  project_id: string;
  request_id: string;
  chat_id: string;
  generation: number;
  message_id: string | null;
}

export interface WorkerDelivery {
  chat_id: string | null;
  generation?: number | null;
  turn_key: string;
  kind: 'body' | 'working' | 'ended';
}

export interface ApprovalActionRow {
  id: string;
  action: ApprovalAction;
  status: 'pending' | 'processing' | 'confirmed' | 'rejected' | 'uncertain';
  error: string | null;
}

const outboxRowSchema = z.object({
  seq: z.number(),
  id: z.string(),
  actor_id: z.string(),
  kind: z.enum(['system_notice', 'explicit_group', 'worker_body', 'worker_working', 'worker_ended', 'approval_card']),
  text: z.string(),
  status: z.enum(['pending', 'sending', 'sent', 'uncertain', 'dropped']),
  error: z.string().nullable(),
  target_chat_id: z.string().nullable(),
  target_group_generation: z.number().nullable(),
  project_id: z.string().nullable(),
  request_id: z.string().nullable(),
  feishu_message_id: z.string().nullable(),
  worker_turn_key: z.string().nullable(),
  interrupt_card_id: z.string().nullable(),
  created_at: z.number(),
});

const countRowSchema = z.object({ count: z.number() });
const actorCountRowSchema = z.object({ actor_id: z.string(), count: z.number() });

export const NO_GROUP_SUPPRESSION_ERROR = '任务当前无群，不补发历史';
export const WORKBENCH_APPROVAL_CHAT_ID = 'dashboard';

const interruptCardRowSchema = z.object({
  id: z.string(),
  actor_id: z.string(),
  request_id: z.string(),
  connection_epoch: z.string(),
  group_generation: z.number(),
  thread_id: z.string(),
  turn_id: z.string(),
  chat_id: z.string(),
  owner_id: z.string(),
  request_json: z.string(),
  card_id: z.string().nullable(),
  message_id: z.string().nullable(),
  sequence: z.number(),
  uuid: z.string().nullable(),
  status: z.enum(['queued', 'pending', 'processing', 'confirmed', 'rejected', 'expired', 'failed', 'uncertain', 'closed']),
  expires_at: z.number(),
  fingerprint: z.string(),
  receipt: z.string().nullable(),
  last_attempt_at: z.number().nullable(),
  updated_at: z.number(),
});

const approvalActionRowSchema = z.object({
  id: z.string(),
  actor_id: z.string(),
  thread_id: z.string(),
  turn_id: z.string(),
  request_id: z.string(),
  connection_epoch: z.string(),
  decision: z.enum(['approve', 'reject']),
  chat_id: z.string(),
  sender_id: z.string(),
  card_id: z.string().nullable(),
  message_id: z.string().nullable(),
  status: z.enum(['pending', 'processing', 'confirmed', 'rejected', 'uncertain']),
  error: z.string().nullable(),
});

const outboxKeyId = (actorId: string, key: string) =>
  createHash('sha256').update(`${actorId}:${key}`).digest('hex').slice(0, 32);

export interface OutboxAuditData {
  filteredNoGroupCount: number;
  retiredBindingCount: number;
  failedCount: number;
  items: Array<{
    id: string;
    kind: OutboxKind;
    status: OutboxStatus;
    error: string | null;
    targetChatId: string | null;
    text: string;
    createdAt: number;
  }>;
}

function hydrateOutbox(raw: unknown): Outbox {
  const row = raw as {
    seq: number;
    id: string;
    actor_id: string;
    kind: OutboxKind;
    text: string;
    status: OutboxStatus;
    error: string | null;
    target_chat_id: string | null;
    target_group_generation: number | null;
    project_id: string | null;
    request_id: string | null;
    feishu_message_id: string | null;
    worker_turn_key: string | null;
    interrupt_card_id: string | null;
    created_at: number;
  };
  return {
    seq: row.seq,
    id: row.id,
    task_id: row.actor_id,
    kind: row.kind,
    text: row.text,
    status: row.status,
    error: row.error,
    target_chat_id: row.target_chat_id,
    target_group_generation: row.target_group_generation,
    project_id: row.project_id,
    request_id: row.request_id,
    feishu_message_id: row.feishu_message_id,
    worker_turn_key: row.worker_turn_key,
    interrupt_card_id: row.interrupt_card_id,
    created_at: row.created_at,
  };
}

function hydrateCard(raw: unknown): InterruptCardRecord {
  const row = interruptCardRowSchema.parse(raw);
  return interruptCardRecordSchema.parse({
    id: row.id,
    kind: 'native_approval',
    requestId: row.request_id,
    taskId: row.actor_id,
    connectionEpoch: row.connection_epoch,
    groupGeneration: row.group_generation,
    threadId: row.thread_id,
    turnId: row.turn_id,
    chatId: row.chat_id,
    ownerId: row.owner_id,
    request: requestSchema.parse(JSON.parse(row.request_json)),
    cardId: row.card_id,
    messageId: row.message_id,
    sequence: row.sequence,
    uuid: row.uuid,
    status: row.status,
    expiresAt: row.expires_at,
    fingerprint: row.fingerprint,
    receipt: row.receipt,
    lastAttemptAt: row.last_attempt_at,
    updatedAt: row.updated_at,
  });
}

export class OutboxRepository {
  constructor(private readonly db: ControlPlaneDatabase) {}

  enqueue(actorId: string, text: string, key: string): string {
    const id = outboxKeyId(actorId, key);
    const now = Date.now();
    this.db.prepare(`
      INSERT OR IGNORE INTO actor_outbox (
        id, actor_id, kind, text, status, error, created_at, updated_at
      ) VALUES (?, ?, 'system_notice', ?, 'pending', NULL, ?, ?)
    `).run(id, actorId, text, now, now);
    return id;
  }

  enqueueGroupMessage(actorId: string, text: string, delivery: Omit<GroupDelivery, 'message_id'>): string {
    const id = outboxKeyId(actorId, `group-message:${delivery.request_id}`);
    const now = Date.now();
    this.db.prepare(`
      INSERT OR IGNORE INTO actor_outbox (
        id, actor_id, kind, text, status, error,
        target_chat_id, target_group_generation, project_id, request_id,
        created_at, updated_at
      ) VALUES (?, ?, 'explicit_group', ?, 'pending', NULL, ?, ?, ?, ?, ?, ?)
    `).run(id, actorId, text, delivery.chat_id, delivery.generation, delivery.project_id, delivery.request_id, now, now);
    return id;
  }

  groupMessage(outputId: string): GroupDelivery | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare("SELECT * FROM actor_outbox WHERE id = ? AND kind = 'explicit_group'").get(outputId);
    if (!raw) return null;
    const row = outboxRowSchema.parse(raw);
    return {
      project_id: row.project_id!,
      request_id: row.request_id!,
      chat_id: row.target_chat_id!,
      generation: row.target_group_generation!,
      message_id: row.feishu_message_id,
    };
  }

  confirmGroupMessage(outputId: string, messageId: string): void {
    this.db.prepare("UPDATE actor_outbox SET feishu_message_id = ?, updated_at = ? WHERE id = ? AND kind = 'explicit_group'")
      .run(messageId, Date.now(), outputId);
  }

  enqueueWorkerOutput(actorId: string, text: string, key: string, delivery: WorkerDelivery): void {
    const id = outboxKeyId(actorId, key);
    const kind: OutboxKind = delivery.kind === 'body' ? 'worker_body' : delivery.kind === 'working' ? 'worker_working' : 'worker_ended';
    const status: OutboxStatus = delivery.chat_id ? 'pending' : 'dropped';
    const error = delivery.chat_id ? null : '任务当前无群，不补发历史';
    const generation = delivery.chat_id ? (delivery.generation ?? null) : null;
    const now = Date.now();
    this.db.prepare(`
      INSERT OR IGNORE INTO actor_outbox (
        id, actor_id, kind, text, status, error, target_chat_id, target_group_generation, worker_turn_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, actorId, kind, text, status, error, delivery.chat_id, generation, delivery.turn_key, now, now);
  }

  isWorkerTurnEnded(actorId: string, turnKey: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare("SELECT 1 FROM actor_outbox WHERE actor_id = ? AND worker_turn_key = ? AND kind = 'worker_ended' LIMIT 1")
      .get(actorId, turnKey) !== undefined;
  }

  hasUndeliveredWorkerBody(turnKey: string, chatId: string): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare(
      "SELECT 1 FROM actor_outbox WHERE worker_turn_key = ? AND target_chat_id = ? AND kind = 'worker_body' AND status != 'sent' LIMIT 1",
    ).get(turnKey, chatId) !== undefined;
  }

  enqueueApprovalCard(input: {
    actorId: string;
    request: PendingRequest;
    chatId: string;
    groupGeneration: number;
    ownerId: string;
  }): { outputId: string; cardId: string } {
    const identity = `${input.request.connectionEpoch}:${input.request.id}:group:${input.groupGeneration}`;
    const cardId = `native:${input.actorId}:${identity}`;
    const outputId = outboxKeyId(input.actorId, `request:${identity}`);
    const now = Date.now();
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({
        taskId: input.actorId,
        requestId: input.request.id,
        epoch: input.request.connectionEpoch,
        generation: input.groupGeneration,
      }))
      .digest('hex');
    this.db.transaction(() => {
      this.db.prepare(`
        INSERT INTO interrupt_cards (
          id, actor_id, request_id, connection_epoch, group_generation,
          thread_id, turn_id, chat_id, owner_id, request_json,
          card_id, message_id, sequence, uuid, status,
          expires_at, fingerprint, receipt, last_attempt_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, 'queued', ?, ?, NULL, NULL, ?)
        ON CONFLICT(id) DO UPDATE SET
          chat_id = excluded.chat_id,
          request_json = excluded.request_json,
          updated_at = excluded.updated_at
      `).run(
        cardId,
        input.actorId,
        input.request.id,
        input.request.connectionEpoch,
        input.groupGeneration,
        input.request.threadId,
        input.request.turnId,
        input.chatId,
        input.ownerId,
        JSON.stringify(input.request),
        now + 7 * 24 * 60 * 60 * 1000,
        fingerprint,
        now,
      );
      this.db.prepare(`
        INSERT OR IGNORE INTO actor_outbox (
          id, actor_id, kind, text, status, error,
          target_chat_id, target_group_generation, interrupt_card_id, created_at, updated_at
        ) VALUES (?, ?, 'approval_card', ?, 'pending', NULL, ?, ?, ?, ?, ?)
      `).run(
        outputId,
        input.actorId,
        input.request.prompt,
        input.chatId,
        input.groupGeneration,
        cardId,
        now,
        now,
      );
    });
    return { outputId, cardId };
  }

  recordWorkbenchApprovalCard(input: {
    actorId: string;
    request: PendingRequest;
    groupGeneration: number;
    ownerId: string;
  }): { cardId: string; created: boolean } {
    const identity = `${input.request.connectionEpoch}:${input.request.id}:group:${input.groupGeneration}`;
    const cardId = `native:${input.actorId}:${identity}`;
    const now = Date.now();
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({
        taskId: input.actorId,
        requestId: input.request.id,
        epoch: input.request.connectionEpoch,
        generation: input.groupGeneration,
      }))
      .digest('hex');
    const result = this.db.prepare(`
      INSERT OR IGNORE INTO interrupt_cards (
        id, actor_id, request_id, connection_epoch, group_generation,
        thread_id, turn_id, chat_id, owner_id, request_json,
        card_id, message_id, sequence, uuid, status,
        expires_at, fingerprint, receipt, last_attempt_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, 'pending', ?, ?, NULL, NULL, ?)
    `).run(
      cardId,
      input.actorId,
      input.request.id,
      input.request.connectionEpoch,
      input.groupGeneration,
      input.request.threadId,
      input.request.turnId,
      WORKBENCH_APPROVAL_CHAT_ID,
      input.ownerId,
      JSON.stringify(input.request),
      now + 7 * 24 * 60 * 60 * 1000,
      fingerprint,
      now,
    );
    return { cardId, created: Number(result.changes) > 0 };
  }

  hasOutput(actorId: string, key: string): boolean {
    if (!this.db.isAvailable()) return false;
    const id = outboxKeyId(actorId, key);
    return this.db.prepare('SELECT 1 FROM actor_outbox WHERE id = ?').get(id) !== undefined;
  }

  outputs(actorId: string, statuses?: readonly OutboxStatus[]): Outbox[] {
    if (!this.db.isAvailable()) return [];
    if (statuses?.length === 0) return [];
    const condition = statuses ? ` AND status IN (${statuses.map(() => '?').join(',')})` : '';
    return this.db.prepare(`SELECT * FROM actor_outbox WHERE actor_id = ?${condition} ORDER BY seq ASC`)
      .all(actorId, ...(statuses ?? []))
      .map(hydrateOutbox);
  }

  visibleOutputsWindow(actorId: string, options: { beforeSeq?: number | null; limit: number }): Outbox[] {
    if (!this.db.isAvailable() || options.limit <= 0) return [];
    const clauses = [
      'actor_id = ?',
      "kind IN ('explicit_group', 'system_notice', 'approval_card')",
      "NOT (status = 'dropped' AND (error = ? OR (target_chat_id IS NULL AND kind != 'approval_card')))",
    ];
    const params: (string | number)[] = [actorId, NO_GROUP_SUPPRESSION_ERROR];
    if (options.beforeSeq !== undefined && options.beforeSeq !== null) {
      clauses.push('seq < ?');
      params.push(options.beforeSeq);
    }
    params.push(options.limit);
    return this.db.prepare(`SELECT * FROM actor_outbox WHERE ${clauses.join(' AND ')} ORDER BY seq DESC LIMIT ?`)
      .all(...params)
      .map(hydrateOutbox);
  }

  auditData(actorId: string, retiredBindingErrors: readonly string[], itemLimit = 100): OutboxAuditData {
    if (!this.db.isAvailable()) {
      return { filteredNoGroupCount: 0, retiredBindingCount: 0, failedCount: 0, items: [] };
    }
    const retiredPlaceholders = retiredBindingErrors.map(() => '?').join(',');
    const counts = this.db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN status = 'dropped' AND (error = ? OR (target_chat_id IS NULL AND kind != 'approval_card')) THEN 1 ELSE 0 END), 0) AS filtered_count,
        COALESCE(SUM(CASE WHEN status = 'dropped' AND NOT (error = ? OR (target_chat_id IS NULL AND kind != 'approval_card')) AND error IN (${retiredPlaceholders}) THEN 1 ELSE 0 END), 0) AS retired_count,
        COALESCE(SUM(CASE WHEN status = 'uncertain' OR (status = 'dropped' AND NOT (error = ? OR (target_chat_id IS NULL AND kind != 'approval_card')) AND (error IS NULL OR error NOT IN (${retiredPlaceholders}))) THEN 1 ELSE 0 END), 0) AS failed_count
      FROM actor_outbox
      WHERE actor_id = ? AND status IN ('dropped', 'uncertain')
    `).get(
      NO_GROUP_SUPPRESSION_ERROR,
      NO_GROUP_SUPPRESSION_ERROR,
      ...retiredBindingErrors,
      NO_GROUP_SUPPRESSION_ERROR,
      ...retiredBindingErrors,
      actorId,
    ) as { filtered_count: number; retired_count: number; failed_count: number } | undefined;
    const total = (counts?.filtered_count ?? 0) + (counts?.retired_count ?? 0) + (counts?.failed_count ?? 0);
    if (total === 0) {
      return { filteredNoGroupCount: 0, retiredBindingCount: 0, failedCount: 0, items: [] };
    }
    const rows = this.db.prepare(`
      SELECT id, kind, status, error, target_chat_id, text, created_at
      FROM actor_outbox
      WHERE actor_id = ? AND status IN ('dropped', 'uncertain')
      ORDER BY created_at DESC, id ASC
      LIMIT ?
    `).all(actorId, itemLimit) as Array<{
      id: string;
      kind: OutboxKind;
      status: OutboxStatus;
      error: string | null;
      target_chat_id: string | null;
      text: string;
      created_at: number;
    }>;
    return {
      filteredNoGroupCount: counts?.filtered_count ?? 0,
      retiredBindingCount: counts?.retired_count ?? 0,
      failedCount: counts?.failed_count ?? 0,
      items: rows.map(row => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        error: row.error,
        targetChatId: row.target_chat_id,
        text: row.text,
        createdAt: row.created_at,
      })),
    };
  }

  filteredNoGroupCount(actorId: string): number {
    if (!this.db.isAvailable()) return 0;
    return countRowSchema.parse(
      this.db.prepare(`
        SELECT COUNT(*) AS count
        FROM actor_outbox
        WHERE actor_id = ?
          AND status = 'dropped'
          AND (error = ? OR (target_chat_id IS NULL AND kind != 'approval_card'))
      `).get(actorId, NO_GROUP_SUPPRESSION_ERROR),
    ).count;
  }

  filteredNoGroupCountsByActor(): Map<string, number> {
    const counts = new Map<string, number>();
    if (!this.db.isAvailable()) return counts;
    const rows = this.db.prepare(`
      SELECT actor_id, COUNT(*) AS count
      FROM actor_outbox
      WHERE status = 'dropped'
        AND (error = ? OR (target_chat_id IS NULL AND kind != 'approval_card'))
      GROUP BY actor_id
    `).all(NO_GROUP_SUPPRESSION_ERROR);
    for (const raw of rows) {
      const row = actorCountRowSchema.parse(raw);
      counts.set(row.actor_id, row.count);
    }
    return counts;
  }

  hasOutputs(actorId: string, statuses: readonly OutboxStatus[]): boolean {
    if (!this.db.isAvailable() || !statuses.length) return false;
    return this.db.prepare(
      `SELECT 1 FROM actor_outbox WHERE actor_id = ? AND status IN (${statuses.map(() => '?').join(',')}) LIMIT 1`,
    ).get(actorId, ...statuses) !== undefined;
  }

  hasActionableOutputs(actorId: string, now = Date.now(), approvalBackoffMs = 30_000): boolean {
    if (!this.db.isAvailable()) return false;
    const pendingOrSending = this.db.prepare(
      "SELECT 1 FROM actor_outbox WHERE actor_id = ? AND status IN ('pending', 'sending') LIMIT 1",
    ).get(actorId);
    if (pendingOrSending !== undefined) return true;
    const retryableApproval = this.db.prepare(`
      SELECT 1
      FROM actor_outbox o
      JOIN interrupt_cards c ON c.id = o.interrupt_card_id
      WHERE o.actor_id = ?
        AND o.kind = 'approval_card'
        AND o.status = 'uncertain'
        AND (? - COALESCE(c.last_attempt_at, 0)) >= ?
      LIMIT 1
    `).get(actorId, now, approvalBackoffMs);
    return retryableApproval !== undefined;
  }

  markOutput(id: string, status: OutboxStatus, error: string | null = null): void {
    this.db.prepare('UPDATE actor_outbox SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error, Date.now(), id);
  }

  dropPendingNonApprovalOutputs(actorId: string, reason: string): void {
    this.db.prepare(
      "UPDATE actor_outbox SET status = 'dropped', error = ?, updated_at = ? WHERE actor_id = ? AND status = 'pending' AND kind != 'approval_card'",
    ).run(reason, Date.now(), actorId);
  }

  retirePendingOutputs(actorId: string): void {
    const now = Date.now();
    this.db.prepare("UPDATE actor_outbox SET status = 'dropped', error = '任务群已失效', updated_at = ? WHERE actor_id = ? AND status = 'pending'")
      .run(now, actorId);
    this.db.prepare("UPDATE actor_outbox SET status = 'uncertain', error = '任务群失效前发送结果未知', updated_at = ? WHERE actor_id = ? AND status = 'sending'")
      .run(now, actorId);
  }

  interruptCard(id: string): InterruptCardRecord | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare('SELECT * FROM interrupt_cards WHERE id = ?').get(id);
    return raw ? hydrateCard(raw) : null;
  }

  interruptCardForRequest(
    requestId: string,
    filter?: { actorId?: string; connectionEpoch?: string; groupGeneration?: number },
  ): InterruptCardRecord | null {
    if (!this.db.isAvailable()) return null;
    const clauses = ['request_id = ?'];
    const params: (string | number)[] = [requestId];
    if (filter?.actorId !== undefined) { clauses.push('actor_id = ?'); params.push(filter.actorId); }
    if (filter?.connectionEpoch !== undefined) { clauses.push('connection_epoch = ?'); params.push(filter.connectionEpoch); }
    if (filter?.groupGeneration !== undefined) { clauses.push('group_generation = ?'); params.push(filter.groupGeneration); }
    const raw = this.db.prepare(`SELECT * FROM interrupt_cards WHERE ${clauses.join(' AND ')} ORDER BY updated_at DESC, rowid DESC LIMIT 1`)
      .get(...params);
    return raw ? hydrateCard(raw) : null;
  }

  interruptCards(): InterruptCardRecord[] {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare('SELECT * FROM interrupt_cards ORDER BY rowid ASC').all().map(hydrateCard);
  }

  openInterruptCardsForActor(actorId: string): InterruptCardRecord[] {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare(
      "SELECT * FROM interrupt_cards WHERE actor_id = ? AND status IN ('queued', 'pending') ORDER BY rowid ASC",
    ).all(actorId).map(hydrateCard);
  }

  allOpenInterruptCardsByActor(): Map<string, InterruptCardRecord[]> {
    const map = new Map<string, InterruptCardRecord[]>();
    if (!this.db.isAvailable()) return map;
    const rows = this.db.prepare(
      "SELECT * FROM interrupt_cards WHERE status IN ('queued', 'pending') ORDER BY rowid ASC",
    ).all();
    for (const raw of rows) {
      const card = hydrateCard(raw);
      const list = map.get(card.taskId);
      if (list) list.push(card);
      else map.set(card.taskId, [card]);
    }
    return map;
  }

  dropApprovalOutboxForCard(cardId: string, reason: string): void {
    this.db.prepare(
      "UPDATE actor_outbox SET status = 'dropped', error = ?, updated_at = ? WHERE interrupt_card_id = ? AND status IN ('pending', 'uncertain')",
    ).run(reason, Date.now(), cardId);
  }

  recordApprovalAttempt(cardId: string, attemptAt: number): void {
    this.db.prepare('UPDATE interrupt_cards SET last_attempt_at = ?, updated_at = ? WHERE id = ?')
      .run(attemptAt, attemptAt, cardId);
  }

  saveInterruptCard(record: InterruptCardRecord): void {
    const card = interruptCardRecordSchema.parse(record);
    this.db.prepare(`
      INSERT INTO interrupt_cards (
        id, actor_id, request_id, connection_epoch, group_generation,
        thread_id, turn_id, chat_id, owner_id, request_json,
        card_id, message_id, sequence, uuid, status,
        expires_at, fingerprint, receipt, last_attempt_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        request_id = excluded.request_id,
        chat_id = excluded.chat_id,
        request_json = excluded.request_json,
        card_id = excluded.card_id,
        message_id = excluded.message_id,
        sequence = excluded.sequence,
        uuid = excluded.uuid,
        status = excluded.status,
        expires_at = excluded.expires_at,
        fingerprint = excluded.fingerprint,
        receipt = excluded.receipt,
        last_attempt_at = excluded.last_attempt_at,
        updated_at = excluded.updated_at
    `).run(
      card.id, card.taskId, card.requestId, card.connectionEpoch, card.groupGeneration,
      card.threadId, card.turnId, card.chatId, card.ownerId, JSON.stringify(card.request),
      card.cardId, card.messageId, card.sequence, card.uuid, card.status,
      card.expiresAt, card.fingerprint, card.receipt, card.lastAttemptAt, card.updatedAt,
    );
  }

  updateInterruptCard(id: string, patch: Partial<InterruptCardRecord>): InterruptCardRecord {
    const current = this.interruptCard(id);
    if (!current) throw new Error('Unknown Feishu card');
    const next = interruptCardRecordSchema.parse({ ...current, ...patch, id: current.id, updatedAt: Date.now() });
    if (next.sequence < current.sequence) throw new Error('Feishu CardKit update sequence is out of order');
    const terminal = new Set(['confirmed', 'rejected', 'expired', 'failed', 'closed', 'uncertain']);
    if (terminal.has(current.status) && next.status !== current.status) {
      throw new Error('Feishu card cannot leave its terminal state');
    }
    this.saveInterruptCard(next);
    return next;
  }

  approvalKey(action: ApprovalAction): string {
    return `approval:${action.taskId}:${action.epoch}:${action.requestId}`;
  }

  queueApproval(action: ApprovalAction): boolean {
    const id = this.approvalKey(action);
    const now = Date.now();
    return this.db.prepare(`
      INSERT OR IGNORE INTO approval_actions (
        id, actor_id, thread_id, turn_id, request_id, connection_epoch,
        decision, chat_id, sender_id, card_id, message_id, status, error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)
    `).run(
      id,
      action.taskId,
      action.threadId,
      action.turnId,
      action.requestId,
      action.epoch,
      action.decision,
      action.chatId,
      action.senderId,
      action.cardId ?? null,
      action.messageId ?? null,
      now,
      now,
    ).changes > 0;
  }

  approvals(actorId: string): ApprovalActionRow[] {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare('SELECT * FROM approval_actions WHERE actor_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(actorId)
      .map(raw => {
        const row = approvalActionRowSchema.parse(raw);
        return {
          id: row.id,
          action: approvalActionSchema.parse({
            id: row.id,
            taskId: row.actor_id,
            threadId: row.thread_id,
            turnId: row.turn_id,
            requestId: row.request_id,
            decision: row.decision,
            chatId: row.chat_id,
            senderId: row.sender_id,
            epoch: row.connection_epoch,
            ...(row.card_id !== null ? { cardId: row.card_id } : {}),
            ...(row.message_id !== null ? { messageId: row.message_id } : {}),
          }),
          status: row.status,
          error: row.error,
        };
      });
  }

  markApproval(id: string, status: 'processing' | 'confirmed' | 'uncertain' | 'rejected', error: string | null = null): void {
    this.db.prepare('UPDATE approval_actions SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error, Date.now(), id);
  }

  latestExplicitGroupByActor(actorIds?: readonly string[]): Map<string, { text: string; createdAt: number }> {
    const map = new Map<string, { text: string; createdAt: number }>();
    if (!this.db.isAvailable()) return map;
    if (actorIds && actorIds.length > 0) {
      const stmt = this.db.prepare(`
        SELECT text, created_at
        FROM actor_outbox
        WHERE actor_id = ?
          AND status IN ('sent', 'pending', 'sending', 'uncertain')
          AND kind = 'explicit_group'
        ORDER BY seq DESC
        LIMIT 1
      `);
      for (const actorId of actorIds) {
        const row = stmt.get(actorId) as { text: string; created_at: number } | undefined;
        if (row) map.set(actorId, { text: row.text, createdAt: row.created_at });
      }
      return map;
    }
    const rows = this.db.prepare(`
      SELECT o.actor_id, o.text, o.created_at
      FROM actor_outbox o
      INNER JOIN (
        SELECT actor_id, MAX(seq) AS max_seq
        FROM actor_outbox
        WHERE kind = 'explicit_group' AND status != 'dropped'
        GROUP BY actor_id
      ) latest ON latest.actor_id = o.actor_id AND latest.max_seq = o.seq
    `).all() as Array<{ actor_id: string; text: string; created_at: number }>;
    for (const row of rows) {
      map.set(row.actor_id, { text: row.text, createdAt: row.created_at });
    }
    return map;
  }

  recentWorkbenchOutputs(sinceMs: number, limit = 30): Array<{
    id: string;
    actorId: string;
    kind: OutboxKind;
    status: OutboxStatus;
    error: string | null;
    text: string;
    createdAt: number;
    updatedAt: number;
  }> {
    if (!this.db.isAvailable() || limit <= 0) return [];
    const rows = this.db.prepare(`
      SELECT id, actor_id, kind, status, error, text, created_at, updated_at, seq FROM (
        SELECT id, actor_id, kind, status, error, text, created_at, updated_at, seq
        FROM actor_outbox
        WHERE id >= 'dashboard-decision-mirror:' AND id < 'dashboard-decision-mirror;' AND created_at >= ?
        UNION ALL
        SELECT id, actor_id, kind, status, error, text, created_at, updated_at, seq
        FROM actor_outbox
        WHERE id >= 'dashboard-lifecycle:' AND id < 'dashboard-lifecycle;' AND created_at >= ?
        UNION ALL
        SELECT id, actor_id, kind, status, error, text, created_at, updated_at, seq
        FROM actor_outbox
        WHERE id >= 'dashboard-mirror:' AND id < 'dashboard-mirror;' AND created_at >= ?
      )
      ORDER BY created_at DESC, seq DESC
      LIMIT ?
    `).all(sinceMs, sinceMs, sinceMs, limit) as Array<{
      id: string;
      actor_id: string;
      kind: OutboxKind;
      status: OutboxStatus;
      error: string | null;
      text: string;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map(row => ({
      id: row.id,
      actorId: row.actor_id,
      kind: row.kind,
      status: row.status,
      error: row.error,
      text: row.text,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  recentWorkbenchApprovals(sinceMs: number, limit = 30): Array<{
    id: string;
    actorId: string;
    requestId: string;
    decision: 'approve' | 'reject';
    senderId: string;
    status: ApprovalActionRow['status'];
    error: string | null;
    createdAt: number;
    updatedAt: number;
  }> {
    if (!this.db.isAvailable() || limit <= 0) return [];
    const rows = this.db.prepare(`
      SELECT id, actor_id, request_id, decision, sender_id, status, error, created_at, updated_at
      FROM approval_actions
      WHERE sender_id LIKE 'dashboard:operator:%' AND created_at >= ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(sinceMs, limit) as Array<{
      id: string;
      actor_id: string;
      request_id: string;
      decision: 'approve' | 'reject';
      sender_id: string;
      status: ApprovalActionRow['status'];
      error: string | null;
      created_at: number;
      updated_at: number;
    }>;
    return rows.map(row => ({
      id: row.id,
      actorId: row.actor_id,
      requestId: row.request_id,
      decision: row.decision,
      senderId: row.sender_id,
      status: row.status,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }
}
