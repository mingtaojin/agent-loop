import { access, readFile, stat } from 'node:fs/promises';
import { constants, watch, type FSWatcher } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { errorMessage, projectConfigSchema } from './domain.js';
import {
  agyAppDataDirSchema,
  agyPermissionModeSchema,
  assertSupportedExecutionBackends,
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
import { builtInRolePromptPath, readValidatedPromptFile } from './control/coordinator-prompts.js';

const environmentName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'Use an environment variable name, not a credential');
const positiveMilliseconds = z.number().int().positive();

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
  }).default({ maxAttempts: 3, retryDelayMs: 1000, maxRetryDelayMs: 60_000 }),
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
  }),
  execution: executionConfigSchema.extend({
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

export function remoteNodeAgySettings(execution: Config['execution'], node: ExecutionNodeConfig) {
  const { mcpHost: _host, mcpPort: _port, mcpPublicHost: _publicHost, ...inherited } = execution.backends.agy;
  return { ...inherited, ...node.agy };
}

export async function loadConfigWithoutPromptFileValidation(path: string): Promise<Config> {
  const configPath = resolve(path);
  const directory = dirname(configPath);
  const raw: unknown = JSON.parse(await readFile(configPath, 'utf8'));
  const config = configSchema.parse(raw);
  config.dataDir = resolve(directory, config.dataDir);
  for (const project of config.projects) {
    project.directory = resolve(directory, project.directory);
    if (project.coordinatorPromptPath) {
      project.coordinatorPromptPath = resolve(directory, project.coordinatorPromptPath);
    }
  }
  const guidance = config.engineering;
  if (guidance) {
    if (guidance.skillPath) guidance.skillPath = resolve(directory, guidance.skillPath);
    if (guidance.coordinatorPromptPath) guidance.coordinatorPromptPath = resolve(directory, guidance.coordinatorPromptPath);
  }
  return config;
}

export async function loadConfig(path: string): Promise<Config> {
  const config = await loadConfigWithoutPromptFileValidation(path);
  const guidance = config.engineering;
  if (guidance) {
    for (const file of [guidance.skillPath, guidance.coordinatorPromptPath]) {
      if (!file) continue;
      await access(file, constants.R_OK);
      if (!(await stat(file)).isFile() || !(await readFile(file, 'utf8')).trim()) {
        throw new Error(`Engineering guidance must be a readable, nonempty file: ${file}`);
      }
    }
  }
  for (const project of config.projects) {
    if (!project.coordinatorPromptPath) continue;
    await readValidatedPromptFile(project.coordinatorPromptPath, `Project "${project.id}" coordinator overlay prompt`);
  }
  return config;
}

function applyGlobalCoordinatorPromptPath(target: Config, nextPromptPath: string | undefined): void {
  if (nextPromptPath !== undefined) {
    target.engineering = { ...target.engineering, coordinatorPromptPath: nextPromptPath };
  } else if (target.engineering && 'coordinatorPromptPath' in target.engineering) {
    const { coordinatorPromptPath: _removed, ...rest } = target.engineering;
    target.engineering = Object.values(rest).some(value => value !== undefined) ? rest : undefined;
  }
}

function applyProjectOverlayPath(
  project: Config['projects'][number],
  nextPromptPath: string | undefined,
): void {
  if (nextPromptPath !== undefined) {
    project.coordinatorPromptPath = nextPromptPath;
  } else {
    delete project.coordinatorPromptPath;
  }
}

function applyProjectGitHubFilter(
  project: Config['projects'][number],
  nextFilter: Config['projects'][number]['githubFilter'],
): void {
  if (nextFilter !== undefined) {
    project.githubFilter = nextFilter;
  } else {
    delete project.githubFilter;
  }
}

export function applyReloadableConfig(target: Config, next: Config): void {
  if (!isDeepStrictEqual(
    stripReloadableExecutionNodeFields(target.execution.nodes),
    stripReloadableExecutionNodeFields(next.execution.nodes),
  )) {
    throw new Error('execution.nodes changed; restart Agent Loop to register remote execution nodes');
  }
  target.execution = next.execution;
  target.mailbox = next.mailbox;
  target.watchdog = next.watchdog;
  applyGlobalCoordinatorPromptPath(target, next.engineering?.coordinatorPromptPath);
  const nextProjects = new Map(next.projects.map(project => [project.id, project]));
  for (const project of target.projects) {
    const updated = nextProjects.get(project.id);
    if (!updated) continue;
    project.instructions = updated.instructions;
    project.repositories = updated.repositories;
    applyProjectGitHubFilter(project, updated.githubFilter);
    applyProjectOverlayPath(project, updated.coordinatorPromptPath);
  }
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
    private readonly onReload?: () => void | Promise<void>,
  ) {}
  start(): void {
    const directory = dirname(this.path), filename = basename(this.path);
    this.watcher = watch(directory, { persistent: false }, (_event, changed) => {
      if (!changed || changed === filename) this.schedule();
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
      const next = await loadConfigWithoutPromptFileValidation(this.path);
      if (!isDeepStrictEqual(
        stripReloadableExecutionNodeFields(this.target.execution.nodes),
        stripReloadableExecutionNodeFields(next.execution.nodes),
      )) {
        throw new Error('execution.nodes changed; restart Agent Loop to register remote execution nodes');
      }

      let globalValid = true;
      const nextGlobalPromptPath = next.engineering?.coordinatorPromptPath;
      try {
        if (nextGlobalPromptPath !== undefined) {
          await readValidatedPromptFile(nextGlobalPromptPath, 'Engineering guidance');
        } else {
          await readValidatedPromptFile(builtInRolePromptPath('coordinator'), 'Coordinator global base prompt');
        }
      } catch (error) {
        globalValid = false;
        this.diagnostic(error);
      }

      if (globalValid) {
        this.target.execution = next.execution;
        this.target.mailbox = next.mailbox;
        this.target.watchdog = next.watchdog;
        applyGlobalCoordinatorPromptPath(this.target, nextGlobalPromptPath);
      }

      const nextProjects = new Map(next.projects.map(project => [project.id, project]));
      for (const project of this.target.projects) {
        const updated = nextProjects.get(project.id);
        if (!updated) continue;
        project.instructions = updated.instructions;
        project.repositories = updated.repositories;
        applyProjectGitHubFilter(project, updated.githubFilter);
        if (updated.coordinatorPromptPath === undefined) {
          applyProjectOverlayPath(project, undefined);
          continue;
        }
        try {
          await readValidatedPromptFile(
            updated.coordinatorPromptPath,
            `Project "${project.id}" coordinator overlay prompt`,
          );
          applyProjectOverlayPath(project, updated.coordinatorPromptPath);
        } catch (error) {
          this.diagnostic(new Error(`Project "${project.id}" coordinator overlay reload rejected; keeping last-known-good: ${errorMessage(error)}`));
        }
      }

      if (this.onReload) {
        try {
          await this.onReload();
        } catch (error) {
          this.diagnostic(error);
        }
      }
    } catch (error) {
      this.diagnostic(error);
    } finally {
      this.loading = false;
      if (this.dirty) { this.dirty = false; this.schedule(); }
    }
  }
}
