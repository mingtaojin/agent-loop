import { errorMessage, type ExecutionSnapshot, type PendingRequest } from '../domain.js';
import { supportedExecutionBackends, type ExecutionBackend, type ExecutionCapabilities, type ReasoningEffort } from '../execution.js';
import type { ExecutionEvent, ExecutionHistory } from '../execution-events.js';
import type { Activity, ExecutionPort, TurnIdentity } from '../ports.js';

export interface ExecutionRouterOptions {
  backends: Partial<Record<ExecutionBackend, ExecutionPort>>;
  resolveBackend: (threadId: string) => ExecutionBackend;
  defaultBackend?: () => ExecutionBackend;
  titleBackend?: () => ExecutionBackend;
}

export type CreateRoutedThreadInput = Parameters<ExecutionPort['createThread']>[0] & {
  backend?: ExecutionBackend;
};

const defaultCapabilitiesByBackend: Record<ExecutionBackend, ExecutionCapabilities> = {
  codex: {
    backend: 'codex',
    supportsMidTurnSteer: true,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: true,
  },
  agy: {
    backend: 'agy',
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: false,
  },
};

function isSupportedExecutionBackend(value: string | undefined): value is ExecutionBackend {
  return value !== undefined && (supportedExecutionBackends as readonly string[]).includes(value);
}

export class ExecutionRouter implements ExecutionPort {
  private readonly backends = new Map<ExecutionBackend, ExecutionPort>();
  private readonly threadBackends = new Map<string, ExecutionBackend>();

  constructor(private readonly options: ExecutionRouterOptions) {
    for (const backend of supportedExecutionBackends) {
      const port = options.backends[backend];
      if (port) this.backends.set(backend, port);
    }
  }

  hasBackend(backend: ExecutionBackend): boolean {
    return this.backends.has(backend);
  }

  backendFor(backend: ExecutionBackend): ExecutionPort {
    const port = this.backends.get(backend);
    if (!port) {
      throw new Error(`Execution backend "${backend}" is not registered`);
    }
    return port;
  }

  capabilitiesFor(backend: ExecutionBackend): ExecutionCapabilities {
    const port = this.backendFor(backend);
    return port.capabilities ?? defaultCapabilitiesByBackend[backend];
  }

  capabilitiesForThread(threadId: string): ExecutionCapabilities {
    return this.capabilitiesFor(this.resolveThreadBackend(threadId));
  }

  registerThreadBackend(threadId: string, backend: ExecutionBackend): void {
    this.threadBackends.set(threadId, backend);
  }

  async createThread(input: CreateRoutedThreadInput): Promise<string> {
    const { backend: requestedBackend, ...threadInput } = input;
    const backend = requestedBackend ?? this.resolveDefaultBackend();
    const port = this.backendFor(backend);
    const threadId = await port.createThread(threadInput);
    this.threadBackends.set(threadId, backend);
    return threadId;
  }

  inspect(
    threadId: string,
    instructions?: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    taskId?: string,
  ): Promise<ExecutionSnapshot> {
    return this.portForThread(threadId).inspect(threadId, instructions, model, reasoningEffort, taskId);
  }

  activity(
    threadId: string,
    instructions?: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    taskId?: string,
  ): Promise<Activity> {
    return this.portForThread(threadId).activity(threadId, instructions, model, reasoningEffort, taskId);
  }

  async executionUse(threadId: string): Promise<'idle' | 'busy' | 'unknown'> {
    const port = this.portForThread(threadId);
    return port.executionUse ? await port.executionUse(threadId) : 'unknown';
  }

  assertThreadCompletionAllowed(threadId: string): void {
    this.portForThread(threadId).assertThreadCompletionAllowed?.(threadId);
  }

  isActiveTurn(identity: TurnIdentity): boolean {
    return this.portForThread(identity.threadId).isActiveTurn(identity);
  }

  startTurn(input: Parameters<ExecutionPort['startTurn']>[0]): Promise<string> {
    return this.portForThread(input.threadId).startTurn(input);
  }

  steer(input: Parameters<ExecutionPort['steer']>[0]): Promise<void> {
    return this.portForThread(input.threadId).steer(input);
  }

  reply(input: { request: PendingRequest; text: string }): Promise<void> {
    return this.portForThread(input.request.threadId).reply(input);
  }

  respondApproval(input: Parameters<ExecutionPort['respondApproval']>[0]): Promise<'confirmed' | 'uncertain'> {
    return this.portForThread(input.request.threadId).respondApproval(input);
  }

  interrupt(input: { threadId: string; turnId: string }): Promise<void> {
    return this.portForThread(input.threadId).interrupt(input);
  }

  async releaseThread(threadId: string): Promise<void> {
    const port = this.portForThread(threadId);
    try {
      await port.releaseThread?.(threadId);
    } finally {
      this.threadBackends.delete(threadId);
    }
  }

  readHistory(threadId: string, options?: { taskId?: string; backend?: string }): Promise<ExecutionHistory> {
    const backend = isSupportedExecutionBackend(options?.backend)
      ? options.backend
      : this.resolveThreadBackend(threadId);
    return this.backendFor(backend).readHistory(threadId, options);
  }

  async recover(backend?: ExecutionBackend): Promise<void> {
    if (backend !== undefined) {
      await this.backendFor(backend).recover();
      return;
    }
    const entries = [...this.backends.entries()];
    if (entries.length === 0) return;
    const settled = await Promise.allSettled(entries.map(([, port]) => port.recover()));
    const failures = settled
      .map((result, index) => ({ result, backend: entries[index]![0] }))
      .filter((entry): entry is { result: PromiseRejectedResult; backend: ExecutionBackend } => entry.result.status === 'rejected');
    if (failures.length === entries.length) {
      if (failures.length === 1) throw failures[0]!.result.reason;
      throw new AggregateError(
        failures.map(failure => failure.result.reason),
        `Failed to recover execution backends: ${failures.map(failure => `${failure.backend}: ${errorMessage(failure.result.reason)}`).join('; ')}`,
      );
    }
  }

  async summarizeTitle(input: { taskId: string; cwd: string; text: string; signal?: AbortSignal }): Promise<string> {
    const candidates: ExecutionBackend[] = [];
    const preferred = this.resolveTitleBackend();
    if (preferred) candidates.push(preferred);
    for (const backend of this.backends.keys()) {
      if (!candidates.includes(backend)) candidates.push(backend);
    }
    for (const backend of candidates) {
      const port = this.backends.get(backend);
      if (port?.summarizeTitle) {
        return await port.summarizeTitle(input);
      }
    }
    throw new Error('No registered execution backend supports summarizeTitle');
  }

  setEventHandler(handler: (event: ExecutionEvent) => void): void {
    for (const port of this.backends.values()) {
      port.setEventHandler?.(handler);
    }
  }

  setObservationResetHandler(handler: () => void): void {
    for (const port of this.backends.values()) {
      port.setObservationResetHandler?.(handler);
    }
  }

  setWorkspaceHandler(handler: Parameters<ExecutionPort['setWorkspaceHandler']>[0]): void {
    for (const port of this.backends.values()) {
      port.setWorkspaceHandler(handler);
    }
  }

  setProjectHandler(handler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0]): void {
    for (const port of this.backends.values()) {
      port.setProjectHandler?.(handler);
    }
  }

  async close(): Promise<void> {
    const entries = [...this.backends.entries()];
    if (entries.length === 0) return;
    const settled = await Promise.allSettled(entries.map(([, port]) => port.close()));
    const failures = settled
      .map((result, index) => ({ result, backend: entries[index]![0] }))
      .filter((entry): entry is { result: PromiseRejectedResult; backend: ExecutionBackend } => entry.result.status === 'rejected');
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map(failure => failure.result.reason),
        `Failed to close execution backends: ${failures.map(failure => `${failure.backend}: ${errorMessage(failure.result.reason)}`).join('; ')}`,
      );
    }
  }

  private resolveThreadBackend(threadId: string): ExecutionBackend {
    return this.threadBackends.get(threadId) ?? this.options.resolveBackend(threadId);
  }

  private portForThread(threadId: string): ExecutionPort {
    return this.backendFor(this.resolveThreadBackend(threadId));
  }

  private resolveDefaultBackend(): ExecutionBackend {
    if (this.options.defaultBackend) return this.options.defaultBackend();
    const first = this.backends.keys().next().value;
    if (!first) throw new Error('No execution backends are registered');
    return first;
  }

  private resolveTitleBackend(): ExecutionBackend | null {
    if (this.options.titleBackend) return this.options.titleBackend();
    if (this.options.defaultBackend) return this.options.defaultBackend();
    return this.backends.keys().next().value ?? null;
  }
}
