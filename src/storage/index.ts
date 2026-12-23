import {
  ControlPlaneDatabase,
  diagnosticRetentionLimit,
  REQUIRED_V4_TABLES,
  REQUIRED_V5_TABLES,
  REQUIRED_V6_TABLES,
  REQUIRED_V7_TABLES,
  REQUIRED_V8_TABLES,
  REQUIRED_V9_TABLES,
  REQUIRED_V10_TABLES,
  REQUIRED_V11_TABLES,
  REQUIRED_V12_TABLES,
  SCHEMA_VERSION,
  V4_SCHEMA_DDL,
  V5_SCHEMA_DDL,
  V6_SCHEMA_DDL,
  V7_SCHEMA_DDL,
  V8_SCHEMA_DDL,
  V9_SCHEMA_DDL,
  V10_SCHEMA_DDL,
  V11_SCHEMA_DDL,
  V12_SCHEMA_DDL,
  type DiagnosticEntry,
  type RuntimeHeartbeat,
} from './database.js';
import { ActorRepository, executionEventRetentionLimit, type ArchivedThreadRecord, type BackfillFailureState, type BackfillState, type CoordinatorSessionWorkload, type CreateCoordinatorInput, type CreateWorkerInput, type DurableOperation, type SavedMigrationRecord } from './actor-repo.js';
import {
  DecisionRepository,
  type CancelDecisionInput,
  type CancelDecisionResult,
  type CreateDecisionInput,
  type CreateDecisionResult,
  type ResolveDecisionInput,
  type ResolveDecisionResult,
} from './decision-repo.js';
import { MailboxRepository, type DownloadedAttachmentRecord, type Inbox, type InboxFilter, type MailboxOrigin, type MailboxStatus, type UncertainBarrierReleaseResult } from './mailbox-repo.js';
import { isUserMirrorOutboxId, isWorkerFinalOutboxId, OutboxRepository, USER_MIRROR_OUTBOX_PREFIX, WORKER_FINAL_OUTBOX_PREFIX, type ApprovalActionRow, type GroupDelivery, type Outbox, type OutboxKind, type OutboxStatus, type UserMirrorDelivery, type WorkerDelivery } from './outbox-repo.js';
import { ProjectRepository, type ActionReceipt, type ActiveTrackedIssue } from './project-repo.js';
import { StatusSurfaceRepository, type ProjectStatusSurfaceRecord, type ProjectStatusSurfaceState, type ProjectStatusSurfaceTier } from './status-surface-repo.js';

export {
  ActorRepository,
  ControlPlaneDatabase,
  DecisionRepository,
  diagnosticRetentionLimit,
  executionEventRetentionLimit,
  isUserMirrorOutboxId,
  isWorkerFinalOutboxId,
  MailboxRepository,
  OutboxRepository,
  ProjectRepository,
  REQUIRED_V4_TABLES,
  REQUIRED_V5_TABLES,
  REQUIRED_V6_TABLES,
  REQUIRED_V7_TABLES,
  REQUIRED_V8_TABLES,
  REQUIRED_V9_TABLES,
  REQUIRED_V10_TABLES,
  REQUIRED_V11_TABLES,
  REQUIRED_V12_TABLES,
  SCHEMA_VERSION,
  StatusSurfaceRepository,
  USER_MIRROR_OUTBOX_PREFIX,
  WORKER_FINAL_OUTBOX_PREFIX,
  V4_SCHEMA_DDL,
  V5_SCHEMA_DDL,
  V6_SCHEMA_DDL,
  V7_SCHEMA_DDL,
  V8_SCHEMA_DDL,
  V9_SCHEMA_DDL,
  V10_SCHEMA_DDL,
  V11_SCHEMA_DDL,
  V12_SCHEMA_DDL,
  type ActionReceipt,
  type ActiveTrackedIssue,
  type ApprovalActionRow,
  type ArchivedThreadRecord,
  type BackfillFailureState,
  type BackfillState,
  type CancelDecisionInput,
  type CancelDecisionResult,
  type CoordinatorSessionWorkload,
  type CreateCoordinatorInput,
  type CreateDecisionInput,
  type CreateDecisionResult,
  type CreateWorkerInput,
  type DiagnosticEntry,
  type DownloadedAttachmentRecord,
  type DurableOperation,
  type GroupDelivery,
  type Inbox,
  type InboxFilter,
  type MailboxOrigin,
  type MailboxStatus,
  type Outbox,
  type OutboxKind,
  type OutboxStatus,
  type UserMirrorDelivery,
  type ProjectStatusSurfaceRecord,
  type ProjectStatusSurfaceState,
  type ProjectStatusSurfaceTier,
  type ResolveDecisionInput,
  type ResolveDecisionResult,
  type RuntimeHeartbeat,
  type SavedMigrationRecord,
  type UncertainBarrierReleaseResult,
  type WorkerDelivery,
};

export class ControlPlaneStore {
  readonly db: ControlPlaneDatabase;
  readonly actors: ActorRepository;
  readonly decisions: DecisionRepository;
  readonly mailbox: MailboxRepository;
  readonly outbox: OutboxRepository;
  readonly projects: ProjectRepository;
  readonly statusSurfaces: StatusSurfaceRepository;
  private readonly actorMessageListeners = new Set<(actorId: string) => void>();

  constructor(readonly dataDir: string, options: { readOnly?: boolean } = {}) {
    this.db = new ControlPlaneDatabase(dataDir, options);
    this.actors = new ActorRepository(this.db);
    this.decisions = new DecisionRepository(this.db);
    const notifyActorMessage = (actorId: string) => {
      for (const listener of this.actorMessageListeners) listener(actorId);
    };
    this.mailbox = new MailboxRepository(this.db, this.actors, notifyActorMessage);
    this.outbox = new OutboxRepository(this.db, notifyActorMessage);
    this.projects = new ProjectRepository(this.db, this.actors);
    this.statusSurfaces = new StatusSurfaceRepository(this.db);
  }

  onActorMessage(listener: (actorId: string) => void): () => void {
    this.actorMessageListeners.add(listener);
    return () => this.actorMessageListeners.delete(listener);
  }

  isAvailable(): boolean {
    return this.db.isAvailable();
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn);
  }

  dataVersion(): number {
    return this.db.dataVersion();
  }

  localChangeCount(): number {
    return this.db.localChangeCount();
  }

  overviewFingerprint() {
    return this.db.overviewFingerprint();
  }

  diagnosticsFingerprint(): string {
    return this.db.diagnosticsFingerprint();
  }

  saveHeartbeat(status: 'running' | 'stopped', intervalMs: number): void {
    this.db.saveHeartbeat(status, intervalMs);
  }

  heartbeat(): RuntimeHeartbeat | null {
    return this.db.heartbeat();
  }

  diagnostic(scope: string, message: string): void {
    this.db.recordDiagnostic(scope, message);
  }

  diagnostics(): DiagnosticEntry[] {
    return this.db.diagnostics();
  }

  clearDiagnostics(scopeLike: string, messageLike?: string, beforeMs?: number): number {
    return this.db.clearDiagnostics(scopeLike, messageLike, beforeMs);
  }

  close(): void {
    this.db.close();
  }
}
