import { z } from 'zod';
import { sanitizeSecretText } from '../security.js';
import type { ControlPlaneDatabase } from './database.js';

export const projectStatusSurfaceStateSchema = z.enum(['provisioning', 'active', 'rotating', 'degraded']);
export type ProjectStatusSurfaceState = z.infer<typeof projectStatusSurfaceStateSchema>;

export const projectStatusSurfaceTierSchema = z.enum(['urgent', 'active', 'pending', 'idle']);
export type ProjectStatusSurfaceTier = z.infer<typeof projectStatusSurfaceTierSchema>;

export const projectStatusSurfaceRecordSchema = z.strictObject({
  projectId: z.string().min(1),
  chatId: z.string().min(1),
  groupGeneration: z.number().int().nonnegative(),
  cardId: z.string().min(1).nullable(),
  messageId: z.string().min(1).nullable(),
  cardCreatedAt: z.number().int().nullable(),
  cardExpiresAt: z.number().int().nullable(),
  sequence: z.number().int().nonnegative(),
  lastDigest: z.string().nullable(),
  lastUrgencyTier: projectStatusSurfaceTierSchema.nullable(),
  lastSyncedAt: z.number().int().nullable(),
  pinnedMessageId: z.string().nullable(),
  state: projectStatusSurfaceStateSchema,
  consecutiveFailures: z.number().int().nonnegative(),
  nextRetryAt: z.number().int().nullable(),
  lastError: z.string().nullable(),
  updatedAt: z.number().int(),
}).refine(
  record => (record.cardId === null && record.messageId === null && record.cardCreatedAt === null && record.cardExpiresAt === null)
    || (record.cardId !== null && record.messageId !== null && record.cardCreatedAt !== null && record.cardExpiresAt !== null),
  'Card metadata fields must all be null or all be non-null',
);

export type ProjectStatusSurfaceRecord = z.infer<typeof projectStatusSurfaceRecordSchema>;

const statusSurfaceRowSchema = z.object({
  project_id: z.string(),
  chat_id: z.string(),
  group_generation: z.number(),
  card_id: z.string().nullable(),
  message_id: z.string().nullable(),
  card_created_at: z.number().nullable(),
  card_expires_at: z.number().nullable(),
  sequence: z.number(),
  last_digest: z.string().nullable(),
  last_urgency_tier: projectStatusSurfaceTierSchema.nullable(),
  last_synced_at: z.number().nullable(),
  pinned_message_id: z.string().nullable(),
  state: projectStatusSurfaceStateSchema,
  consecutive_failures: z.number(),
  next_retry_at: z.number().nullable(),
  last_error: z.string().nullable(),
  updated_at: z.number(),
});

function hydrateStatusSurface(raw: unknown): ProjectStatusSurfaceRecord {
  const row = statusSurfaceRowSchema.parse(raw);
  return projectStatusSurfaceRecordSchema.parse({
    projectId: row.project_id,
    chatId: row.chat_id,
    groupGeneration: row.group_generation,
    cardId: row.card_id,
    messageId: row.message_id,
    cardCreatedAt: row.card_created_at,
    cardExpiresAt: row.card_expires_at,
    sequence: row.sequence,
    lastDigest: row.last_digest,
    lastUrgencyTier: row.last_urgency_tier,
    lastSyncedAt: row.last_synced_at,
    pinnedMessageId: row.pinned_message_id,
    state: row.state,
    consecutiveFailures: row.consecutive_failures,
    nextRetryAt: row.next_retry_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  });
}

export class StatusSurfaceRepository {
  constructor(private readonly db: ControlPlaneDatabase) {}

  private hasTable(): boolean {
    if (!this.db.isAvailable()) return false;
    return this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='project_status_surfaces'").get() !== undefined;
  }

  get(projectId: string): ProjectStatusSurfaceRecord | null {
    if (!this.hasTable()) return null;
    const raw = this.db.prepare('SELECT * FROM project_status_surfaces WHERE project_id = ?').get(projectId);
    return raw ? hydrateStatusSurface(raw) : null;
  }

  list(): ProjectStatusSurfaceRecord[] {
    if (!this.hasTable()) return [];
    return this.db.prepare('SELECT * FROM project_status_surfaces ORDER BY project_id ASC')
      .all()
      .map(hydrateStatusSurface);
  }

  upsert(record: ProjectStatusSurfaceRecord): ProjectStatusSurfaceRecord {
    const parsed = projectStatusSurfaceRecordSchema.parse(record);
    const sanitizedError = parsed.lastError !== null ? sanitizeSecretText(parsed.lastError) : null;
    this.db.prepare(`
      INSERT INTO project_status_surfaces (
        project_id, chat_id, group_generation, card_id, message_id,
        card_created_at, card_expires_at, sequence, last_digest, last_urgency_tier,
        last_synced_at, pinned_message_id, state, consecutive_failures, next_retry_at,
        last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(project_id) DO UPDATE SET
        chat_id = excluded.chat_id,
        group_generation = excluded.group_generation,
        card_id = excluded.card_id,
        message_id = excluded.message_id,
        card_created_at = excluded.card_created_at,
        card_expires_at = excluded.card_expires_at,
        sequence = excluded.sequence,
        last_digest = excluded.last_digest,
        last_urgency_tier = excluded.last_urgency_tier,
        last_synced_at = excluded.last_synced_at,
        pinned_message_id = excluded.pinned_message_id,
        state = excluded.state,
        consecutive_failures = excluded.consecutive_failures,
        next_retry_at = excluded.next_retry_at,
        last_error = excluded.last_error,
        updated_at = excluded.updated_at
    `).run(
      parsed.projectId,
      parsed.chatId,
      parsed.groupGeneration,
      parsed.cardId,
      parsed.messageId,
      parsed.cardCreatedAt,
      parsed.cardExpiresAt,
      parsed.sequence,
      parsed.lastDigest,
      parsed.lastUrgencyTier,
      parsed.lastSyncedAt,
      parsed.pinnedMessageId,
      parsed.state,
      parsed.consecutiveFailures,
      parsed.nextRetryAt,
      sanitizedError,
      parsed.updatedAt,
    );
    return { ...parsed, lastError: sanitizedError };
  }

  reserveNextSequence(projectId: string, updatedAt = Date.now()): number {
    return this.db.transaction(() => {
      const result = this.db.prepare(
        'UPDATE project_status_surfaces SET sequence = sequence + 1, updated_at = ? WHERE project_id = ?',
      ).run(updatedAt, projectId);
      if (result.changes === 0) {
        throw new Error(`Status surface not found for project ${projectId}`);
      }
      const row = this.db.prepare('SELECT sequence FROM project_status_surfaces WHERE project_id = ?').get(projectId) as
        | { sequence?: unknown }
        | undefined;
      if (!row || typeof row.sequence !== 'number') {
        throw new Error(`Status surface sequence unreadable for project ${projectId}`);
      }
      return row.sequence;
    });
  }

  markState(
    projectId: string,
    state: ProjectStatusSurfaceState,
    updatedAt = Date.now(),
    patch?: { lastError?: string | null; nextRetryAt?: number | null; consecutiveFailures?: number },
  ): void {
    const sets = ['state = ?', 'updated_at = ?'];
    const params: Array<string | number | null> = [state, updatedAt];
    if (patch && 'lastError' in patch) {
      sets.push('last_error = ?');
      params.push(patch.lastError !== undefined && patch.lastError !== null ? sanitizeSecretText(patch.lastError) : null);
    }
    if (patch && 'nextRetryAt' in patch) {
      sets.push('next_retry_at = ?');
      params.push(patch.nextRetryAt ?? null);
    }
    if (patch && patch.consecutiveFailures !== undefined) {
      sets.push('consecutive_failures = ?');
      params.push(patch.consecutiveFailures);
    }
    params.push(projectId);
    this.db.prepare(`UPDATE project_status_surfaces SET ${sets.join(', ')} WHERE project_id = ?`).run(...params);
  }

  markPinned(projectId: string, pinnedMessageId: string | null, updatedAt = Date.now()): void {
    this.db.prepare('UPDATE project_status_surfaces SET pinned_message_id = ?, updated_at = ? WHERE project_id = ?')
      .run(pinnedMessageId, updatedAt, projectId);
  }

  markSynced(input: {
    projectId: string;
    lastDigest: string;
    lastUrgencyTier: ProjectStatusSurfaceTier;
    lastSyncedAt: number;
    updatedAt?: number;
  }): void {
    this.db.prepare(`
      UPDATE project_status_surfaces
      SET last_digest = ?,
          last_urgency_tier = ?,
          last_synced_at = ?,
          state = 'active',
          consecutive_failures = 0,
          next_retry_at = NULL,
          last_error = NULL,
          updated_at = ?
      WHERE project_id = ?
    `).run(
      input.lastDigest,
      input.lastUrgencyTier,
      input.lastSyncedAt,
      input.updatedAt ?? input.lastSyncedAt,
      input.projectId,
    );
  }

  markFailure(input: {
    projectId: string;
    state?: ProjectStatusSurfaceState;
    consecutiveFailures: number;
    nextRetryAt: number | null;
    lastError: string;
    updatedAt: number;
  }): void {
    this.db.prepare(`
      UPDATE project_status_surfaces
      SET state = ?,
          consecutive_failures = ?,
          next_retry_at = ?,
          last_error = ?,
          updated_at = ?
      WHERE project_id = ?
    `).run(
      input.state ?? 'degraded',
      input.consecutiveFailures,
      input.nextRetryAt,
      sanitizeSecretText(input.lastError),
      input.updatedAt,
      input.projectId,
    );
  }

  markRotating(projectId: string, updatedAt = Date.now()): void {
    this.db.prepare("UPDATE project_status_surfaces SET state = 'rotating', updated_at = ? WHERE project_id = ?")
      .run(updatedAt, projectId);
  }
}
