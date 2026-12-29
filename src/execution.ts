import { posix } from 'node:path';
import { z } from 'zod';

export const executionRoleSchema = z.enum(['coordinator', 'worker']);
export type ExecutionRole = z.infer<typeof executionRoleSchema>;

export const supportedExecutionBackends = ['codex', 'agy'] as const;
export type ExecutionBackend = typeof supportedExecutionBackends[number];

export const reasoningEffortSchema = z.enum(['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh']);
export type ReasoningEffort = z.infer<typeof reasoningEffortSchema>;

export interface ExecutionCapabilities {
  readonly backend: ExecutionBackend;
  readonly supportsMidTurnSteer: boolean;
  readonly supportsNativeApprovals: boolean;
  readonly supportsNativeQuestions: boolean;
  readonly supportsStatelessTitle: boolean;
  readonly ownsCanonicalHistory: boolean;
  readonly supportsBatchDelivery?: boolean;
}

export const defaultCapabilitiesByBackend: Readonly<Record<ExecutionBackend, ExecutionCapabilities>> = {
  codex: {
    backend: 'codex',
    supportsMidTurnSteer: true,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: true,
    supportsBatchDelivery: true,
  },
  agy: {
    backend: 'agy',
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: false,
    supportsBatchDelivery: true,
  },
};

export function isSupportedExecutionBackend(value: string | undefined | null): value is ExecutionBackend {
  return value !== undefined && value !== null && (supportedExecutionBackends as readonly string[]).includes(value);
}

export function defaultExecutionCapabilities(backend: ExecutionBackend): ExecutionCapabilities {
  return defaultCapabilitiesByBackend[backend];
}

export const AGY_PROMPT_GUIDANCE = '当前可用 MCP 宿主工具：project_board、manage_business_task、manage_worker、manage_decision、manage_project_rule、manage_reminder、send_agent_message、send_group_message。';
export const AGY_WORKER_PROMPT_GUIDANCE = '当前可用 MCP 宿主工具：project_board、manage_reminder、send_agent_message。';

export function executionBackendPromptGuidance(
  backend: ExecutionBackend,
  role: ExecutionRole = 'coordinator',
): string | undefined {
  if (backend !== 'agy') return undefined;
  return role === 'worker' ? AGY_WORKER_PROMPT_GUIDANCE : AGY_PROMPT_GUIDANCE;
}

export const daemonSettingsSchema = z.object({
  command: z.array(z.string().min(1)).min(1).optional(),
  executable: z.string().min(1).optional(),
  socketPath: z.string().min(1).optional(),
});

export function normalizeDaemonSettings(input: z.infer<typeof daemonSettingsSchema>) {
  const { command, ...settings } = daemonSettingsSchema.parse(input);
  const executable = settings.executable ?? command?.[0] ?? 'codex';
  if (command && settings.executable && command[0] !== settings.executable) throw new Error('execution.backends.codex.command and executable disagree.');
  if (command && command.length > 2) {
    throw new Error('execution.backends.codex.command cannot contain model overrides; configure role execution profiles instead.');
  }
  return { executable, socketPath: settings.socketPath };
}
export type DaemonSettings = ReturnType<typeof normalizeDaemonSettings>;

export const DEFAULT_EXECUTION_NODE = 'local';

const wildcardHosts = new Set(['0.0.0.0', '::', '[::]']);

export function isWildcardHost(host: string): boolean {
  return wildcardHosts.has(host.trim());
}

export const executionNodeNameSchema = z.string().trim().min(1).max(64)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'Execution node names use lowercase letters, digits, dot, underscore or hyphen');

export function normalizeExecutionNode(node?: string | null): string {
  return node || DEFAULT_EXECUTION_NODE;
}

export interface ExecutionRoute {
  readonly backend: ExecutionBackend;
  readonly node: string;
}

export function executionRouteKey(backend: ExecutionBackend, node?: string | null): string {
  const normalized = normalizeExecutionNode(node);
  return normalized === DEFAULT_EXECUTION_NODE ? backend : `${backend}@${normalized}`;
}

export function parseExecutionRouteKey(key: string): ExecutionRoute {
  const separator = key.indexOf('@');
  const backend = separator === -1 ? key : key.slice(0, separator);
  if (!isSupportedExecutionBackend(backend)) throw new Error(`Unsupported execution route: ${key}`);
  const node = separator === -1 ? DEFAULT_EXECUTION_NODE : executionNodeNameSchema.parse(key.slice(separator + 1));
  return { backend, node };
}

export const executionProfileSchema = z.strictObject({
  backend: z.string().trim().min(1),
  node: executionNodeNameSchema.optional(),
  model: z.string().trim().min(1),
  reasoningEffort: reasoningEffortSchema,
}).transform(({ node, ...profile }): { backend: string; node?: string; model: string; reasoningEffort: ReasoningEffort } =>
  node === undefined || node === DEFAULT_EXECUTION_NODE ? profile : { ...profile, node });
export type ExecutionProfile = z.infer<typeof executionProfileSchema>;

export function executionProfileRoute(profile: ExecutionProfile): ExecutionRoute {
  if (!isSupportedExecutionBackend(profile.backend)) throw new Error(`Unsupported execution backend: ${profile.backend}`);
  return { backend: profile.backend, node: normalizeExecutionNode(profile.node) };
}

export const workerCapabilityProfileSchema = z.strictObject({
  backend: z.string().trim().min(1),
  model: z.string().trim().min(1),
  reasoningEffort: reasoningEffortSchema,
});
export type WorkerCapabilityProfile = z.infer<typeof workerCapabilityProfileSchema>;

export function sameWorkerCapabilityProfile(
  left: WorkerCapabilityProfile,
  right: WorkerCapabilityProfile,
): boolean {
  return left.backend === right.backend
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort;
}

export function workerCapabilityFromProfile(
  profile: ExecutionProfile,
): WorkerCapabilityProfile {
  return {
    backend: profile.backend,
    model: profile.model,
    reasoningEffort: profile.reasoningEffort,
  };
}

export function workerCapabilityAllowlist(
  execution: { readonly worker: readonly ExecutionProfile[] },
): WorkerCapabilityProfile[] {
  const seen = new Set<string>();
  const result: WorkerCapabilityProfile[] = [];
  for (const profile of execution.worker) {
    const capability = workerCapabilityFromProfile(profile);
    const identity = JSON.stringify([capability.backend, capability.model, capability.reasoningEffort]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push(capability);
  }
  return result;
}

export const workerNodePoolSchema = z.array(executionNodeNameSchema).min(1).max(64)
  .superRefine((nodes, context) => {
    const seen = new Set<string>();
    for (const [index, node] of nodes.entries()) {
      if (seen.has(node)) {
        context.addIssue({ code: 'custom', path: [index], message: `Duplicate execution node "${node}" in node pool` });
      }
      seen.add(node);
    }
  });
export type WorkerNodePool = z.infer<typeof workerNodePoolSchema>;

export const workerQueuePrioritySchema = z.enum(['high', 'normal', 'low']);
export type WorkerQueuePriority = z.infer<typeof workerQueuePrioritySchema>;

export const workerEffectiveSlotPrioritySchema = z.enum(['user_followup', 'high', 'normal', 'low']);
export type WorkerEffectiveSlotPriority = z.infer<typeof workerEffectiveSlotPrioritySchema>;

const WORKER_SLOT_PRIORITY_RANKS: Readonly<Record<WorkerEffectiveSlotPriority, 0 | 1 | 2 | 3>> = {
  user_followup: 0,
  high: 1,
  normal: 2,
  low: 3,
};

export function workerSlotPriorityRank(priority: WorkerEffectiveSlotPriority): 0 | 1 | 2 | 3 {
  return WORKER_SLOT_PRIORITY_RANKS[priority];
}

export const workerPlacementSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('unbound'),
    candidateNodes: workerNodePoolSchema.nullable(),
  }),
  z.strictObject({
    kind: z.literal('bound'),
    node: executionNodeNameSchema,
  }),
]);
export type WorkerPlacement = z.infer<typeof workerPlacementSchema>;

export const workerExecutionMigrationSchema = z.strictObject({
  from: executionProfileSchema,
  to: executionProfileSchema,
  previousThreadId: z.string().nullable(),
  previousThreadBackend: z.string().nullable(),
  previousThreadNode: z.string().nullable().optional(),
  requestId: z.string().min(1),
  actor: z.string().min(1),
  migratedAt: z.number().int().nonnegative(),
});
export type WorkerExecutionMigration = z.infer<typeof workerExecutionMigrationSchema>;

export const workerExecutionIdentitySchema = z.strictObject({
  capability: workerCapabilityProfileSchema,
  placement: workerPlacementSchema,
  queuePriority: workerQueuePrioritySchema.default('normal'),
  queuedAt: z.number().int().nonnegative(),
  source: z.strictObject({ kind: z.literal('dispatch'), coordinatorTaskId: z.string().min(1), requestId: z.string().min(1) }),
  migrations: z.array(workerExecutionMigrationSchema).optional(),
});
export type WorkerExecutionIdentity = z.infer<typeof workerExecutionIdentitySchema>;

export function boundWorkerProfile(identity: WorkerExecutionIdentity): ExecutionProfile | null {
  if (identity.placement.kind !== 'bound') return null;
  return identity.placement.node === DEFAULT_EXECUTION_NODE
    ? { ...identity.capability }
    : { ...identity.capability, node: identity.placement.node };
}

export function boundWorkerNode(identity: WorkerExecutionIdentity): string | null {
  return identity.placement.kind === 'bound' ? identity.placement.node : null;
}

export function boundWorkerRoute(identity: WorkerExecutionIdentity): ExecutionRoute | null {
  const profile = boundWorkerProfile(identity);
  return profile ? executionProfileRoute(profile) : null;
}

export const workerExecutionProfilesSchema = z.array(executionProfileSchema).min(1)
  .superRefine((profiles, context) => {
    const seen = new Set<string>();
    for (const [index, profile] of profiles.entries()) {
      const identity = JSON.stringify([profile.backend, normalizeExecutionNode(profile.node), profile.model, profile.reasoningEffort]);
      if (seen.has(identity)) context.addIssue({ code: 'custom', path: [index], message: 'Worker execution profiles must be unique' });
      seen.add(identity);
    }
  });
export type WorkerExecutionProfiles = z.infer<typeof workerExecutionProfilesSchema>;

export function sameExecutionProfile(left: ExecutionProfile, right: ExecutionProfile): boolean {
  return left.backend === right.backend
    && normalizeExecutionNode(left.node) === normalizeExecutionNode(right.node)
    && left.model === right.model
    && left.reasoningEffort === right.reasoningEffort;
}

export const agyPermissionModeSchema = z.enum(['bypass', 'default', 'accept-edits', 'auto']);
export const agyAppDataDirSchema = z.string().min(1).refine(
  value => value.trim().length > 0 && value !== '.' && !posix.isAbsolute(value) && !value.includes('..') && !value.includes('/') && !value.includes('\\'),
  'agy appDataDir must be a relative directory name',
);

const absolutePosixPathSchema = z.string().trim().min(1).refine(value => posix.isAbsolute(value), 'Use an absolute POSIX path');
const positiveMillisecondsSchema = z.number().int().positive();
export const workerSlotLimitValueSchema = z.number().int().positive().max(1_000);
export const maxConcurrentWorkersSchema = z.union([
  workerSlotLimitValueSchema,
  z.record(z.string().trim().min(1).max(128), workerSlotLimitValueSchema),
]);
export type MaxConcurrentWorkersConfig = z.infer<typeof maxConcurrentWorkersSchema>;

export const WORKER_SLOT_QUEUED_REASON_PREFIX = '排队等待节点槽位';

export function isWorkerSlotQueuedReason(reason: string | null | undefined): boolean {
  return typeof reason === 'string' && reason.startsWith(WORKER_SLOT_QUEUED_REASON_PREFIX);
}

export function formatWorkerSlotQueuedReason(
  routeKey: string,
  activeCount: number,
  limit: number,
  priority: 'normal' | 'user_followup',
): string {
  const suffix = priority === 'user_followup' ? '，人工追问优先排队中' : '';
  return `${WORKER_SLOT_QUEUED_REASON_PREFIX}（${routeKey}：${activeCount}/${limit}${suffix}）`;
}

export const executionNodeConfigSchema = z.strictObject({
  transport: z.literal('ssh').default('ssh'),
  sshTarget: z.string().trim().min(1).refine(value => !value.startsWith('-'), 'sshTarget must not start with "-"'),
  sshArgs: z.array(z.string().min(1)).default([]),
  remoteHome: absolutePosixPathSchema.optional(),
  remoteDataDir: absolutePosixPathSchema.optional(),
  projectDirectories: z.record(z.string().min(1), absolutePosixPathSchema).default({}),
  maxConcurrentWorkers: workerSlotLimitValueSchema.optional(),
  agy: z.strictObject({
    executable: z.string().min(1).optional(),
    permissionMode: agyPermissionModeSchema.optional(),
    sandbox: z.boolean().optional(),
    includeDefaultCustomizations: z.boolean().optional(),
    appDataDir: agyAppDataDirSchema.optional(),
    requestTimeoutMs: positiveMillisecondsSchema.optional(),
    titleTimeoutMs: positiveMillisecondsSchema.optional(),
  }).optional(),
});
export type ExecutionNodeConfig = z.infer<typeof executionNodeConfigSchema>;

export function stripReloadableExecutionNodeFields(
  nodes: Readonly<Record<string, ExecutionNodeConfig>> | undefined,
): Record<string, Omit<ExecutionNodeConfig, 'maxConcurrentWorkers'>> {
  const result: Record<string, Omit<ExecutionNodeConfig, 'maxConcurrentWorkers'>> = {};
  for (const [name, node] of Object.entries(nodes ?? {})) {
    const { maxConcurrentWorkers: _ignored, ...topology } = node;
    result[name] = topology;
  }
  return result;
}

export function validateMaxConcurrentWorkersConfig(
  maxConcurrentWorkers: MaxConcurrentWorkersConfig | undefined,
  nodes: Readonly<Record<string, ExecutionNodeConfig>>,
): string[] {
  if (maxConcurrentWorkers === undefined || typeof maxConcurrentWorkers === 'number') return [];
  const errors: string[] = [];
  const seenCanonicalRoutes = new Set<string>();
  for (const key of Object.keys(maxConcurrentWorkers)) {
    if (key === DEFAULT_EXECUTION_NODE || Boolean(nodes[key])) {
      continue;
    }
    try {
      const route = parseExecutionRouteKey(key);
      if (route.node !== DEFAULT_EXECUTION_NODE && !nodes[route.node]) {
        errors.push(`execution.maxConcurrentWorkers references undeclared execution node "${route.node}" in key "${key}"`);
        continue;
      }
      if (route.node !== DEFAULT_EXECUTION_NODE && route.backend !== 'agy') {
        errors.push(`execution.maxConcurrentWorkers key "${key}" uses unsupported backend "${route.backend}" on remote node "${route.node}"`);
        continue;
      }
      const canonical = executionRouteKey(route.backend, route.node);
      if (seenCanonicalRoutes.has(canonical)) {
        errors.push(`execution.maxConcurrentWorkers defines duplicate route "${canonical}" via key "${key}"`);
        continue;
      }
      seenCanonicalRoutes.add(canonical);
    } catch {
      errors.push(`execution.maxConcurrentWorkers key "${key}" must be "${DEFAULT_EXECUTION_NODE}", a declared node name, or a supported execution route (e.g. "codex", "agy", "agy@<node>")`);
    }
  }
  return errors;
}

export function resolvePhysicalNodeSlotLimit(
  execution: {
    readonly maxConcurrentWorkers?: MaxConcurrentWorkersConfig;
    readonly nodes?: Readonly<Record<string, ExecutionNodeConfig>>;
  },
  node: string,
): number | null {
  const normalizedNode = normalizeExecutionNode(node);
  if (normalizedNode !== DEFAULT_EXECUTION_NODE) {
    const nodeLimit = execution.nodes?.[normalizedNode]?.maxConcurrentWorkers;
    if (nodeLimit !== undefined) return nodeLimit;
  }
  const configured = execution.maxConcurrentWorkers;
  if (configured !== undefined && typeof configured !== 'number') {
    if (configured[normalizedNode] !== undefined) return configured[normalizedNode]!;
  }
  if (typeof configured === 'number') {
    return configured;
  }
  return null;
}

export function configuredPhysicalNodes(
  execution: { readonly nodes?: Readonly<Record<string, ExecutionNodeConfig>> },
): string[] {
  return [DEFAULT_EXECUTION_NODE, ...Object.keys(execution.nodes ?? {}).sort()];
}

export function resolveWorkerSlotLimit(
  execution: {
    readonly maxConcurrentWorkers?: MaxConcurrentWorkersConfig;
    readonly nodes?: Readonly<Record<string, ExecutionNodeConfig>>;
  },
  route: ExecutionRoute,
): number | null {
  const normalizedNode = normalizeExecutionNode(route.node);
  const canonicalRoute = executionRouteKey(route.backend, normalizedNode);
  const explicitRouteAlias = `${route.backend}@${normalizedNode}`;
  const configured = execution.maxConcurrentWorkers;

  if (configured !== undefined && typeof configured !== 'number') {
    if (configured[explicitRouteAlias] !== undefined) return configured[explicitRouteAlias]!;
    const collidesWithRemoteNode = normalizedNode === DEFAULT_EXECUTION_NODE && Boolean(execution.nodes?.[canonicalRoute]);
    if (!collidesWithRemoteNode && configured[canonicalRoute] !== undefined) return configured[canonicalRoute]!;
  }
  if (normalizedNode !== DEFAULT_EXECUTION_NODE) {
    const nodeLimit = execution.nodes?.[normalizedNode]?.maxConcurrentWorkers;
    if (nodeLimit !== undefined) return nodeLimit;
  }
  if (configured !== undefined && typeof configured !== 'number') {
    if (configured[normalizedNode] !== undefined) return configured[normalizedNode]!;
  }
  if (typeof configured === 'number') {
    return configured;
  }
  return null;
}

export const executionNodesSchema = z.record(z.string(), executionNodeConfigSchema).superRefine((nodes, context) => {
  for (const name of Object.keys(nodes)) {
    if (name === DEFAULT_EXECUTION_NODE) {
      context.addIssue({ code: 'custom', path: [name], message: `"${DEFAULT_EXECUTION_NODE}" is reserved for the local execution node` });
    } else if (!executionNodeNameSchema.safeParse(name).success || name !== name.trim()) {
      context.addIssue({ code: 'custom', path: [name], message: `Invalid execution node name "${name}": use 1-64 lowercase letters, digits, dot, underscore or hyphen` });
    }
  }
});

function replaceHomePrefix(path: string, localHome: string, remoteHome: string | undefined): string {
  const home = localHome.replace(/\/+$/, '');
  if (!remoteHome || !home) return path;
  if (path === home) return remoteHome;
  if (path.startsWith(`${home}/`)) return posix.join(remoteHome, path.slice(home.length + 1));
  return path;
}

export function remoteProjectDirectory(node: ExecutionNodeConfig, projectId: string, localPath: string, localHome: string): string {
  return node.projectDirectories[projectId] ?? replaceHomePrefix(localPath, localHome, node.remoteHome);
}

export function remoteSkillPath(node: ExecutionNodeConfig, localPath: string, localHome: string): string {
  return replaceHomePrefix(localPath, localHome, node.remoteHome);
}

export function remoteDataRoot(node: ExecutionNodeConfig): string {
  return node.remoteDataDir ?? (node.remoteHome ? posix.join(node.remoteHome, '.agent-loop-remote') : '/tmp/agent-loop-remote');
}

export function remoteTaskDirectory(node: ExecutionNodeConfig, taskId: string): string {
  return posix.join(remoteDataRoot(node), 'tasks', taskId);
}

export function remoteAnchorCwd(node: ExecutionNodeConfig): string {
  return posix.join(remoteDataRoot(node), 'agy-runtime-cwd');
}

export function remoteAttachmentPath(node: ExecutionNodeConfig, taskId: string, inputHash: string, fileName: string): string {
  return posix.join(remoteDataRoot(node), 'attachments', taskId, inputHash, fileName);
}

export class InvalidExecutionProfileError extends Error {
  readonly cleanCreation: boolean;

  constructor(message: string, options?: { cause?: unknown; cleanCreation?: boolean }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'InvalidExecutionProfileError';
    this.cleanCreation = options?.cleanCreation === true;
  }
}

export type AgyReasoningEffort = 'low' | 'medium' | 'high' | 'xhigh';
export interface ResolvedAgyModelProfile {
  readonly family: string;
  readonly effort: AgyReasoningEffort | null;
  readonly fullModelSlug: string;
}

const agyEffortlessModels = new Set([
  'gemini-pro-orchestrator',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator-argon',
]);
const agyThreeTierModels = new Set([
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'gemini-4-carbon',
]);
const agyFourTierModels = new Set([
  'gemini-4-neon',
  'gemini-4-hydrogen',
]);
const agyEffortSuffixPattern = /^(.+)-(low|medium|high|xhigh)$/;

const CODEX_ALLOWED_EFFORTS: readonly ReasoningEffort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const AGY_EFFORTLESS_ALLOWED: readonly ReasoningEffort[] = ['default'];
const AGY_THREE_TIER_ALLOWED: readonly ReasoningEffort[] = ['low', 'medium', 'high'];
const AGY_FOUR_TIER_ALLOWED: readonly ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh'];

export function allowedReasoningEfforts(backend: ExecutionBackend | string, model: string): readonly ReasoningEffort[] {
  if (backend === 'codex') {
    return CODEX_ALLOWED_EFFORTS;
  }
  if (backend === 'agy') {
    const trimmed = model.trim();
    if (!trimmed) return [];
    const suffixMatch = agyEffortSuffixPattern.exec(trimmed);
    const family = suffixMatch ? suffixMatch[1]! : trimmed;
    if (!family) return [];
    if (agyEffortlessModels.has(family)) return AGY_EFFORTLESS_ALLOWED;
    if (agyThreeTierModels.has(family)) return AGY_THREE_TIER_ALLOWED;
    if (agyFourTierModels.has(family)) return AGY_FOUR_TIER_ALLOWED;
    return AGY_FOUR_TIER_ALLOWED;
  }
  return [];
}

export function resolveAgyModelProfile(model: string, reasoningEffort: ReasoningEffort): ResolvedAgyModelProfile {
  const trimmed = model.trim();
  if (!trimmed) throw new InvalidExecutionProfileError('agy model must not be empty');
  if (reasoningEffort === 'none' || reasoningEffort === 'minimal') {
    throw new InvalidExecutionProfileError(`agy backend does not support reasoningEffort "${reasoningEffort}"`);
  }
  const suffixMatch = agyEffortSuffixPattern.exec(trimmed);
  const family = suffixMatch ? suffixMatch[1]! : trimmed;
  const embeddedEffort = suffixMatch ? (suffixMatch[2] as AgyReasoningEffort) : null;
  if (!family) {
    throw new InvalidExecutionProfileError(`Invalid agy model name: ${trimmed}`);
  }
  if (embeddedEffort !== null && reasoningEffort !== embeddedEffort) {
    throw new InvalidExecutionProfileError(
      `agy model "${trimmed}" embeds effort "${embeddedEffort}", which conflicts with reasoningEffort "${reasoningEffort}"`,
    );
  }
  if (agyEffortlessModels.has(family)) {
    if (reasoningEffort !== 'default') {
      throw new InvalidExecutionProfileError(
        `agy model "${family}" requires reasoningEffort "default", got "${reasoningEffort}"`,
      );
    }
    return { family, effort: null, fullModelSlug: family };
  }
  if (agyThreeTierModels.has(family)) {
    if (reasoningEffort === 'default' || reasoningEffort === 'xhigh') {
      throw new InvalidExecutionProfileError(
        `agy model "${family}" supports only low, medium, or high reasoningEffort, got "${reasoningEffort}"`,
      );
    }
    return { family, effort: reasoningEffort, fullModelSlug: `${family}-${reasoningEffort}` };
  }
  if (agyFourTierModels.has(family)) {
    if (reasoningEffort === 'default') {
      throw new InvalidExecutionProfileError(
        `agy model "${family}" supports only low, medium, high, or xhigh reasoningEffort, got "${reasoningEffort}"`,
      );
    }
    return { family, effort: reasoningEffort, fullModelSlug: `${family}-${reasoningEffort}` };
  }
  if (reasoningEffort === 'default') {
    return { family, effort: null, fullModelSlug: family };
  }
  return { family, effort: reasoningEffort, fullModelSlug: `${family}-${reasoningEffort}` };
}

export const executionConfigSchema = z.strictObject({
  coordinator: executionProfileSchema,
  worker: z.union([executionProfileSchema, workerExecutionProfilesSchema]).transform(value => Array.isArray(value) ? value : [value]),
});
export type ExecutionConfig = z.infer<typeof executionConfigSchema>;

export function validateExecutionProfileForBackend(role: string, profile: ExecutionProfile): void {
  if (!(supportedExecutionBackends as readonly string[]).includes(profile.backend)) {
    throw new Error(`Unsupported execution backend for ${role}: ${profile.backend}`);
  }
  if (profile.backend === 'codex') {
    if (!allowedReasoningEfforts('codex', profile.model).includes(profile.reasoningEffort)) {
      throw new InvalidExecutionProfileError(
        `Invalid reasoningEffort "${profile.reasoningEffort}" for ${role}: codex requires one of none, minimal, low, medium, high, or xhigh`,
      );
    }
    return;
  }
  if (profile.backend === 'agy') {
    try {
      resolveAgyModelProfile(profile.model, profile.reasoningEffort);
    } catch (error) {
      if (error instanceof InvalidExecutionProfileError) {
        throw new InvalidExecutionProfileError(`Invalid agy execution profile for ${role}: ${error.message}`);
      }
      throw error;
    }
  }
}

export function validateWorkerCapabilityProfile(role: string, capability: WorkerCapabilityProfile): void {
  validateExecutionProfileForBackend(role, capability);
}

export function assertSupportedExecutionBackends(config: ExecutionConfig): void {
  for (const [role, profile] of [
    ['coordinator', config.coordinator] as const,
    ...config.worker.map((candidate, index) => [`worker[${index}]`, candidate] as const),
  ]) {
    validateExecutionProfileForBackend(role, profile);
  }
}
