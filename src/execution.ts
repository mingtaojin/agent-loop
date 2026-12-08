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

export const executionProfileSchema = z.strictObject({
  backend: z.string().trim().min(1),
  model: z.string().trim().min(1),
  reasoningEffort: reasoningEffortSchema,
});
export type ExecutionProfile = z.infer<typeof executionProfileSchema>;

export const workerExecutionMigrationSchema = z.strictObject({
  from: executionProfileSchema,
  to: executionProfileSchema,
  previousThreadId: z.string().nullable(),
  previousThreadBackend: z.string().nullable(),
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
      const identity = JSON.stringify(profile);
      if (seen.has(identity)) context.addIssue({ code: 'custom', path: [index], message: 'Worker execution profiles must be unique' });
      seen.add(identity);
    }
  });
export type WorkerExecutionProfiles = z.infer<typeof workerExecutionProfilesSchema>;

export function sameExecutionProfile(left: ExecutionProfile, right: ExecutionProfile): boolean {
  return left.backend === right.backend && left.model === right.model && left.reasoningEffort === right.reasoningEffort;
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
