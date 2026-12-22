import { errorMessage, type ExecutionSnapshot, type PendingRequest } from '../domain.js';
import {
  DEFAULT_EXECUTION_NODE,
  defaultExecutionCapabilities,
  executionRouteKey,
  isSupportedExecutionBackend,
  normalizeExecutionNode,
  parseExecutionRouteKey,
  supportedExecutionBackends,
  type ExecutionBackend,
  type ExecutionCapabilities,
  type ExecutionRoute,
  type ReasoningEffort,
} from '../execution.js';
import type { ExecutionEvent, ExecutionHistory } from '../execution-events.js';
import type { Activity, ExecutionPort, TurnIdentity } from '../ports.js';
import type { ProjectRole } from '../tools.js';

export interface ExecutionRouterOptions {
  backends?: Partial<Record<ExecutionBackend, ExecutionPort>>;
  routes?: Readonly<Record<string, ExecutionPort>>;
  resolveBackend?: (threadId: string) => ExecutionBackend;
  resolveRoute?: (threadId: string) => ExecutionRoute;
  defaultBackend?: () => ExecutionBackend;
  titleBackend?: () => ExecutionBackend;
}

export type CreateRoutedThreadInput = Parameters<ExecutionPort['createThread']>[0] & {
  backend?: ExecutionBackend;
  node?: string;
};

export class ExecutionRouter implements ExecutionPort {
  private readonly ports = new Map<string, ExecutionPort>();
  private readonly threadRoutes = new Map<string, ExecutionRoute>();
  private readonly resolveRoute: (threadId: string) => ExecutionRoute;
  private eventHandler: ((event: ExecutionEvent) => void) | undefined;
  private observationResetHandler: (() => void) | undefined;
  private projectHandler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0] | undefined;

  constructor(private readonly options: ExecutionRouterOptions) {
    for (const backend of supportedExecutionBackends) {
      const port = options.backends?.[backend];
      if (port) this.ports.set(backend, port);
    }
    for (const [key, port] of Object.entries(options.routes ?? {})) {
      const route = parseExecutionRouteKey(key);
      this.ports.set(executionRouteKey(route.backend, route.node), port);
    }
    const { resolveRoute, resolveBackend } = options;
    if (resolveRoute) this.resolveRoute = resolveRoute;
    else if (resolveBackend) this.resolveRoute = threadId => ({ backend: resolveBackend(threadId), node: DEFAULT_EXECUTION_NODE });
    else throw new Error('ExecutionRouter requires resolveRoute or resolveBackend');
  }

  routeKeys(): string[] {
    return [...this.ports.keys()];
  }

  hasBackend(backend: ExecutionBackend, node?: string | null): boolean {
    return this.ports.has(executionRouteKey(backend, node));
  }

  portFor(backend: ExecutionBackend, node?: string | null): ExecutionPort | undefined {
    return this.ports.get(executionRouteKey(backend, node));
  }

  registerRoute(backend: ExecutionBackend, node: string, port: ExecutionPort): void {
    const key = executionRouteKey(backend, node);
    this.ports.set(key, port);
    if (this.eventHandler) port.setEventHandler?.(this.eventHandler);
    if (this.observationResetHandler) port.setObservationResetHandler?.(this.observationResetHandler);
    if (this.projectHandler) port.setProjectHandler?.(this.projectHandler);
  }

  async unregisterRoute(backend: ExecutionBackend, node: string): Promise<void> {
    const key = executionRouteKey(backend, node);
    const port = this.ports.get(key);
    if (!port) return;
    this.ports.delete(key);
    await port.close();
  }

  backendFor(backend: ExecutionBackend, node?: string | null): ExecutionPort {
    const key = executionRouteKey(backend, node);
    const port = this.ports.get(key);
    if (!port) {
      throw new Error(`Execution backend "${key}" is not registered`);
    }
    return port;
  }

  capabilitiesFor(backend: ExecutionBackend, node?: string | null): ExecutionCapabilities {
    const port = this.backendFor(backend, node);
    const defaults = defaultExecutionCapabilities(backend);
    if (!port.capabilities) return defaults;
    return {
      ...defaults,
      ...port.capabilities,
    };
  }

  promptGuidanceFor(backend: ExecutionBackend, node?: string | null): string | undefined {
    return this.ports.get(executionRouteKey(backend, node))?.promptGuidance;
  }

  titleTimeoutMsFor(backend: ExecutionBackend): number | undefined {
    return this.ports.get(backend)?.titleTimeoutMs;
  }

  ownsCanonicalHistory(backend?: string): boolean {
    if (!isSupportedExecutionBackend(backend)) return true;
    const port = this.ports.get(backend);
    return (port?.capabilities ?? defaultExecutionCapabilities(backend)).ownsCanonicalHistory;
  }

  capabilitiesForThread(threadId: string): ExecutionCapabilities {
    const route = this.threadRoute(threadId);
    return this.capabilitiesFor(route.backend, route.node);
  }

  registerThreadBackend(threadId: string, backend: ExecutionBackend, node?: string | null): void {
    this.threadRoutes.set(threadId, { backend, node: normalizeExecutionNode(node) });
  }

  async createThread(input: CreateRoutedThreadInput): Promise<string> {
    const { backend: requestedBackend, node, ...threadInput } = input;
    const backend = requestedBackend ?? this.resolveDefaultBackend();
    const threadId = await this.backendFor(backend, node).createThread(threadInput);
    this.registerThreadBackend(threadId, backend, node);
    return threadId;
  }

  inspect(
    threadId: string,
    instructions?: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    taskId?: string,
    role?: ProjectRole,
    cwd?: string,
  ): Promise<ExecutionSnapshot> {
    return this.portForThread(threadId).inspect(threadId, instructions, model, reasoningEffort, taskId, role, cwd);
  }

  activity(
    threadId: string,
    instructions?: string,
    model?: string,
    reasoningEffort?: ReasoningEffort,
    taskId?: string,
    role?: ProjectRole,
    cwd?: string,
  ): Promise<Activity> {
    return this.portForThread(threadId).activity(threadId, instructions, model, reasoningEffort, taskId, role, cwd);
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
      this.threadRoutes.delete(threadId);
    }
  }

  readHistory(threadId: string, options?: { taskId?: string; backend?: string; node?: string }): Promise<ExecutionHistory> {
    const route = isSupportedExecutionBackend(options?.backend)
      ? { backend: options.backend, node: options.node }
      : this.threadRoute(threadId);
    return this.backendFor(route.backend, route.node).readHistory(threadId, options);
  }

  async recover(backend?: ExecutionBackend, node?: string | null): Promise<void> {
    if (backend !== undefined) {
      await this.backendFor(backend, node).recover();
      return;
    }
    const entries = [...this.ports.entries()];
    if (entries.length === 0) return;
    const settled = await Promise.allSettled(entries.map(([, port]) => port.recover()));
    const failures = settled
      .map((result, index) => ({ result, route: entries[index]![0] }))
      .filter((entry): entry is { result: PromiseRejectedResult; route: string } => entry.result.status === 'rejected');
    if (failures.length === entries.length) {
      if (failures.length === 1) throw failures[0]!.result.reason;
      throw new AggregateError(
        failures.map(failure => failure.result.reason),
        `Failed to recover execution backends: ${failures.map(failure => `${failure.route}: ${errorMessage(failure.result.reason)}`).join('; ')}`,
      );
    }
  }

  async summarizeTitle(input: { taskId: string; cwd: string; text: string; signal?: AbortSignal }): Promise<string> {
    const preferred = this.resolveTitleBackend();
    const candidates = [...new Set([...(preferred ? [preferred] : []), ...this.ports.keys()])];
    for (const key of candidates) {
      const port = this.ports.get(key);
      if (port?.summarizeTitle) {
        return await port.summarizeTitle(input);
      }
    }
    throw new Error('No registered execution backend supports summarizeTitle');
  }

  setEventHandler(handler: (event: ExecutionEvent) => void): void {
    this.eventHandler = handler;
    for (const port of this.ports.values()) {
      port.setEventHandler?.(handler);
    }
  }

  setObservationResetHandler(handler: () => void): void {
    this.observationResetHandler = handler;
    for (const port of this.ports.values()) {
      port.setObservationResetHandler?.(handler);
    }
  }

  setProjectHandler(handler: Parameters<NonNullable<ExecutionPort['setProjectHandler']>>[0]): void {
    this.projectHandler = handler;
    for (const port of this.ports.values()) {
      port.setProjectHandler?.(handler);
    }
  }

  async close(): Promise<void> {
    const entries = [...this.ports.entries()];
    if (entries.length === 0) return;
    const settled = await Promise.allSettled(entries.map(([, port]) => port.close()));
    const failures = settled
      .map((result, index) => ({ result, route: entries[index]![0] }))
      .filter((entry): entry is { result: PromiseRejectedResult; route: string } => entry.result.status === 'rejected');
    if (failures.length > 0) {
      throw new AggregateError(
        failures.map(failure => failure.result.reason),
        `Failed to close execution backends: ${failures.map(failure => `${failure.route}: ${errorMessage(failure.result.reason)}`).join('; ')}`,
      );
    }
  }

  private threadRoute(threadId: string): ExecutionRoute {
    return this.threadRoutes.get(threadId) ?? this.resolveRoute(threadId);
  }

  private portForThread(threadId: string): ExecutionPort {
    const route = this.threadRoute(threadId);
    return this.backendFor(route.backend, route.node);
  }

  private resolveDefaultBackend(): ExecutionBackend {
    if (this.options.defaultBackend) return this.options.defaultBackend();
    const first = supportedExecutionBackends.find(backend => this.ports.has(backend));
    if (!first) throw new Error('No execution backends are registered');
    return first;
  }

  private resolveTitleBackend(): ExecutionBackend | null {
    if (this.options.titleBackend) return this.options.titleBackend();
    if (this.options.defaultBackend) return this.options.defaultBackend();
    return supportedExecutionBackends.find(backend => this.ports.has(backend)) ?? null;
  }
}
