import { ControlPlaneDatabase, diagnosticRetentionLimit, REQUIRED_TABLES, SCHEMA_VERSION, type DiagnosticEntry, type RuntimeHeartbeat } from './database.js';
import { ActorRepository, executionEventRetentionLimit, type ArchivedThreadRecord, type BackfillFailureState, type BackfillState, type CoordinatorRotationState, type CreateCoordinatorInput, type CreateWorkerInput, type DurableOperation, type SavedMigrationRecord, type UpdateQueuedWorkerPatch, type WorkerPhysicalNodeEntry, type WorkerSlotPhysicalNodeOccupancy } from './actor-repo.js';
import { MailboxRepository, type ActorDeliveryAlertCounts, type DownloadedAttachmentRecord, type Inbox, type InboxFilter, type MailboxAuditData, type MailboxOrigin, type MailboxStatus, type NextActorReminder, type UncertainBarrierReleaseResult } from './mailbox-repo.js';
import { NO_GROUP_SUPPRESSION_ERROR, OutboxRepository, WORKBENCH_APPROVAL_CHAT_ID, type ApprovalActionRow, type GroupDelivery, type Outbox, type OutboxAuditData, type OutboxKind, type OutboxStatus, type WorkerDelivery } from './outbox-repo.js';
import {
  ProjectRepository,
  type ActionReceipt,
  type ActiveTrackedIssue,
  type ActiveWatchTarget,
  type ArchiveProjectNoteInput,
  type CloseBusinessTaskInput,
  type CloseBusinessTaskResult,
  type CreateBusinessTaskInput,
  type CreateBusinessTaskResult,
  type CreateDecisionInput,
  type DashboardProjectMeta,
  type ExistingTasksForIssue,
  type ListBusinessTasksFilter,
  type ListCurrentNotesFilter,
  type ProjectIssueRef,
  type RecentlyResolvedDependency,
  type RecordBusinessTaskEventInput,
  type ReopenBusinessTaskInput,
  type ResolveDecisionInput,
  type ResolvedDependencyNotice,
  type UpdateBusinessTaskInput,
  type UpsertProjectNoteInput,
  type WatchCommentRecordResult,
  type WatchCommentView,
  type WatchTargetSyncResult,
  type WatchingBusinessTaskSummary,
} from './project-repo.js';

export {
  ActorRepository,
  ControlPlaneDatabase,
  diagnosticRetentionLimit,
  executionEventRetentionLimit,
  MailboxRepository,
  NO_GROUP_SUPPRESSION_ERROR,
  OutboxRepository,
  ProjectRepository,
  REQUIRED_TABLES,
  SCHEMA_VERSION,
  WORKBENCH_APPROVAL_CHAT_ID,
  type ActionReceipt,
  type ActiveTrackedIssue,
  type ActiveWatchTarget,
  type ActorDeliveryAlertCounts,
  type ApprovalActionRow,
  type ArchivedThreadRecord,
  type ArchiveProjectNoteInput,
  type BackfillFailureState,
  type BackfillState,
  type CloseBusinessTaskInput,
  type CloseBusinessTaskResult,
  type CoordinatorRotationState,
  type CreateBusinessTaskInput,
  type CreateBusinessTaskResult,
  type CreateCoordinatorInput,
  type CreateDecisionInput,
  type CreateWorkerInput,
  type DashboardProjectMeta,
  type DiagnosticEntry,
  type DownloadedAttachmentRecord,
  type DurableOperation,
  type ExistingTasksForIssue,
  type GroupDelivery,
  type Inbox,
  type InboxFilter,
  type ListBusinessTasksFilter,
  type ListCurrentNotesFilter,
  type MailboxAuditData,
  type MailboxOrigin,
  type MailboxStatus,
  type NextActorReminder,
  type Outbox,
  type OutboxAuditData,
  type OutboxKind,
  type OutboxStatus,
  type ProjectIssueRef,
  type RecentlyResolvedDependency,
  type RecordBusinessTaskEventInput,
  type ReopenBusinessTaskInput,
  type ResolveDecisionInput,
  type ResolvedDependencyNotice,
  type RuntimeHeartbeat,
  type SavedMigrationRecord,
  type UncertainBarrierReleaseResult,
  type UpdateBusinessTaskInput,
  type UpdateQueuedWorkerPatch,
  type UpsertProjectNoteInput,
  type WatchCommentRecordResult,
  type WatchCommentView,
  type WatchTargetSyncResult,
  type WatchingBusinessTaskSummary,
  type WorkerDelivery,
  type WorkerPhysicalNodeEntry,
  type WorkerSlotPhysicalNodeOccupancy,
};

export class ControlPlaneStore {
  readonly db: ControlPlaneDatabase;
  readonly actors: ActorRepository;
  readonly mailbox: MailboxRepository;
  readonly outbox: OutboxRepository;
  readonly projects: ProjectRepository;

  constructor(readonly dataDir: string, options: { readOnly?: boolean } = {}) {
    this.db = new ControlPlaneDatabase(dataDir, options);
    this.actors = new ActorRepository(this.db);
    this.mailbox = new MailboxRepository(this.db, this.actors);
    this.outbox = new OutboxRepository(this.db);
    this.projects = new ProjectRepository(this.db, this.actors);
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

  businessMutationVersion(): number {
    return this.db.businessMutationVersion();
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

  close(): void {
    this.db.close();
  }
}
