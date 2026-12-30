import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { access, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { ExecutionConfigWatcher, loadConfig, loadConfigWithoutFileValidation, remoteNodeAgySettings, type Config } from './config.js';
import { inspectCoordinatorPrompts } from './control/coordinator-prompts.js';
import { ControlPlaneRuntime } from './control/runtime.js';
import { GitHubAdapter } from './adapters/github.js';
import { FeishuAdapter } from './adapters/feishu.js';
import { CodexAppServer } from './adapters/codex.js';
import { AgyAppServer } from './adapters/agy.js';
import { SshRemoteFiles } from './adapters/ssh.js';
import {
  executionProfileSchema,
  executionRouteKey,
  remoteAnchorCwd,
  remoteDataRoot,
  remoteProjectDirectory,
  remoteSkillPath,
} from './execution.js';
import type { ExecutionPort } from './ports.js';
import { ControlPlaneStore } from './storage/index.js';
import { errorMessage } from './domain.js';
import { startDashboard } from './dashboard/server.js';

function output(value: unknown): void { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
function secret(name: string): string { const value = process.env[name]; if (!value) throw new Error(`缺少环境变量 ${name}`); return value; }
function hasGitHubRepositories(config: Config): boolean {
  return config.projects.some(project => project.repositories.length > 0);
}

const usage = `Agent Loop

  npm start -- doctor --config config.json
  npm start -- collect --config config.json
  npm start -- status --config config.json
  npm start -- run --config config.json
  npm start -- pause --config config.json --task-id <id> [--reason <text>]
  npm start -- resume --config config.json --task-id <id>
  npm start -- retry-attachment --config config.json --task-id <id> --input-id <id>
  npm start -- migrate-execution --config config.json --task-id <id> --backend <codex|agy> [--node <name>] --model <model> --effort <effort> [--request-id <id>] [--force-offline-abandon]
  npm start -- release-uncertain --config config.json --task-id <id> [--reason <text>]

doctor validates local configuration without starting execution.
collect persists matching GitHub issues into project coordinators.
status reads saved project, actor and diagnostic information.
run starts the resident control-plane service and HTTP API server.
pause marks an actor paused while the service is stopped and holds pending inputs.
resume restores a paused or failed actor while the service is stopped and releases held inputs.
retry-attachment requeues a failed attachment input while the service is stopped.
migrate-execution explicitly migrates a paused or offline failed actor to a target execution profile.
release-uncertain explicitly drops uncertain/delivering mailbox barriers for an actor while the service is stopped.
`;

function remoteExecution(config: Config): { routes: Record<string, ExecutionPort>; remoteFiles: SshRemoteFiles } {
  const nodes = Object.entries(config.execution.nodes ?? {});
  const { mcpHost, mcpPort, mcpPublicHost } = config.execution.backends.agy;
  const routes: Record<string, ExecutionPort> = {};
  for (const [name, node] of nodes) {
    routes[executionRouteKey('agy', name)] = new AgyAppServer({
      ...remoteNodeAgySettings(config.execution, node),
      anchorCwd: remoteAnchorCwd(node),
      transport: { kind: 'ssh', target: node.sshTarget, args: node.sshArgs },
      mcp: { listenHost: mcpHost, listenPort: mcpPort, ...(mcpPublicHost ? { publicHost: mcpPublicHost } : {}) },
    });
  }
  const endpoints = Object.fromEntries(nodes.map(([name, node]) => [name, { target: node.sshTarget, args: node.sshArgs }]));
  return { routes, remoteFiles: new SshRemoteFiles(endpoints) };
}

function describeExecutionNodes(config: Config) {
  const localHome = homedir();
  const skillPath = config.engineering?.skillPath;
  return Object.entries(config.execution.nodes ?? {}).map(([name, node]) => ({
    name,
    transport: node.transport,
    sshTarget: node.sshTarget,
    sshArgs: node.sshArgs,
    agyExecutable: remoteNodeAgySettings(config.execution, node).executable,
    remoteDataDir: remoteDataRoot(node),
    skillPath: skillPath ? remoteSkillPath(node, skillPath, localHome) : null,
    projects: config.projects.map(project => ({
      id: project.id,
      localDirectory: project.directory,
      remoteDirectory: remoteProjectDirectory(node, project.id, project.directory, localHome),
    })),
  }));
}

async function openReadOnlyStoreIfExists(dataDir: string): Promise<ControlPlaneStore | null> {
  try {
    await stat(join(dataDir, 'tasks.sqlite'));
  } catch {
    return null;
  }
  try {
    return new ControlPlaneStore(dataDir, { readOnly: true });
  } catch {
    return null;
  }
}

async function doctor(config: Config): Promise<void> {
  const credentials = [
    ...(hasGitHubRepositories(config) ? [config.github.tokenEnv] : []),
    config.feishu.appIdEnv,
    config.feishu.appSecretEnv,
  ].map(name => ({ name, present: Boolean(process.env[name]) }));
  const projects = await Promise.all(config.projects.map(async project => {
    try {
      const exists = (await stat(project.directory)).isDirectory();
      return { id: project.id, name: project.name, directory: project.directory, repositories: project.repositories.map(item => item.name), exists };
    } catch {
      return { id: project.id, name: project.name, directory: project.directory, repositories: project.repositories.map(item => item.name), exists: false };
    }
  }));
  const store = await openReadOnlyStoreIfExists(config.dataDir);
  let promptSummary;
  try {
    promptSummary = await inspectCoordinatorPrompts(config, store);
  } finally {
    store?.close();
  }
  const userConfigured = !config.feishu.userOpenId.startsWith('REPLACE_');
  const promptsReady = promptSummary.rolePromptError === null
    && promptSummary.workerRolePromptError === null
    && promptSummary.coordinators.every(item => item.errors.length === 0);
  const ready = credentials.every(item => item.present) && projects.every(item => item.exists) && userConfigured && promptsReady;
  output({
    ready,
    node: process.version,
    dataDir: config.dataDir,
    coordinatorPrompt: {
      layerOrder: promptSummary.layerOrder,
      rolePrompt: promptSummary.rolePrompt,
      workerRolePrompt: promptSummary.workerRolePrompt,
      ...(promptSummary.rolePromptError ? { rolePromptError: promptSummary.rolePromptError } : {}),
      ...(promptSummary.workerRolePromptError ? { workerRolePromptError: promptSummary.workerRolePromptError } : {}),
    },
    coordinators: promptSummary.coordinators,
    projects,
    credentials,
    feishuUserConfigured: userConfigured,
    execution: { coordinator: config.execution.coordinator, worker: config.execution.worker },
    executionNodes: describeExecutionNodes(config),
    mcpCallback: config.execution.nodes && Object.keys(config.execution.nodes).length
      ? { listenHost: config.execution.backends.agy.mcpHost, listenPort: config.execution.backends.agy.mcpPort, publicHost: config.execution.backends.agy.mcpPublicHost ?? null }
      : null,
    note: '此检查未验证远端权限和远端节点连通性，也未创建群或启动执行任务。',
  });
  if (!ready) process.exitCode = 1;
}

async function main(): Promise<void> {
  const args = parseArgs({
    options: {
      config: { type: 'string', default: 'config.json' },
      'env-file': { type: 'string', default: '.env' },
      help: { type: 'boolean', short: 'h' },
      'request-id': { type: 'string' },
      'task-id': { type: 'string' },
      'input-id': { type: 'string' },
      backend: { type: 'string' },
      node: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      reason: { type: 'string' },
      'force-offline-abandon': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const command = args.positionals[0];
  if (args.values.help || !command) { process.stdout.write(usage); return; }
  if (!['doctor', 'collect', 'status', 'run', 'pause', 'resume', 'retry-attachment', 'migrate-execution', 'release-uncertain'].includes(command)) throw new Error(`未知命令 ${command}`);
  if (args.positionals.length !== 1) throw new Error('多余的位置参数');
  if (args.values['request-id'] && command !== 'migrate-execution') throw new Error('--request-id 只适用于 migrate-execution');
  if (args.values['input-id'] && command !== 'retry-attachment') throw new Error('--input-id 只适用于 retry-attachment');
  if (command !== 'migrate-execution' && (args.values.backend || args.values.node || args.values.model || args.values.effort || args.values['force-offline-abandon'])) {
    throw new Error('--backend/--node/--model/--effort/--force-offline-abandon 只适用于 migrate-execution');
  }
  if (!['pause', 'resume', 'retry-attachment', 'migrate-execution', 'release-uncertain'].includes(command) && args.values['task-id']) {
    throw new Error('--task-id 只适用于 pause、resume、retry-attachment、migrate-execution 或 release-uncertain');
  }
  if (!['pause', 'migrate-execution', 'release-uncertain'].includes(command) && args.values.reason) {
    throw new Error('--reason 只适用于 pause、migrate-execution 或 release-uncertain');
  }
  const configPath = resolve(args.values.config);
  if (command === 'status') {
    const config = await loadConfigWithoutFileValidation(configPath);
    try { await stat(join(config.dataDir, 'tasks.sqlite')); } catch {
      const promptSummary = await inspectCoordinatorPrompts(config, null);
      output({
        tasks: [],
        coordinatorPrompt: {
          layerOrder: promptSummary.layerOrder,
          rolePrompt: promptSummary.rolePrompt,
          workerRolePrompt: promptSummary.workerRolePrompt,
          ...(promptSummary.rolePromptError ? { rolePromptError: promptSummary.rolePromptError } : {}),
          ...(promptSummary.workerRolePromptError ? { workerRolePromptError: promptSummary.workerRolePromptError } : {}),
        },
        coordinators: promptSummary.coordinators,
        diagnostics: [],
        note: '尚未建立任务数据库',
      });
      return;
    }
    const store = new ControlPlaneStore(config.dataDir, { readOnly: true });
    try {
      const promptSummary = await inspectCoordinatorPrompts(config, store);
      output({
        tasks: store.actors.tasks().map(task => ({
          id: task.id, source: task.sourceId, status: task.status, reason: task.reason, chatId: task.chatId, threadId: task.threadId,
          deliveredInstructionsHash: store.actors.deliveredInstructionsHash(task.id),
          messages: store.mailbox.inputs(task.id).map(item => ({ id: item.id, status: item.status, error: item.error })),
          outgoing: store.outbox.outputs(task.id).map(item => ({ id: item.id, status: item.status, error: item.error })),
          approvals: store.outbox.approvals(task.id).map(item => ({ id: item.id, requestId: item.action.requestId, decision: item.action.decision, status: item.status, error: item.error })),
        })),
        coordinatorPrompt: {
          layerOrder: promptSummary.layerOrder,
          rolePrompt: promptSummary.rolePrompt,
          workerRolePrompt: promptSummary.workerRolePrompt,
          ...(promptSummary.rolePromptError ? { rolePromptError: promptSummary.rolePromptError } : {}),
          ...(promptSummary.workerRolePromptError ? { workerRolePromptError: promptSummary.workerRolePromptError } : {}),
        },
        coordinators: promptSummary.coordinators,
        diagnostics: store.diagnostics(),
      });
    } finally { store.close(); }
    return;
  }
  const config = await loadConfig(configPath);
  if (command === 'pause') {
    const taskId = args.values['task-id']?.trim();
    if (!taskId) throw new Error('pause 需要提供 --task-id');
    const reason = args.values.reason?.trim() || 'Operator paused';
    const store = new ControlPlaneStore(config.dataDir);
    try {
      const result = store.actors.pauseActorOffline(taskId, reason);
      output({ taskId: result.actorId, ...result });
    } finally { store.close(); }
    return;
  }
  if (command === 'resume') {
    const taskId = args.values['task-id']?.trim();
    if (!taskId) throw new Error('resume 需要提供 --task-id');
    const store = new ControlPlaneStore(config.dataDir);
    try {
      const result = store.actors.resumeActorOffline(taskId);
      output({ taskId: result.actorId, ...result });
    } finally { store.close(); }
    return;
  }
  if (command === 'retry-attachment') {
    const taskId = args.values['task-id']?.trim();
    const inputId = args.values['input-id']?.trim();
    if (!taskId || !inputId) throw new Error('retry-attachment 需要提供 --task-id 与 --input-id');
    const store = new ControlPlaneStore(config.dataDir);
    try {
      const retried = store.mailbox.retryFailedInput(taskId, inputId);
      output({ taskId, inputId: retried.id, status: retried.status });
    } finally { store.close(); }
    return;
  }
  if (command === 'release-uncertain') {
    const taskId = args.values['task-id']?.trim();
    if (!taskId) throw new Error('release-uncertain 需要提供 --task-id');
    const reason = args.values.reason?.trim() || 'Operator released uncertain delivery barrier';
    const store = new ControlPlaneStore(config.dataDir);
    try {
      const result = store.mailbox.releaseUncertainBarrier(taskId, reason);
      output({ taskId: result.actorId, ...result, reason });
    } finally { store.close(); }
    return;
  }
  const envFile = resolve(args.values['env-file']);
  try { await access(envFile); process.loadEnvFile(envFile); }
  catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT' && args.values['env-file'] === '.env')) throw error; }
  if (command === 'doctor') { await doctor(config); return; }

  let migrationRequest: { taskId: string; targetProfile: ReturnType<typeof executionProfileSchema.parse>; requestId: string; reason?: string; forceOfflineAbandon: boolean } | null = null;
  if (command === 'migrate-execution') {
    const taskId = args.values['task-id']?.trim();
    const backend = args.values.backend?.trim();
    const node = args.values.node?.trim();
    const model = args.values.model?.trim();
    const effort = args.values.effort?.trim();
    if (!taskId || !backend || !model || !effort) {
      throw new Error('migrate-execution 需要提供 --task-id、--backend、--model 与 --effort');
    }
    migrationRequest = {
      taskId,
      targetProfile: executionProfileSchema.parse({ backend, ...(node ? { node } : {}), model, reasoningEffort: effort }),
      requestId: args.values['request-id']?.trim() || `cli-migrate:${randomUUID()}`,
      ...(args.values.reason?.trim() ? { reason: args.values.reason.trim() } : {}),
      forceOfflineAbandon: args.values['force-offline-abandon'],
    };
  }
  const token = command === 'migrate-execution' ? '' : (hasGitHubRepositories(config) ? secret(config.github.tokenEnv) : '');
  if (command === 'run' && config.feishu.userOpenId.startsWith('REPLACE_')) throw new Error('请先配置飞书用户 open_id');
  const appId = command === 'run' ? secret(config.feishu.appIdEnv) : '';
  const appSecret = command === 'run' ? secret(config.feishu.appSecretEnv) : '';
  const store = new ControlPlaneStore(config.dataDir);
  const remote = remoteExecution(config);
  const loop = new ControlPlaneRuntime(config, {
    github: new GitHubAdapter({ token, apiUrl: config.github.apiUrl, requestTimeoutMs: config.github.requestTimeoutMs }),
    feishu: new FeishuAdapter({ appId, appSecret, userOpenId: config.feishu.userOpenId }),
    codex: new CodexAppServer(config.execution.backends.codex),
    agy: new AgyAppServer({ ...config.execution.backends.agy, anchorCwd: join(config.dataDir, 'agy-runtime-cwd') }),
    routes: remote.routes,
    remoteFiles: remote.remoteFiles,
  }, store, command === 'run'
    ? {
        onFilteredGitHubComment: entry => {
          process.stderr.write(`github comment filtered: ${JSON.stringify(entry)}\n`);
        },
      }
    : undefined);

  if (migrationRequest) {
    try {
      await loop.projects.ensure();
      const receipt = await loop.migrateExecution({
        taskId: migrationRequest.taskId,
        targetProfile: migrationRequest.targetProfile,
        requestId: migrationRequest.requestId,
        actor: 'operator:cli',
        ...(migrationRequest.reason !== undefined ? { reason: migrationRequest.reason } : {}),
        forceOfflineAbandon: migrationRequest.forceOfflineAbandon,
      });
      output(receipt);
    } finally { await loop.close(); }
    return;
  }
  if (command === 'collect') {
    try {
      await loop.collect();
      const collectedIssues = config.projects.reduce((total, project) => total + (loop.store.projects.project(project.id)?.issues.length ?? 0), 0);
      const filteredComments = loop.githubNoiseFilterStats();
      output({
        collectedIssues,
        ...(filteredComments.totalFiltered > 0 ? { filteredComments } : {}),
        diagnostics: loop.store.diagnostics(),
      });
      if (loop.store.diagnostics().length) process.exitCode = 1;
    } finally { await loop.close(); }
    return;
  }

  let dashboardStart: ReturnType<typeof startDashboard> | undefined;
  const executionWatcher = new ExecutionConfigWatcher(
    configPath,
    config,
    error => {
      const message = errorMessage(error);
      process.stderr.write(`execution config reload rejected: ${message}\n`);
      try { loop.store.diagnostic('config-reload', message); } catch { /* ignore when store is closing */ }
    },
    () => loop.onConfigReload(),
  );
  let closing: Promise<void> | undefined;
  const close = () => {
    closing ??= (async () => {
      const results = await Promise.allSettled([
        loop.close(),
        Promise.resolve(executionWatcher.close()),
        dashboardStart?.then(dashboard => dashboard.close(), () => undefined),
      ]);
      process.off('SIGINT', stop); process.off('SIGTERM', stop);
      for (const result of results) if (result.status === 'rejected') {
        process.stderr.write(`${errorMessage(result.reason)}\n`); process.exitCode = 1;
      }
    })();
    return closing;
  };
  const stop = () => { void close(); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
  try {
    dashboardStart = startDashboard({
      execution: loop.execution,
      commands: loop.workbench,
      watchdog: loop.watchdog,
      workerSlots: loop.workerSlots,
      heartbeat: loop.heartbeatSource,
      coordinatorExecution: config.execution.coordinator,
      projects: config.projects,
      allowedOrigins: () => config.dashboard.allowedOrigins,
      dataDir: config.dataDir,
      host: config.dashboard.host,
      port: config.dashboard.port,
    });
    const dashboard = await dashboardStart;
    if (closing) { await closing; return; }
    executionWatcher.start();
    await loop.start();
    if (closing) { await closing; return; }
    output({
      event: 'started', dataDir: config.dataDir, tasks: loop.tasks().length,
      dashboard: {
        url: dashboard.url,
        listenAddress: dashboard.listenAddress,
        networkUrls: dashboard.networkUrls,
        apiVersion: dashboard.apiVersion,
        mode: dashboard.mode,
        allowedOrigins: config.dashboard.allowedOrigins,
      },
    });
  } catch (error) { await close(); throw error; }
}
main().catch(error => { process.stderr.write(`${errorMessage(error)}\n`); process.exitCode = 1; });
