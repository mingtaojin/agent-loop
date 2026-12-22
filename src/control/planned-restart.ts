import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  errorMessage,
  gracefulShutdownOptionsSchema,
  requestSchema,
  runtimeLifecyclePhaseSchema,
  shutdownIntentSchema,
  shutdownModeSchema,
  type GracefulShutdownOptions,
  type GracefulShutdownReceipt,
  type PendingRequest,
  type RuntimeLifecyclePhase,
  type RuntimeLifecycleSnapshot,
  type ShutdownIntent,
  type ShutdownMode,
} from '../domain.js';
import { supportedExecutionBackends, type ExecutionBackend } from '../execution.js';

export const PLANNED_RESTART_TTL_MS = 600_000;
export const PLANNED_RESTART_FILE = 'planned-restart.json';
export const RUNTIME_CONTROL_FILE = 'runtime-control.json';

export {
  gracefulShutdownOptionsSchema,
  runtimeLifecyclePhaseSchema,
  shutdownIntentSchema,
  shutdownModeSchema,
  type GracefulShutdownOptions,
  type GracefulShutdownReceipt,
  type RuntimeLifecyclePhase,
  type RuntimeLifecycleSnapshot,
  type ShutdownIntent,
  type ShutdownMode,
};

export const plannedRestartPendingRequestSummarySchema = z.strictObject({
  id: z.string().min(1),
  kind: requestSchema.shape.kind,
  prompt: z.string(),
  method: z.string(),
  turnId: z.string(),
});
export type PlannedRestartPendingRequestSummary = z.infer<typeof plannedRestartPendingRequestSummarySchema>;

export const plannedRestartActorEntrySchema = z.strictObject({
  actorId: z.string().min(1),
  threadId: z.string().min(1).nullable(),
  threadBackend: z.enum(supportedExecutionBackends).nullable(),
  turnId: z.string().min(1).nullable(),
  reason: z.enum(['active_turn', 'pending_native_request']),
  pendingRequests: z.array(plannedRestartPendingRequestSummarySchema),
  capturedAt: z.number().int().nonnegative(),
});
export type PlannedRestartActorEntry = {
  actorId: string;
  threadId: string | null;
  threadBackend: ExecutionBackend | null;
  turnId: string | null;
  reason: 'active_turn' | 'pending_native_request';
  pendingRequests: Array<{
    id: string;
    kind: PendingRequest['kind'];
    prompt: string;
    method: string;
    turnId: string;
  }>;
  capturedAt: number;
};

export const plannedRestartSnapshotSchema = z.strictObject({
  version: z.literal(1),
  restartId: z.string().min(1),
  mode: shutdownModeSchema,
  requestedAt: z.number().int().nonnegative(),
  capturedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  pid: z.number().int().positive(),
  actors: z.record(z.string().min(1), plannedRestartActorEntrySchema),
});
export type PlannedRestartSnapshot = z.infer<typeof plannedRestartSnapshotSchema>;

export const runtimeControlMetadataSchema = z.strictObject({
  version: z.literal(1),
  pid: z.number().int().positive(),
  port: z.number().int().positive().max(65535),
  url: z.string().min(1),
  token: z.string().min(1),
  startedAt: z.string().min(1),
});
export type RuntimeControlMetadata = z.infer<typeof runtimeControlMetadataSchema>;

export function plannedRestartFilePath(dataDir: string): string {
  return join(dataDir, PLANNED_RESTART_FILE);
}

export function runtimeControlFilePath(dataDir: string): string {
  return join(dataDir, RUNTIME_CONTROL_FILE);
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tempPath, filePath);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeRuntimeControlFile(dataDir: string, metadata: RuntimeControlMetadata): Promise<void> {
  const valid = runtimeControlMetadataSchema.parse(metadata);
  await writeJsonAtomic(runtimeControlFilePath(dataDir), valid);
}

export async function removeRuntimeControlFileIfOwned(dataDir: string, pid: number = process.pid): Promise<boolean> {
  const target = runtimeControlFilePath(dataDir);
  let raw: string;
  try {
    raw = await readFile(target, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return false;
  }
  const parsed = runtimeControlMetadataSchema.safeParse(parsedJson);
  if (!parsed.success || parsed.data.pid !== pid) return false;
  try {
    await unlink(target);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

export class PlannedRestartStore {
  private readonly filePath: string;
  private snapshotMeta: Omit<PlannedRestartSnapshot, 'actors'> | null = null;
  private actors = new Map<string, PlannedRestartActorEntry>();
  private loaded = false;
  private lastDiagnosticNote: string | null = null;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(
    readonly dataDir: string,
    private readonly onDiagnostic?: (note: string) => void,
  ) {
    this.filePath = plannedRestartFilePath(dataDir);
  }

  get diagnostic(): string | null {
    return this.lastDiagnosticNote;
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  hasPending(): boolean {
    return this.actors.size > 0;
  }

  private clearMemory(): void {
    this.snapshotMeta = null;
    this.actors.clear();
  }

  private enqueueDiskOp(task: () => Promise<void>): Promise<void> {
    const next = this.writeQueue.catch(() => undefined).then(task);
    this.writeQueue = next;
    return next;
  }

  private recordDiagnostic(note: string): void {
    this.lastDiagnosticNote = note;
    this.onDiagnostic?.(note);
  }

  async load(now: number = Date.now()): Promise<PlannedRestartSnapshot | null> {
    await this.writeQueue.catch(() => undefined);
    this.lastDiagnosticNote = null;
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        this.clearMemory();
        this.loaded = true;
        return null;
      }
      const note = `Failed to read planned-restart snapshot: ${errorMessage(error)}`;
      this.clearMemory();
      this.loaded = true;
      this.recordDiagnostic(note);
      return null;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch (error) {
      await rm(this.filePath, { force: true }).catch(() => undefined);
      this.clearMemory();
      this.loaded = true;
      this.recordDiagnostic(`Deleted corrupt planned-restart snapshot (invalid JSON): ${errorMessage(error)}`);
      return null;
    }

    const parsed = plannedRestartSnapshotSchema.safeParse(parsedJson);
    if (!parsed.success) {
      await rm(this.filePath, { force: true }).catch(() => undefined);
      this.clearMemory();
      this.loaded = true;
      this.recordDiagnostic(`Deleted corrupt planned-restart snapshot (schema mismatch): ${parsed.error.issues[0]?.message ?? 'invalid format'}`);
      return null;
    }

    if (now > parsed.data.expiresAt) {
      await rm(this.filePath, { force: true }).catch(() => undefined);
      this.clearMemory();
      this.loaded = true;
      this.recordDiagnostic(`Deleted expired planned-restart snapshot ${parsed.data.restartId} (expired at ${parsed.data.expiresAt})`);
      return null;
    }

    const { actors, ...meta } = parsed.data;
    this.snapshotMeta = meta;
    this.actors = new Map(Object.entries(actors));
    this.loaded = true;
    return parsed.data;
  }

  async saveSnapshot(snapshot: PlannedRestartSnapshot): Promise<void> {
    const valid = plannedRestartSnapshotSchema.parse(snapshot);
    const { actors, ...meta } = valid;
    this.snapshotMeta = meta;
    this.actors = new Map(Object.entries(actors));
    this.loaded = true;
    this.lastDiagnosticNote = null;
    await this.enqueueDiskOp(async () => {
      if (!this.snapshotMeta || this.actors.size === 0) {
        await rm(this.filePath, { force: true });
        return;
      }
      await writeJsonAtomic(this.filePath, {
        ...this.snapshotMeta,
        actors: Object.fromEntries(this.actors),
      });
    });
  }

  get(actorId: string): { restartId: string; entry: PlannedRestartActorEntry } | null {
    if (!this.snapshotMeta) return null;
    const entry = this.actors.get(actorId);
    return entry ? { restartId: this.snapshotMeta.restartId, entry } : null;
  }

  async consume(actorId: string): Promise<boolean> {
    if (!this.actors.has(actorId)) {
      await this.writeQueue.catch(() => undefined);
      return false;
    }
    this.actors.delete(actorId);
    if (this.actors.size === 0) {
      this.snapshotMeta = null;
    }
    await this.enqueueDiskOp(async () => {
      if (!this.snapshotMeta || this.actors.size === 0) {
        await rm(this.filePath, { force: true });
        return;
      }
      await writeJsonAtomic(this.filePath, {
        ...this.snapshotMeta,
        actors: Object.fromEntries(this.actors),
      });
    });
    return true;
  }

  async clear(): Promise<void> {
    this.clearMemory();
    this.loaded = true;
    await this.enqueueDiskOp(async () => {
      await rm(this.filePath, { force: true });
    });
  }
}

export function buildPlannedRestartResumePrompt(entry: PlannedRestartActorEntry): string {
  const turnNote = entry.turnId ? ` (previous turn: ${entry.turnId})` : '';
  return [
    `[Planned Service Restart Resume${turnNote}]`,
    'The agent-loop control service underwent a planned restart while your previous turn was actively running.',
    'Before taking any new action, perform read-only verification of:',
    '1. The local workspace and git state (branch, recent commits, working tree status, modified files).',
    '2. Relevant external state (GitHub issues/comments/PRs, Feishu notifications/cards) and existing artifacts/logs.',
    'Do NOT repeat side-effecting operations (such as commits, pushes, PR creation, Feishu messages, or external mutations) that already succeeded before the restart.',
    'If the assigned work is already complete, summarize the verified state concisely and wrap up. Otherwise, continue cleanly from the actual verified state while preserving all prior decisions and authorization.',
  ].join('\n');
}

export function buildNativeRequestBridgePrompt(entry: PlannedRestartActorEntry): string {
  const turnNote = entry.turnId ? ` (previous turn: ${entry.turnId})` : '';
  const requestLines = entry.pendingRequests.length > 0
    ? entry.pendingRequests.map((req, index) => `${index + 1}. [${req.kind}] (${req.method}) ${req.prompt}`)
    : ['1. [native_request] Pending interactive approval/question from the previous connection'];
  return [
    `[Planned Service Restart — Expired Native Request Bridge${turnNote}]`,
    'Due to a planned restart of the agent-loop service, the previous connection terminated and the pending native confirmation/question request(s) below expired (any corresponding Feishu card has been closed):',
    ...requestLines,
    'Mandatory instructions before continuing:',
    '1. First perform read-only verification of the workspace, git state, and external state to see what has or has not occurred.',
    '2. NEVER assume that any previously requested high-risk action or approval was granted or approved.',
    '3. If the gated action or user input is still required, re-issue the native approval/question request (or ask explicitly); otherwise adapt and continue based on the current verified state.',
  ].join('\n');
}
