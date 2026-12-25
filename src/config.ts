import { access, readFile, stat } from 'node:fs/promises';
import { constants, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { projectConfigSchema } from './domain.js';
import {
  agyAppDataDirSchema,
  agyPermissionModeSchema,
  assertSupportedExecutionBackends,
  coordinatorRotationConfigSchema,
  daemonSettingsSchema,
  DEFAULT_EXECUTION_NODE,
  executionConfigSchema,
  executionNodesSchema,
  isWildcardHost,
  maxConcurrentWorkersSchema,
  normalizeDaemonSettings,
  normalizeExecutionNode,
  stripReloadableExecutionNodeFields,
  validateMaxConcurrentWorkersConfig,
  type ExecutionNodeConfig,
} from './execution.js';

const environmentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use an environment variable name, not a credential');
const positiveMilliseconds = z.number().int().positive();

export const statusSurfaceConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  pinTopNotice: z.boolean().default(true),
  debounceMs: positiveMilliseconds.default(2_000),
  minUpdateIntervalMs: positiveMilliseconds.default(5_000),
  urgentDebounceMs: positiveMilliseconds.default(500),
  activeElapsedRefreshMs: positiveMilliseconds.default(60_000),
  rotateAfterDays: z.number().int().min(1).max(13).default(12),
});

export const decisionCardsConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
});

export const watchdogConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  inactivityWarnMs: positiveMilliseconds.default(15 * 60_000),
  stuckToolWarnMs: positiveMilliseconds.default(20 * 60_000),
  hardTimeoutMs: positiveMilliseconds.default(45 * 60_000),
  hardAction: z.enum(['warn_only', 'interrupt_and_report']).default('warn_only'),
  mirrorWarnToFeishu: z.boolean().default(false),
});
export type WatchdogConfig = z.infer<typeof watchdogConfigSchema>;

export const mailboxBatchConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  maxItems: z.number().int().min(1).max(50).default(6),
  maxChars: z.number().int().min(1_024).max(131_072).default(24_576),
});
export type MailboxBatchConfig = z.infer<typeof mailboxBatchConfigSchema>;

export const mailboxConfigSchema = z.strictObject({
  batch: mailboxBatchConfigSchema.prefault({}),
});
export type MailboxConfig = z.infer<typeof mailboxConfigSchema>;

export const configSchema = z.strictObject({
  dataDir: z.string().min(1).default('./data'),
  dashboard: z.strictObject({
    host: z.enum(['127.0.0.1', '0.0.0.0']).default('0.0.0.0'),
    port: z.number().int().min(1).max(65535).default(8787),
  }).default({ host: '0.0.0.0', port: 8787 }),
  engineering: z.strictObject({
    skillPath: z.string().min(1).optional(),
    coordinatorPromptPath: z.string().trim().min(1).optional(),
  }).optional(),
  projects: z.array(projectConfigSchema).default([]).superRefine((projects, context) => {
    const ids = new Set<string>(), repositories = new Set<string>();
    for (const project of projects) {
      if (ids.has(project.id)) context.addIssue({ code: 'custom', message: 'Project IDs must be unique' });
      ids.add(project.id);
      for (const repository of project.repositories) {
        const name = repository.name.toLowerCase();
        if (repositories.has(name)) context.addIssue({ code: 'custom', message: 'A repository can belong to only one coordinated project' });
        repositories.add(name);
      }
    }
  }),
  recovery: z.strictObject({
    maxAttempts: z.number().int().nonnegative().default(3),
    retryDelayMs: positiveMilliseconds.default(1000),
    maxRetryDelayMs: positiveMilliseconds.default(60_000),
  }).prefault({}),
  mailbox: mailboxConfigSchema.prefault({}),
  watchdog: watchdogConfigSchema.prefault({}),
  github: z.strictObject({
    tokenEnv: environmentName.default('GITHUB_TOKEN'),
    apiUrl: z.url().refine(value => ['http:', 'https:'].includes(new URL(value).protocol)).default('https://api.github.com'),
    requestTimeoutMs: positiveMilliseconds.default(30_000),
  }).default(() => ({ tokenEnv: 'GITHUB_TOKEN', apiUrl: 'https://api.github.com', requestTimeoutMs: 30_000 })),
  feishu: z.strictObject({
    appIdEnv: environmentName.default('FEISHU_APP_ID'),
    appSecretEnv: environmentName.default('FEISHU_APP_SECRET'),
    userOpenId: z.string().min(1),
    collaborativeChatIds: z.array(z.string().trim().min(1)).default([]),
    quietStatusChatIds: z.array(z.string().trim().min(1)).default([]),
    statusSurface: statusSurfaceConfigSchema.prefault({}),
    decisionCards: decisionCardsConfigSchema.prefault({}),
  }),
  execution: executionConfigSchema.extend({
    coordinatorRotation: coordinatorRotationConfigSchema.optional(),
    maxConcurrentWorkers: maxConcurrentWorkersSchema.optional(),
    nodes: executionNodesSchema.optional(),
    backends: z.strictObject({
      codex: z.strictObject({
        ...daemonSettingsSchema.shape,
        approvalPolicy: z.enum(['untrusted', 'on-request', 'never']).default('on-request'),
        sandbox: z.enum(['read-only', 'workspace-write', 'danger-full-access']).default('workspace-write'),
        requestTimeoutMs: positiveMilliseconds.default(120_000),
        titleTimeoutMs: positiveMilliseconds.default(60_000),
      }).transform((value, context) => {
        try { return { ...value, ...normalizeDaemonSettings(value), command: undefined }; }
        catch (error) { context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error) }); return z.NEVER; }
      }).prefault({}),
      agy: z.strictObject({
        executable: z.string().min(1).default('agy'),
        permissionMode: agyPermissionModeSchema.default('default'),
        sandbox: z.boolean().default(false),
        includeDefaultCustomizations: z.boolean().default(true),
        appDataDir: agyAppDataDirSchema.optional(),
        requestTimeoutMs: positiveMilliseconds.default(120_000),
        titleTimeoutMs: positiveMilliseconds.default(60_000),
        mcpHost: z.string().trim().min(1).default('0.0.0.0'),
        mcpPort: z.number().int().min(0).max(65535).default(0),
        mcpPublicHost: z.string().trim().min(1).optional(),
      }).prefault({}),
    }).prefault({ codex: {}, agy: {} }),
  }).superRefine((execution, context) => {
    try { assertSupportedExecutionBackends(execution); }
    catch (error) { context.addIssue({ code: 'custom', message: error instanceof Error ? error.message : String(error), path: ['coordinator'] }); }
    const nodes = execution.nodes ?? {};
    for (const slotError of validateMaxConcurrentWorkersConfig(execution.maxConcurrentWorkers, nodes)) {
      context.addIssue({ code: 'custom', message: slotError, path: ['maxConcurrentWorkers'] });
    }
    const profiles = [['coordinator', execution.coordinator] as const, ...execution.worker.map((profile, index) => [`worker[${index}]`, profile] as const)];
    for (const [role, profile] of profiles) {
      const node = normalizeExecutionNode(profile.node);
      if (node === DEFAULT_EXECUTION_NODE) continue;
      if (!nodes[node]) {
        context.addIssue({ code: 'custom', message: `${role} references undeclared execution node "${node}"`, path: ['nodes'] });
      } else if (profile.backend !== 'agy') {
        context.addIssue({ code: 'custom', message: `${role} uses backend "${profile.backend}" on remote node "${node}"; remote SSH nodes support only agy`, path: ['nodes', node] });
      }
    }
    const remoteNodes = Object.keys(nodes);
    if (remoteNodes.length === 0) return;
    const publicHost = execution.backends.agy.mcpPublicHost;
    if (!publicHost || isWildcardHost(publicHost)) {
      context.addIssue({
        code: 'custom',
        message: 'execution.backends.agy.mcpPublicHost must name a LAN address of this host that remote execution nodes can reach',
        path: ['backends', 'agy', 'mcpPublicHost'],
      });
    }
    if (remoteNodes.length > 1 && execution.backends.agy.mcpPort !== 0) {
      context.addIssue({
        code: 'custom',
        message: 'execution.backends.agy.mcpPort must be 0 when several remote nodes are configured, because each node bridge listens on its own port',
        path: ['backends', 'agy', 'mcpPort'],
      });
    }
  }),
  pollIntervalMs: positiveMilliseconds.default(30_000),
  executionPollMs: positiveMilliseconds.default(2_000),
  maxAttachmentBytes: z.number().int().positive().default(20 * 1024 * 1024),
});

export type Config = z.infer<typeof configSchema>;

export function isQuietStatusChat(
  feishu: Pick<Config['feishu'], 'quietStatusChatIds'>,
  chatId: string,
): boolean {
  return feishu.quietStatusChatIds.includes(chatId);
}

export function remoteNodeAgySettings(execution: Config['execution'], node: ExecutionNodeConfig) {
  const { mcpHost: _host, mcpPort: _port, mcpPublicHost: _publicHost, ...inherited } = execution.backends.agy;
  return { ...inherited, ...node.agy };
}

export function resolveConfiguredPaths(config: Config, directory: string): Config {
  config.dataDir = resolve(directory, config.dataDir);
  for (const project of config.projects) {
    project.directory = resolve(directory, project.directory);
    if (project.coordinatorPromptPath) {
      project.coordinatorPromptPath = resolve(directory, project.coordinatorPromptPath);
    }
    if (project.workerPromptPath) {
      project.workerPromptPath = resolve(directory, project.workerPromptPath);
    }
  }
  const guidance = config.engineering;
  if (guidance) {
    if (guidance.skillPath) guidance.skillPath = resolve(directory, guidance.skillPath);
    if (guidance.coordinatorPromptPath) guidance.coordinatorPromptPath = resolve(directory, guidance.coordinatorPromptPath);
  }
  return config;
}

export async function loadConfigWithoutPromptFileValidation(path: string): Promise<Config> {
  const configPath = resolve(path);
  const directory = dirname(configPath);
  const raw: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  const config = configSchema.parse(raw);
  return resolveConfiguredPaths(config, directory);
}

export async function loadConfig(path: string): Promise<Config> {
  const config = await loadConfigWithoutPromptFileValidation(path);
  const filesToCheck: Array<{ path: string; label: string }> = [];
  if (config.engineering?.skillPath) {
    filesToCheck.push({ path: config.engineering.skillPath, label: 'Engineering guidance' });
  }
  if (config.engineering?.coordinatorPromptPath) {
    filesToCheck.push({ path: config.engineering.coordinatorPromptPath, label: 'Engineering guidance' });
  }
  for (const project of config.projects) {
    if (project.coordinatorPromptPath) {
      filesToCheck.push({
        path: project.coordinatorPromptPath,
        label: `Project "${project.id}" coordinator overlay prompt`,
      });
    }
    if (project.workerPromptPath) {
      filesToCheck.push({
        path: project.workerPromptPath,
        label: `Project "${project.id}" worker overlay prompt`,
      });
    }
  }
  for (const item of filesToCheck) {
    await access(item.path, constants.R_OK);
    if (!(await stat(item.path)).isFile() || !(await readFile(item.path, 'utf8')).trim()) {
      throw new Error(`${item.label} must be a readable, nonempty file: ${item.path}`);
    }
  }
  return config;
}

export interface ReloadedConfigChanges {
  deliveryChangedProjectIds: string[];
  instructionsChangedProjectIds: string[];
  promptChanged?: boolean;
  remoteExecutionChanged?: boolean;
  workerSlotsChanged?: boolean;
}

function extractNodeConcurrencyLimits(
  nodes: Config['execution']['nodes'],
): Record<string, number | undefined> {
  const result: Record<string, number | undefined> = {};
  for (const [name, node] of Object.entries(nodes ?? {})) {
    result[name] = node.maxConcurrentWorkers;
  }
  return result;
}

export function applyReloadableConfig(target: Config, next: Config): ReloadedConfigChanges {
  const remoteExecutionChanged = !isDeepStrictEqual(
    stripReloadableExecutionNodeFields(target.execution.nodes),
    stripReloadableExecutionNodeFields(next.execution.nodes),
  )
    || target.execution.backends.agy.mcpPublicHost !== next.execution.backends.agy.mcpPublicHost
    || target.execution.backends.agy.mcpHost !== next.execution.backends.agy.mcpHost
    || target.execution.backends.agy.mcpPort !== next.execution.backends.agy.mcpPort;
  const workerSlotsChanged = !isDeepStrictEqual(
    target.execution.maxConcurrentWorkers,
    next.execution.maxConcurrentWorkers,
  )
    || !isDeepStrictEqual(
      extractNodeConcurrencyLimits(target.execution.nodes),
      extractNodeConcurrencyLimits(next.execution.nodes),
    );
  target.execution = next.execution;
  target.mailbox = next.mailbox;
  target.watchdog = next.watchdog;
  const previousBasePromptPath = target.engineering?.coordinatorPromptPath;
  const nextPromptPath = next.engineering?.coordinatorPromptPath;
  let promptChanged = previousBasePromptPath !== nextPromptPath;
  if (nextPromptPath !== undefined) {
    target.engineering = { ...target.engineering, coordinatorPromptPath: nextPromptPath };
  } else if (target.engineering && 'coordinatorPromptPath' in target.engineering) {
    const { coordinatorPromptPath: _removed, ...rest } = target.engineering;
    target.engineering = Object.values(rest).some(value => value !== undefined) ? rest : undefined;
  }
  target.feishu.decisionCards = structuredClone(next.feishu.decisionCards);
  target.feishu.collaborativeChatIds = [...next.feishu.collaborativeChatIds];
  target.feishu.quietStatusChatIds = [...next.feishu.quietStatusChatIds];
  const deliveryChangedProjectIds: string[] = [];
  const instructionsChangedProjectIds: string[] = [];
  const nextById = new Map(next.projects.map(project => [project.id, project]));
  for (const existing of target.projects) {
    const updated = nextById.get(existing.id);
    if (!updated || updated.directory !== existing.directory) continue;
    existing.repositories = structuredClone(updated.repositories);
    if (updated.githubFilter !== undefined) {
      existing.githubFilter = structuredClone(updated.githubFilter);
    } else {
      delete existing.githubFilter;
    }
    existing.trust = structuredClone(updated.trust);
    if (!isDeepStrictEqual(existing.delivery, updated.delivery)) {
      deliveryChangedProjectIds.push(existing.id);
    }
    existing.delivery = structuredClone(updated.delivery);
    existing.dispatchContext = structuredClone(updated.dispatchContext);
    if (existing.coordinatorPromptPath !== updated.coordinatorPromptPath) {
      promptChanged = true;
    }
    if (updated.coordinatorPromptPath !== undefined) {
      existing.coordinatorPromptPath = updated.coordinatorPromptPath;
    } else {
      delete existing.coordinatorPromptPath;
    }
    if (existing.workerPromptPath !== updated.workerPromptPath) {
      promptChanged = true;
    }
    if (updated.workerPromptPath !== undefined) {
      existing.workerPromptPath = updated.workerPromptPath;
    } else {
      delete existing.workerPromptPath;
    }
    if (existing.instructions !== updated.instructions) {
      instructionsChangedProjectIds.push(existing.id);
    }
    existing.instructions = updated.instructions;
  }
  return {
    deliveryChangedProjectIds,
    instructionsChangedProjectIds,
    ...(promptChanged ? { promptChanged: true } : {}),
    ...(remoteExecutionChanged ? { remoteExecutionChanged: true } : {}),
    ...(workerSlotsChanged ? { workerSlotsChanged: true } : {}),
  };
}

export class ExecutionConfigWatcher {
  private watcher: FSWatcher | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private loading = false;
  private dirty = false;
  constructor(
    private readonly path: string,
    private readonly target: Config,
    private readonly diagnostic: (error: unknown) => void,
    private readonly onReloaded?: (changes: ReloadedConfigChanges) => void,
  ) {}
  start(): void {
    const directory = dirname(this.path), filename = basename(this.path);
    this.watcher = watch(directory, { persistent: false }, (_event, changed) => {
      if (changed === undefined || changed === filename) this.schedule();
    });
  }
  close(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.watcher?.close();
    this.watcher = undefined;
  }
  private schedule(): void {
    if (this.loading) { this.dirty = true; return; }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.reload();
    }, 100);
  }
  private async reload(): Promise<void> {
    if (this.loading) { this.dirty = true; return; }
    this.loading = true;
    try {
      const next = await loadConfig(this.path);
      const changes = applyReloadableConfig(this.target, next);
      if (
        changes.deliveryChangedProjectIds.length > 0
        || changes.instructionsChangedProjectIds.length > 0
        || changes.promptChanged
        || changes.remoteExecutionChanged
        || changes.workerSlotsChanged
      ) {
        this.onReloaded?.(changes);
      }
    } catch (error) {
      this.diagnostic(error);
    } finally {
      this.loading = false;
      if (this.dirty) { this.dirty = false; this.schedule(); }
    }
  }
}
