import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';

export const DEFAULT_POOL_NAME = 'windows-desktop-app';
export const DEFAULT_TOTAL_SLOTS = 3;
export const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1_000;

export interface ResourceLeaseRecord {
  readonly leaseId: string;
  readonly poolName: string;
  readonly ownerId: string;
  readonly holderLabel: string;
  readonly slots: number;
  readonly fencingToken: number;
  readonly status: 'ACTIVE' | 'RELEASED' | 'EXPIRED';
  readonly metadata: Record<string, unknown>;
  readonly acquiredAt: number;
  readonly heartbeatAt: number;
  readonly expiresAt: number;
}

export interface PoolCapacitySnapshot {
  readonly poolName: string;
  readonly totalSlots: number;
  readonly reservedManual: number;
  readonly externalManualUsed: number;
  readonly effectiveCapacity: number;
  readonly activeSlots: number;
  readonly freeSlots: number;
  readonly activeLeases: readonly ResourceLeaseRecord[];
  readonly waitingCount: number;
}

export interface AcquireLeaseInput {
  poolName?: string;
  ownerId: string;
  holderLabel?: string;
  slots?: number;
  totalSlots?: number;
  reservedManual?: number;
  externalManualUsed?: number;
  ttlMs?: number;
  metadata?: Record<string, unknown>;
  nowMs?: number;
}

export type AcquireLeaseResult =
  | { readonly acquired: true; readonly lease: ResourceLeaseRecord; readonly snapshot: PoolCapacitySnapshot }
  | { readonly acquired: false; readonly snapshot: PoolCapacitySnapshot };

export interface AcquireWaitOptions {
  waitTimeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS resource_leases (
  lease_id      TEXT    PRIMARY KEY,
  pool_name     TEXT    NOT NULL,
  owner_id      TEXT    NOT NULL,
  holder_label  TEXT    NOT NULL DEFAULT '',
  slots         INTEGER NOT NULL CHECK (slots > 0),
  fencing_token INTEGER NOT NULL DEFAULT 1 CHECK (fencing_token >= 1),
  status        TEXT    NOT NULL CHECK (status IN ('ACTIVE', 'RELEASED', 'EXPIRED')),
  metadata_json TEXT    NOT NULL DEFAULT '{}',
  acquired_at   INTEGER NOT NULL,
  heartbeat_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_resource_leases_pool_status
  ON resource_leases (pool_name, status, expires_at);

CREATE TABLE IF NOT EXISTS lease_wait_queue (
  ticket_id     TEXT    PRIMARY KEY,
  pool_name     TEXT    NOT NULL,
  owner_id      TEXT    NOT NULL,
  slots         INTEGER NOT NULL CHECK (slots > 0),
  enqueued_at   INTEGER NOT NULL,
  heartbeat_at  INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS idx_lease_wait_queue_fifo
  ON lease_wait_queue (pool_name, enqueued_at ASC, ticket_id ASC);
`;

interface RawLeaseRow {
  lease_id: string;
  pool_name: string;
  owner_id: string;
  holder_label: string;
  slots: number;
  fencing_token: number;
  status: 'ACTIVE' | 'RELEASED' | 'EXPIRED';
  metadata_json: string;
  acquired_at: number;
  heartbeat_at: number;
  expires_at: number;
}

function rowToLease(row: RawLeaseRow): ResourceLeaseRecord {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.metadata_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    leaseId: row.lease_id,
    poolName: row.pool_name,
    ownerId: row.owner_id,
    holderLabel: row.holder_label,
    slots: row.slots,
    fencingToken: row.fencing_token,
    status: row.status,
    metadata,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Cross-process bounded resource lease scheduler backed by SQLite WAL transactions.
 *
 * Enforces hard concurrency limits (such as the 3-instance cap for local Windows desktop
 * app verification) with FIFO queueing, TTL orphan reclamation, fencing tokens, and
 * non-preemptive manual-slot reservation.
 */
export class ResourceLeaseStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(readonly dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;');
    this.db.exec(SCHEMA_SQL);
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  private expireStaleLocked(poolName: string | null, nowMs: number): number {
    const expiredLeases = poolName === null
      ? this.db.prepare("UPDATE resource_leases SET status = 'EXPIRED' WHERE status = 'ACTIVE' AND expires_at <= ?").run(nowMs)
      : this.db.prepare("UPDATE resource_leases SET status = 'EXPIRED' WHERE pool_name = ? AND status = 'ACTIVE' AND expires_at <= ?").run(poolName, nowMs);
    if (poolName === null) {
      this.db.prepare('DELETE FROM lease_wait_queue WHERE expires_at <= ?').run(nowMs);
    } else {
      this.db.prepare('DELETE FROM lease_wait_queue WHERE pool_name = ? AND expires_at <= ?').run(poolName, nowMs);
    }
    return Number(expiredLeases.changes ?? 0);
  }

  private snapshotLocked(
    poolName: string,
    options: { totalSlots?: number; reservedManual?: number; externalManualUsed?: number } = {},
  ): PoolCapacitySnapshot {
    const totalSlots = Math.max(1, Math.trunc(options.totalSlots ?? DEFAULT_TOTAL_SLOTS));
    const reservedManual = Math.max(0, Math.trunc(options.reservedManual ?? 0));
    const externalManualUsed = Math.max(0, Math.trunc(options.externalManualUsed ?? 0));
    const effectiveCapacity = Math.max(0, totalSlots - Math.max(reservedManual, externalManualUsed));

    const rows = this.db.prepare(
      "SELECT * FROM resource_leases WHERE pool_name = ? AND status = 'ACTIVE' ORDER BY acquired_at ASC, lease_id ASC",
    ).all(poolName) as unknown as RawLeaseRow[];
    const activeLeases = rows.map(rowToLease);
    const activeSlots = activeLeases.reduce((sum, item) => sum + item.slots, 0);
    const waitingRow = this.db.prepare(
      'SELECT COUNT(*) AS cnt FROM lease_wait_queue WHERE pool_name = ?',
    ).get(poolName) as { cnt: number };

    return {
      poolName,
      totalSlots,
      reservedManual,
      externalManualUsed,
      effectiveCapacity,
      activeSlots,
      freeSlots: Math.max(0, effectiveCapacity - activeSlots),
      activeLeases,
      waitingCount: Number(waitingRow?.cnt ?? 0),
    };
  }

  reconcile(poolName?: string, nowMs: number = Date.now()): { expiredCount: number } {
    return this.transaction(() => ({
      expiredCount: this.expireStaleLocked(poolName ?? null, nowMs),
    }));
  }

  status(
    poolName: string = DEFAULT_POOL_NAME,
    options: { totalSlots?: number; reservedManual?: number; externalManualUsed?: number; nowMs?: number } = {},
  ): PoolCapacitySnapshot {
    return this.transaction(() => {
      this.expireStaleLocked(poolName, options.nowMs ?? Date.now());
      return this.snapshotLocked(poolName, options);
    });
  }

  tryAcquire(input: AcquireLeaseInput, ticketId?: string): AcquireLeaseResult {
    const poolName = (input.poolName ?? DEFAULT_POOL_NAME).trim() || DEFAULT_POOL_NAME;
    const ownerId = input.ownerId.trim();
    if (!ownerId) throw new Error('ownerId must be non-empty');
    const slots = Math.max(1, Math.trunc(input.slots ?? 1));
    const ttlMs = Math.max(1_000, Math.trunc(input.ttlMs ?? DEFAULT_LEASE_TTL_MS));
    const nowMs = input.nowMs ?? Date.now();

    return this.transaction(() => {
      this.expireStaleLocked(poolName, nowMs);

      // Enforce strict FIFO when other live waiters are queued ahead of this caller.
      const head = this.db.prepare(
        'SELECT ticket_id FROM lease_wait_queue WHERE pool_name = ? ORDER BY enqueued_at ASC, ticket_id ASC LIMIT 1',
      ).get(poolName) as { ticket_id: string } | undefined;
      if (head && head.ticket_id !== ticketId) {
        return { acquired: false, snapshot: this.snapshotLocked(poolName, input) };
      }

      const snap = this.snapshotLocked(poolName, input);
      if (snap.freeSlots < slots) {
        return { acquired: false, snapshot: snap };
      }

      const leaseId = `lease-${randomUUID().slice(0, 12)}`;
      const expiresAt = nowMs + ttlMs;
      const metaJson = JSON.stringify(input.metadata ?? {});
      this.db.prepare(`
        INSERT INTO resource_leases (
          lease_id, pool_name, owner_id, holder_label, slots, fencing_token,
          status, metadata_json, acquired_at, heartbeat_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, 1, 'ACTIVE', ?, ?, ?, ?)
      `).run(
        leaseId,
        poolName,
        ownerId,
        (input.holderLabel ?? ownerId).trim(),
        slots,
        metaJson,
        nowMs,
        nowMs,
        expiresAt,
      );

      if (ticketId) {
        this.db.prepare('DELETE FROM lease_wait_queue WHERE ticket_id = ?').run(ticketId);
      }

      const row = this.db.prepare('SELECT * FROM resource_leases WHERE lease_id = ?').get(leaseId) as unknown as RawLeaseRow;
      return {
        acquired: true,
        lease: rowToLease(row),
        snapshot: this.snapshotLocked(poolName, input),
      };
    });
  }

  async acquireWithWait(
    input: AcquireLeaseInput,
    options: AcquireWaitOptions = {},
  ): Promise<AcquireLeaseResult> {
    const poolName = (input.poolName ?? DEFAULT_POOL_NAME).trim() || DEFAULT_POOL_NAME;
    const ownerId = input.ownerId.trim();
    if (!ownerId) throw new Error('ownerId must be non-empty');
    const slots = Math.max(1, Math.trunc(input.slots ?? 1));
    const waitTimeoutMs = Math.max(0, Math.trunc(options.waitTimeoutMs ?? 0));
    const pollIntervalMs = Math.max(25, Math.trunc(options.pollIntervalMs ?? 250));

    const first = this.tryAcquire(input);
    if (first.acquired || waitTimeoutMs <= 0) return first;

    const ticketId = `wait-${randomUUID().slice(0, 12)}`;
    const ticketTtlMs = Math.max(10_000, pollIntervalMs * 20);
    const deadline = Date.now() + waitTimeoutMs;

    this.transaction(() => {
      const now = Date.now();
      this.db.prepare(`
        INSERT INTO lease_wait_queue (ticket_id, pool_name, owner_id, slots, enqueued_at, heartbeat_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(ticketId, poolName, ownerId, slots, now, now, now + ticketTtlMs);
    });

    try {
      while (true) {
        options.signal?.throwIfAborted();
        const attempt = this.tryAcquire({ ...input, nowMs: Date.now() }, ticketId);
        if (attempt.acquired) return attempt;

        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return { acquired: false, snapshot: attempt.snapshot };
        }

        const now = Date.now();
        this.transaction(() => {
          this.db.prepare(
            'UPDATE lease_wait_queue SET heartbeat_at = ?, expires_at = ? WHERE ticket_id = ?',
          ).run(now, now + ticketTtlMs, ticketId);
        });

        await delay(Math.min(pollIntervalMs, remaining), undefined, { signal: options.signal });
      }
    } finally {
      try {
        this.transaction(() => {
          this.db.prepare('DELETE FROM lease_wait_queue WHERE ticket_id = ?').run(ticketId);
        });
      } catch {
        // Ignore cleanup failure if store was closed externally.
      }
    }
  }

  heartbeat(
    leaseId: string,
    options: { fencingToken?: number; ttlMs?: number; nowMs?: number } = {},
  ): ResourceLeaseRecord {
    const nowMs = options.nowMs ?? Date.now();
    const ttlMs = Math.max(1_000, Math.trunc(options.ttlMs ?? DEFAULT_LEASE_TTL_MS));
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM resource_leases WHERE lease_id = ?').get(leaseId) as unknown as RawLeaseRow | undefined;
      if (!row || row.status !== 'ACTIVE' || row.expires_at <= nowMs) {
        throw new Error(`Lease ${leaseId} is not active`);
      }
      if (options.fencingToken !== undefined && row.fencing_token !== options.fencingToken) {
        throw new Error(`Stale fencing token for ${leaseId}: expected ${row.fencing_token}, got ${options.fencingToken}`);
      }
      const nextToken = row.fencing_token + 1;
      const nextExpires = nowMs + ttlMs;
      this.db.prepare(
        'UPDATE resource_leases SET fencing_token = ?, heartbeat_at = ?, expires_at = ? WHERE lease_id = ?',
      ).run(nextToken, nowMs, nextExpires, leaseId);
      const updated = this.db.prepare('SELECT * FROM resource_leases WHERE lease_id = ?').get(leaseId) as unknown as RawLeaseRow;
      return rowToLease(updated);
    });
  }

  release(leaseId: string, ownerId?: string): { released: boolean; lease: ResourceLeaseRecord | null } {
    return this.transaction(() => {
      const row = this.db.prepare('SELECT * FROM resource_leases WHERE lease_id = ?').get(leaseId) as unknown as RawLeaseRow | undefined;
      if (!row) return { released: false, lease: null };
      if (ownerId && row.owner_id !== ownerId) {
        throw new Error(`Lease ${leaseId} belongs to ${row.owner_id}, not ${ownerId}`);
      }
      if (row.status !== 'ACTIVE') {
        return { released: false, lease: rowToLease(row) };
      }
      this.db.prepare("UPDATE resource_leases SET status = 'RELEASED', heartbeat_at = ? WHERE lease_id = ?").run(Date.now(), leaseId);
      const updated = this.db.prepare('SELECT * FROM resource_leases WHERE lease_id = ?').get(leaseId) as unknown as RawLeaseRow;
      return { released: true, lease: rowToLease(updated) };
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.close();
    } catch {
      // Ignore already-closed errors.
    }
  }
}
