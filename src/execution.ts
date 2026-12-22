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
}

export const defaultCapabilitiesByBackend: Readonly<Record<ExecutionBackend, ExecutionCapabilities>> = {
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

export function isSupportedExecutionBackend(value: string | undefined | null): value is ExecutionBackend {
  return value !== undefined && value !== null && (supportedExecutionBackends as readonly string[]).includes(value);
}

export function defaultExecutionCapabilities(backend: ExecutionBackend): ExecutionCapabilities {
  return defaultCapabilitiesByBackend[backend];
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
  profile: executionProfileSchema,
  source: z.strictObject({ kind: z.literal('dispatch'), coordinatorTaskId: z.string().min(1), requestId: z.string().min(1) }),
  migrations: z.array(workerExecutionMigrationSchema).optional(),
});
export type WorkerExecutionIdentity = z.infer<typeof workerExecutionIdentitySchema>;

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

export const executionNodeHostSchema = z.string().trim().min(1).max(255)
  .refine(value => !value.startsWith('-') && !/\s/.test(value), 'host must be a valid hostname or IP address without whitespace');

export const executionNodeConfigSchema = z.strictObject({
  transport: z.literal('ssh').default('ssh'),
  sshTarget: z.string().trim().min(1).refine(value => !value.startsWith('-'), 'sshTarget must not start with "-"'),
  host: executionNodeHostSchema.optional(),
  sshArgs: z.array(z.string().min(1)).default([]),
  remoteHome: absolutePosixPathSchema.optional(),
  remoteDataDir: absolutePosixPathSchema.optional(),
  remoteSkillPath: absolutePosixPathSchema.optional(),
  projectDirectories: z.record(z.string().min(1), absolutePosixPathSchema).default({}),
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

export const executionNodesSchema = z.record(z.string(), executionNodeConfigSchema).superRefine((nodes, context) => {
  for (const name of Object.keys(nodes)) {
    if (name === DEFAULT_EXECUTION_NODE) {
      context.addIssue({ code: 'custom', path: [name], message: `"${DEFAULT_EXECUTION_NODE}" is reserved for the local execution node` });
    } else if (!executionNodeNameSchema.safeParse(name).success || name !== name.trim()) {
      context.addIssue({ code: 'custom', path: [name], message: `Invalid execution node name "${name}": use 1-64 lowercase letters, digits, dot, underscore or hyphen` });
    }
  }
});

const windowsDrivePathPattern = /^[A-Za-z]:\//;

function normalizeSlashes(value: string): string {
  return value.replaceAll('\\', '/').replace(/\/+$/, '');
}

export function replaceHomePrefix(localPath: string, localHome: string, remoteHome: string | undefined): string {
  const home = normalizeSlashes(localHome);
  if (!remoteHome || !home) return localPath;
  const normalizedPath = normalizeSlashes(localPath);
  if (!normalizedPath) return localPath;
  if (windowsDrivePathPattern.test(home)) {
    const lowerHome = home.toLowerCase();
    const lowerPath = normalizedPath.toLowerCase();
    if (lowerPath === lowerHome) return remoteHome;
    if (lowerPath.startsWith(`${lowerHome}/`)) {
      return posix.join(remoteHome, normalizedPath.slice(home.length + 1));
    }
    return localPath;
  }
  if (normalizedPath === home) return remoteHome;
  if (normalizedPath.startsWith(`${home}/`)) return posix.join(remoteHome, normalizedPath.slice(home.length + 1));
  return localPath;
}

export function remoteProjectDirectory(node: ExecutionNodeConfig, projectId: string, localPath: string, localHome: string): string {
  return node.projectDirectories[projectId] ?? replaceHomePrefix(localPath, localHome, node.remoteHome);
}

export function remoteSkillPath(node: ExecutionNodeConfig, localPath: string, localHome: string): string {
  return node.remoteSkillPath ?? replaceHomePrefix(localPath, localHome, node.remoteHome);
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

export class InvalidExecutionProfileError extends Error {}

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

export const DEFAULT_COORDINATOR_ROTATION = {
  maxTurns: 24,
  maxToolCalls: 80,
  maxChars: 80_000,
  maxContextTokens: 250_000,
  maxCompactions: 1,
} as const;

export const coordinatorRotationConfigSchema = z.strictObject({
  maxTurns: z.number().int().positive().max(1_000).default(DEFAULT_COORDINATOR_ROTATION.maxTurns),
  maxToolCalls: z.number().int().positive().max(10_000).nullable().default(DEFAULT_COORDINATOR_ROTATION.maxToolCalls),
  maxChars: z.number().int().positive().max(10_000_000).nullable().default(DEFAULT_COORDINATOR_ROTATION.maxChars),
  maxContextTokens: z.number().int().positive().max(10_000_000).nullable().default(DEFAULT_COORDINATOR_ROTATION.maxContextTokens),
  maxCompactions: z.number().int().positive().max(100).nullable().default(DEFAULT_COORDINATOR_ROTATION.maxCompactions),
});
export type CoordinatorRotationConfig = z.infer<typeof coordinatorRotationConfigSchema>;

export function resolveCoordinatorRotation(config?: CoordinatorRotationConfig): CoordinatorRotationConfig {
  if (!config) return { ...DEFAULT_COORDINATOR_ROTATION };
  return {
    maxTurns: config.maxTurns,
    maxToolCalls: config.maxToolCalls,
    maxChars: config.maxChars,
    maxContextTokens: config.maxContextTokens,
    maxCompactions: config.maxCompactions,
  };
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
    if (profile.reasoningEffort === 'default') {
      throw new InvalidExecutionProfileError(
        `Invalid reasoningEffort "default" for ${role}: codex requires one of none, minimal, low, medium, high, or xhigh`,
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

export function assertSupportedExecutionBackends(config: ExecutionConfig): void {
  for (const [role, profile] of [
    ['coordinator', config.coordinator] as const,
    ...config.worker.map((candidate, index) => [`worker[${index}]`, candidate] as const),
  ]) {
    validateExecutionProfileForBackend(role, profile);
  }
}
