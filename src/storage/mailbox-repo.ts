import { z } from 'zod';
import {
  attachmentSchema,
  incomingSchema,
  inputProvenanceSchema,
  mailboxOriginFromProvenance,
  reminderSchema,
  replyTargetSchema,
  type Attachment,
  type IncomingMessage,
  type InputProvenance,
  type Reminder,
  type Task,
} from '../domain.js';
import type { ActorRepository } from './actor-repo.js';
import type { ControlPlaneDatabase } from './database.js';

export type MailboxStatus = 'pending' | 'delivering' | 'delivered' | 'failed' | 'uncertain' | 'held' | 'dropped';
export type MailboxOrigin = 'user' | 'source' | 'resume';

export interface Inbox {
  seq: number;
  id: string;
  task_id: string;
  status: MailboxStatus;
  origin: MailboxOrigin;
  error: string | null;
  message: IncomingMessage;
  provenance: InputProvenance;
  requestId: string | null;
}

export type InboxFilter = { statuses?: readonly MailboxStatus[]; origin?: MailboxOrigin };

export interface UncertainBarrierReleaseResult {
  actorId: string;
  releasedCount: number;
  resumedHeldCount: number;
  status: Task['status'];
  executionStatus: Task['executionStatus'];
}

const mailboxRowSchema = z.object({
  seq: z.number(),
  id: z.string(),
  actor_id: z.string(),
  provenance_kind: z.enum(['user', 'decision_resolution', 'agent_message', 'agent', 'github_issue', 'github_comment', 'reminder', 'recovery']),
  sender_id: z.string(),
  source_chat_id: z.string().nullable(),
  chat_type: z.enum(['group', 'p2p']),
  from_actor_id: z.string().nullable(),
  text: z.string(),
  reply_to_json: z.string().nullable(),
  provenance_json: z.string(),
  associated_request_id: z.string().nullable(),
  status: z.enum(['pending', 'delivering', 'delivered', 'failed', 'uncertain', 'held', 'dropped']),
  error: z.string().nullable(),
  created_at: z.number(),
  updated_at: z.number(),
});

const attachmentRowSchema = z.object({
  mailbox_item_id: z.string(),
  ordinal: z.number(),
  attachment_key: z.string(),
  name: z.string(),
  kind: z.enum(['image', 'file']),
  local_path: z.string().nullable(),
  size_bytes: z.number().nullable(),
  sha256: z.string().nullable(),
  downloaded_at: z.number().nullable(),
});

const reminderRowSchema = z.object({
  id: z.string(),
  project_id: z.string(),
  actor_id: z.string(),
  request_id: z.string(),
  due_at: z.number(),
  text: z.string(),
  status: z.enum(['scheduled', 'fired', 'cancelled']),
  created_at: z.number(),
  fired_at: z.number().nullable(),
  cancelled_at: z.number().nullable(),
});

const countRow = z.object({ count: z.number() });
const sequenceRow = z.object({ seq: z.number() });

export interface DownloadedAttachmentRecord {
  path: string;
  name: string;
  size: number;
  sha256: string;
  downloadedAt: number;
}

function originFilterClause(origin: MailboxOrigin): string {
  if (origin === 'user') return "provenance_kind IN ('user', 'decision_resolution')";
  if (origin === 'resume') return "provenance_kind = 'recovery'";
  return "provenance_kind NOT IN ('user', 'decision_resolution', 'recovery')";
}

function hydrateReminder(raw: unknown): Reminder {
  const row = reminderRowSchema.parse(raw);
  const base = {
    id: row.id,
    projectId: row.project_id,
    taskId: row.actor_id,
    requestId: row.request_id,
    dueAt: row.due_at,
    text: row.text,
    createdAt: row.created_at,
  };
  if (row.status === 'fired') {
    return reminderSchema.parse({ ...base, status: 'fired', firedAt: row.fired_at });
  }
  if (row.status === 'cancelled') {
    return reminderSchema.parse({ ...base, status: 'cancelled', cancelledAt: row.cancelled_at });
  }
  return reminderSchema.parse({ ...base, status: 'scheduled' });
}

export class MailboxRepository {
  constructor(
    private readonly db: ControlPlaneDatabase,
    private readonly actors: ActorRepository,
    private readonly onActorMessage?: (actorId: string) => void,
  ) {}

  private loadAttachmentsForItems(ids: string[]): Map<string, Attachment[]> {
    const map = new Map<string, Attachment[]>();
    if (!ids.length) return map;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.prepare(
      `SELECT mailbox_item_id, ordinal, attachment_key, name, kind, local_path, size_bytes, sha256, downloaded_at
       FROM mailbox_attachments
       WHERE mailbox_item_id IN (${placeholders})
       ORDER BY mailbox_item_id, ordinal ASC`,
    ).all(...ids);
    for (const raw of rows) {
      const row = attachmentRowSchema.parse(raw);
      const list = map.get(row.mailbox_item_id) ?? [];
      list.push(attachmentSchema.parse({ key: row.attachment_key, name: row.name, kind: row.kind }));
      map.set(row.mailbox_item_id, list);
    }
    return map;
  }

  private hydrateRows(rawRows: unknown[]): Inbox[] {
    const rows = rawRows.map(raw => mailboxRowSchema.parse(raw));
    const attachmentsByItem = this.loadAttachmentsForItems(rows.map(row => row.id));
    return rows.map(row => {
      const replyTo = row.reply_to_json !== null ? replyTargetSchema.parse(JSON.parse(row.reply_to_json)) : undefined;
      const message = incomingSchema.parse({
        id: row.id,
        chatId: row.source_chat_id ?? '',
        senderId: row.sender_id,
        text: row.text,
        attachments: attachmentsByItem.get(row.id) ?? [],
        createdAt: row.created_at,
        chatType: row.chat_type,
        ...(replyTo ? { replyTo } : {}),
      });
      const provenance = inputProvenanceSchema.parse(JSON.parse(row.provenance_json));
      return {
        seq: row.seq,
        id: row.id,
        task_id: row.actor_id,
        status: row.status,
        origin: mailboxOriginFromProvenance(row.provenance_kind),
        error: row.error,
        message,
        provenance,
        requestId: row.associated_request_id,
      };
    });
  }

  pendingForActor(actorId: string): Inbox[] {
    const completion = this.actors.readCompletion(actorId).completionHistory.at(-1);
    const retained = new Set(completion?.pendingInputIds);
    return this.inputs(actorId, { statuses: ['pending', 'delivering', 'uncertain', 'held', 'failed'] })
      .filter(input => !completion || input.seq > completion.inboxSequence || retained.has(input.id)
        || input.status === 'delivering' || input.status === 'uncertain');
  }

  receive(actorId: string, message: IncomingMessage, origin: MailboxOrigin = 'user', provenance?: InputProvenance): boolean {
    const actor = this.actors.task(actorId);
    if (origin === 'user' && provenance === undefined && actor.chatId !== null && message.chatId !== actor.chatId) {
      return false;
    }
    const facts: InputProvenance = provenance ?? (origin === 'user'
      ? { kind: 'user', message }
      : { kind: 'recovery', previousTurnId: actor.turnId ?? 'unbound' });
    const candidateFromActor = facts.kind === 'agent_message'
      ? facts.fromTaskId
      : facts.kind === 'agent'
        ? facts.taskId
        : null;
    const fromActorId = candidateFromActor && this.actors.findTask(candidateFromActor) ? candidateFromActor : null;
    const now = Date.now();
    return this.db.transaction(() => {
      const inserted = this.db.prepare(`
        INSERT OR IGNORE INTO actor_mailbox (
          id, actor_id, provenance_kind, sender_id, source_chat_id, chat_type,
          from_actor_id, text, reply_to_json, provenance_json, associated_request_id,
          status, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'pending', NULL, ?, ?)
      `).run(
        message.id,
        actorId,
        facts.kind,
        message.senderId,
        message.chatId || null,
        message.chatType,
        fromActorId,
        message.text,
        message.replyTo ? JSON.stringify(message.replyTo) : null,
        JSON.stringify(facts),
        message.createdAt,
        now,
      ).changes > 0;
      if (inserted && message.attachments.length > 0) {
        const insertAttachment = this.db.prepare(`
          INSERT INTO mailbox_attachments (mailbox_item_id, ordinal, attachment_key, name, kind)
          VALUES (?, ?, ?, ?, ?)
        `);
        message.attachments.forEach((attachment, index) => {
          insertAttachment.run(message.id, index, attachment.key, attachment.name, attachment.kind);
        });
      }
      if (inserted && this.onActorMessage) {
        const notify = this.onActorMessage;
        this.db.afterCommit(() => notify(actorId));
      }
      return inserted;
    });
  }

  inputs(actorId: string, filter: InboxFilter = {}): Inbox[] {
    if (!this.db.isAvailable()) return [];
    const clauses = ['actor_id = ?'];
    const params: (string | number)[] = [actorId];
    if (filter.statuses) {
      if (!filter.statuses.length) return [];
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
      params.push(...filter.statuses);
    }
    if (filter.origin) {
      clauses.push(originFilterClause(filter.origin));
    }
    const rows = this.db.prepare(`SELECT * FROM actor_mailbox WHERE ${clauses.join(' AND ')} ORDER BY seq ASC`).all(...params);
    return this.hydrateRows(rows);
  }

  hasInputs(actorId: string, filter: InboxFilter): boolean {
    if (!this.db.isAvailable()) return false;
    const clauses = ['actor_id = ?'];
    const params: (string | number)[] = [actorId];
    if (filter.statuses) {
      if (!filter.statuses.length) return false;
      clauses.push(`status IN (${filter.statuses.map(() => '?').join(',')})`);
      params.push(...filter.statuses);
    }
    if (filter.origin) {
      clauses.push(originFilterClause(filter.origin));
    }
    return this.db.prepare(`SELECT 1 FROM actor_mailbox WHERE ${clauses.join(' AND ')} LIMIT 1`).get(...params) !== undefined;
  }

  input(actorId: string, id: string): Inbox | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT * FROM actor_mailbox WHERE actor_id = ? AND id = ?').get(actorId, id);
    return row ? this.hydrateRows([row])[0] ?? null : null;
  }

  inputSequence(actorId: string): number {
    if (!this.db.isAvailable()) return 0;
    return sequenceRow.parse(this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM actor_mailbox WHERE actor_id = ?').get(actorId)).seq;
  }

  associateRequest(id: string, actorId: string, requestId: string): void {
    const result = this.db.prepare('UPDATE actor_mailbox SET associated_request_id = ?, updated_at = ? WHERE id = ? AND actor_id = ?')
      .run(requestId, Date.now(), id, actorId);
    if (result.changes !== 1) throw new Error('Unknown inbox input');
  }

  markInput(id: string, status: MailboxStatus, error: string | null = null): void {
    this.db.prepare('UPDATE actor_mailbox SET status = ?, error = ?, updated_at = ? WHERE id = ?')
      .run(status, error, Date.now(), id);
  }

  retryFailedInput(actorId: string, inputId: string): Inbox {
    return this.db.transaction(() => {
      const item = this.input(actorId, inputId);
      if (!item || item.status !== 'failed') {
        throw new Error('Only confirmed undelivered attachments can be retried');
      }
      this.markInput(inputId, 'pending');
      return this.input(actorId, inputId)!;
    });
  }

  releaseUncertainInputs(actorId: string, reason: string): number {
    return Number(this.db.prepare(
      "UPDATE actor_mailbox SET status = 'dropped', error = ?, updated_at = ? WHERE actor_id = ? AND status IN ('delivering', 'uncertain')",
    ).run(reason, Date.now(), actorId).changes);
  }

  releaseUncertainBarrier(actorId: string, reason = 'Operator released uncertain delivery barrier'): UncertainBarrierReleaseResult {
    return this.db.transaction(() => {
      const task = this.actors.task(actorId);
      const releasedCount = this.releaseUncertainInputs(task.id, reason);
      if (releasedCount === 0) {
        return {
          actorId: task.id,
          releasedCount: 0,
          resumedHeldCount: 0,
          status: task.status,
          executionStatus: task.executionStatus,
        };
      }
      if (task.status === 'failed' || task.executionStatus === 'unknown') {
        task.status = task.threadId ? 'idle' : 'pending';
        task.executionStatus = task.threadId ? 'idle' : 'unbound';
        task.reason = null;
        task.recovery = { attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null };
        task.updatedAt = Date.now();
        this.actors.saveTask(task);
      }
      const resumedHeldCount = task.status === 'paused'
        ? 0
        : Number(this.db.prepare(
          "UPDATE actor_mailbox SET status = 'pending', error = NULL, updated_at = ? WHERE actor_id = ? AND status = 'held'",
        ).run(Date.now(), task.id).changes);
      return {
        actorId: task.id,
        releasedCount,
        resumedHeldCount,
        status: task.status,
        executionStatus: task.executionStatus,
      };
    });
  }

  loadAttachmentDownloads(mailboxItemIds: readonly string[]): Map<string, Map<string, DownloadedAttachmentRecord>> {
    const result = new Map<string, Map<string, DownloadedAttachmentRecord>>();
    if (!this.db.isAvailable() || !mailboxItemIds.length) return result;
    const chunkSize = 500;
    for (let offset = 0; offset < mailboxItemIds.length; offset += chunkSize) {
      const chunk = mailboxItemIds.slice(offset, offset + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT mailbox_item_id, ordinal, attachment_key, name, kind, local_path, size_bytes, sha256, downloaded_at
        FROM mailbox_attachments
        WHERE mailbox_item_id IN (${placeholders}) AND local_path IS NOT NULL
        ORDER BY mailbox_item_id, ordinal ASC
      `).all(...chunk);
      for (const raw of rows) {
        const row = attachmentRowSchema.parse(raw);
        if (!row.local_path || row.size_bytes === null || !row.sha256 || row.downloaded_at === null) continue;
        let byKey = result.get(row.mailbox_item_id);
        if (!byKey) {
          byKey = new Map();
          result.set(row.mailbox_item_id, byKey);
        }
        byKey.set(row.attachment_key, {
          path: row.local_path,
          name: row.name,
          size: row.size_bytes,
          sha256: row.sha256,
          downloadedAt: row.downloaded_at,
        });
      }
    }
    return result;
  }

  findDownloadedAttachmentByKey(attachmentKey: string): DownloadedAttachmentRecord | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare(`
      SELECT mailbox_item_id, ordinal, attachment_key, name, kind, local_path, size_bytes, sha256, downloaded_at
      FROM mailbox_attachments
      WHERE attachment_key = ? AND local_path IS NOT NULL
      ORDER BY downloaded_at DESC
      LIMIT 1
    `).get(attachmentKey);
    if (!raw) return null;
    const row = attachmentRowSchema.parse(raw);
    if (!row.local_path || row.size_bytes === null || !row.sha256 || row.downloaded_at === null) return null;
    return {
      path: row.local_path,
      name: row.name,
      size: row.size_bytes,
      sha256: row.sha256,
      downloadedAt: row.downloaded_at,
    };
  }

  listActorDownloadedImages(actorId: string, limit = 100): Array<{ attachment: Attachment; downloaded: DownloadedAttachmentRecord }> {
    if (!this.db.isAvailable()) return [];
    const rows = this.db.prepare(`
      SELECT a.mailbox_item_id, a.ordinal, a.attachment_key, a.name, a.kind, a.local_path, a.size_bytes, a.sha256, a.downloaded_at
      FROM mailbox_attachments a
      JOIN actor_mailbox m ON m.id = a.mailbox_item_id
      WHERE m.actor_id = ? AND a.kind = 'image' AND a.local_path IS NOT NULL
      ORDER BY a.downloaded_at DESC, a.ordinal ASC
      LIMIT ?
    `).all(actorId, limit);
    const items: Array<{ attachment: Attachment; downloaded: DownloadedAttachmentRecord }> = [];
    for (const raw of rows) {
      const row = attachmentRowSchema.parse(raw);
      if (!row.local_path || row.size_bytes === null || !row.sha256 || row.downloaded_at === null) continue;
      items.push({
        attachment: attachmentSchema.parse({ key: row.attachment_key, name: row.name, kind: row.kind }),
        downloaded: {
          path: row.local_path,
          name: row.name,
          size: row.size_bytes,
          sha256: row.sha256,
          downloadedAt: row.downloaded_at,
        },
      });
    }
    return items;
  }

  attachmentDownload(mailboxItemId: string, attachmentKey: string): DownloadedAttachmentRecord | null {
    if (!this.db.isAvailable()) return null;
    const raw = this.db.prepare(`
      SELECT mailbox_item_id, ordinal, attachment_key, name, kind, local_path, size_bytes, sha256, downloaded_at
      FROM mailbox_attachments
      WHERE mailbox_item_id = ? AND attachment_key = ? AND local_path IS NOT NULL
      LIMIT 1
    `).get(mailboxItemId, attachmentKey);
    if (!raw) return null;
    const row = attachmentRowSchema.parse(raw);
    if (!row.local_path || row.size_bytes === null || !row.sha256 || row.downloaded_at === null) return null;
    return {
      path: row.local_path,
      name: row.name,
      size: row.size_bytes,
      sha256: row.sha256,
      downloadedAt: row.downloaded_at,
    };
  }

  markAttachmentDownloaded(mailboxItemId: string, attachmentKey: string, info: { path: string; size: number; sha256: string; downloadedAt?: number }): void {
    this.db.prepare(`
      UPDATE mailbox_attachments
      SET local_path = ?, size_bytes = ?, sha256 = ?, downloaded_at = ?
      WHERE mailbox_item_id = ? AND attachment_key = ?
    `).run(info.path, info.size, info.sha256, info.downloadedAt ?? Date.now(), mailboxItemId, attachmentKey);
  }

  scheduleReminder(reminder: Extract<Reminder, { status: 'scheduled' }>): Reminder {
    this.db.prepare(`
      INSERT OR IGNORE INTO actor_reminders (
        id, project_id, actor_id, request_id, due_at, text, status, created_at, fired_at, cancelled_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'scheduled', ?, NULL, NULL)
    `).run(
      reminder.id,
      reminder.projectId,
      reminder.taskId,
      reminder.requestId,
      reminder.dueAt,
      reminder.text,
      reminder.createdAt,
    );
    const row = this.db.prepare('SELECT * FROM actor_reminders WHERE project_id = ? AND actor_id = ? AND request_id = ?')
      .get(reminder.projectId, reminder.taskId, reminder.requestId);
    if (!row) throw new Error('Reminder identity conflicts with an existing reminder');
    const current = hydrateReminder(row);
    if (current.dueAt !== reminder.dueAt || current.text !== reminder.text) {
      throw new Error('Reminder request ID already has different content');
    }
    return current;
  }

  reminder(owner: { projectId: string; taskId: string; reminderId: string }): Reminder | null {
    if (!this.db.isAvailable()) return null;
    const row = this.db.prepare('SELECT * FROM actor_reminders WHERE project_id = ? AND actor_id = ? AND id = ?')
      .get(owner.projectId, owner.taskId, owner.reminderId);
    return row ? hydrateReminder(row) : null;
  }

  scheduledReminders(): Reminder[] {
    if (!this.db.isAvailable()) return [];
    return this.db.prepare(
      "SELECT * FROM actor_reminders WHERE status = 'scheduled' ORDER BY due_at ASC, id ASC",
    ).all().map(hydrateReminder);
  }

  reminders(owner: { projectId: string; taskId: string; offset: number; limit: number }) {
    if (!this.db.isAvailable()) {
      return { reminders: [] as Reminder[], total: 0, offset: owner.offset, limit: owner.limit, nextOffset: null as number | null };
    }
    const total = countRow.parse(
      this.db.prepare('SELECT COUNT(*) AS count FROM actor_reminders WHERE project_id = ? AND actor_id = ?')
        .get(owner.projectId, owner.taskId),
    ).count;
    const reminders = this.db.prepare('SELECT * FROM actor_reminders WHERE project_id = ? AND actor_id = ? ORDER BY due_at ASC, id ASC LIMIT ? OFFSET ?')
      .all(owner.projectId, owner.taskId, owner.limit, owner.offset)
      .map(hydrateReminder);
    return {
      reminders,
      total,
      offset: owner.offset,
      limit: owner.limit,
      nextOffset: owner.offset + reminders.length < total ? owner.offset + reminders.length : null,
    };
  }

  cancelReminder(owner: { projectId: string; taskId: string; reminderId: string }, cancelledAt: number): Reminder {
    const current = this.reminder(owner);
    if (!current) throw new Error('Unknown reminder for this task');
    if (current.status !== 'scheduled') return current;
    this.db.prepare(`
      UPDATE actor_reminders
      SET status = 'cancelled', cancelled_at = ?
      WHERE id = ? AND project_id = ? AND actor_id = ? AND status = 'scheduled'
    `).run(cancelledAt, current.id, owner.projectId, owner.taskId);
    const result = this.reminder(owner);
    if (!result) throw new Error('Unknown reminder for this task');
    return result;
  }

  fireDueReminders(now: number, limit = 100): Reminder[] {
    if (!this.db.isAvailable()) return [];
    return this.db.transaction(() => {
      const due = this.db.prepare("SELECT * FROM actor_reminders WHERE status = 'scheduled' AND due_at <= ? ORDER BY due_at ASC, id ASC LIMIT ?")
        .all(now, limit)
        .map(hydrateReminder);
      return due.map(reminder => {
        if (reminder.status !== 'scheduled') throw new Error('Due reminder is not scheduled');
        const actor = this.actors.task(reminder.taskId);
        const received = this.receive(
          actor.id,
          {
            id: `reminder-input:${reminder.id}`,
            chatId: actor.chatId ?? '',
            senderId: 'runtime:reminder',
            chatType: 'group',
            text: `Self-reminder.\n${reminder.text}`,
            attachments: [],
            createdAt: now,
          },
          'source',
          { kind: 'reminder', projectId: reminder.projectId, taskId: reminder.taskId, reminderId: reminder.id, dueAt: reminder.dueAt },
        );
        if (!received) throw new Error('Reminder input already exists without its fired state');
        this.db.prepare("UPDATE actor_reminders SET status = 'fired', fired_at = ? WHERE id = ? AND status = 'scheduled'")
          .run(now, reminder.id);
        return reminderSchema.parse({ ...reminder, status: 'fired', firedAt: now });
      });
    });
  }
}
