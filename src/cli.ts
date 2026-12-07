import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';
import { access, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { ExecutionConfigWatcher, loadConfig, type Config } from './config.js';
import { AgentLoop } from './loop.js';
import { WorkspaceProvider } from './workspace.js';
import { GitHubAdapter } from './adapters/github.js';
import { FeishuAdapter } from './adapters/feishu.js';
import { CodexAppServer } from './adapters/codex.js';
import { AgyAppServer } from './adapters/agy.js';
import { executionProfileSchema } from './execution.js';
import { Store } from './store.js';
import { errorMessage, intakeRouteSchema, submissionReceipt, submissionRequestIdSchema, submissionSourceId } from './domain.js';
import { startDashboard } from './dashboard.js';
import { discoverProjects } from './project-discovery.js';
import { Client } from '@larksuiteoapi/node-sdk';
import { FeishuArtifactAdapter } from './adapters/feishu-artifact.js';
import { StoreArtifactDeliveryLedger } from './feishu-artifact-ledger.js';

function output(value: unknown): void { process.stdout.write(`${JSON.stringify(value, null, 2)}\n`); }
function secret(name: string): string { const value = process.env[name]; if (!value) throw new Error(`缺少环境变量 ${name}`); return value; }
const usage = `Agent Loop

  npm start -- doctor --config config.json
  npm start -- collect --config config.json
  npm start -- status --config config.json [--request-id <uuid>]
  npm start -- run --config config.json
  npm start -- migrate-execution --config config.json --task-id <id> --backend <codex|agy> --model <model> --effort <effort> [--request-id <id>] [--force-offline-abandon]

doctor validates local configuration without starting execution.
collect persists matching sources for project coordination.
status reads saved request, routing and execution information.
run starts the resident service and debug page.
migrate-execution explicitly migrates a paused or offline failed task to a target execution profile.
Every project uses a coordinator. Unknown projects require clarification.
Send new work only in the project group. Only coordinators dispatch Workers.
`;

async function doctor(config: Config): Promise<void> {
  const credentials = [...(config.repositories.length ? [config.github.tokenEnv] : []), config.feishu.appIdEnv, config.feishu.appSecretEnv].map(name => ({ name, present: Boolean(process.env[name]) }));
  const repositories = await Promise.all(config.repositories.map(async repository => {
    if (!('path' in repository)) return { name: repository.name, criteria: repository.criteria, sourceOnly: true, exists: true };
    const details = { name: repository.name, path: repository.path, baseBranch: repository.baseBranch,
      ...(repository.workspace ? { workspace: repository.workspace } : {}) };
    try {
      await access(repository.path);
      if (repository.workspace?.kind === 'project-directory' && !(await stat(repository.workspace.path)).isDirectory()) throw new Error('Project workspace must be a directory');
      return { ...details, exists: true };
    } catch { return { ...details, exists: false }; }
  }));
  const projectRoot = config.engineering?.projectRoot;
  const discovery = projectRoot ? await discoverProjects(projectRoot).then(
    projects => ({ projectRoot, readable: true, projects }),
    error => ({ projectRoot, readable: false, error: errorMessage(error) }),
  ) : null;
  const userConfigured = !config.feishu.userOpenId.startsWith('REPLACE_');
  const ready = credentials.every(item => item.present) && repositories.every(item => item.exists) && userConfigured && discovery?.readable !== false;
  output({ ready, node: process.version, dataDir: config.dataDir, coordinatorPromptPath: config.engineering?.coordinatorPromptPath ?? null, repositories, discovery, credentials, feishuUserConfigured: userConfigured,
    execution: { coordinator: config.execution.coordinator, worker: config.execution.worker }, note: '此检查未验证远端权限，也未创建群或启动执行任务。' });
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
      backend: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string' },
      reason: { type: 'string' },
      'force-offline-abandon': { type: 'boolean', default: false },
    },
    allowPositionals: true,
  });
  const command = args.positionals[0];
  if (args.values.help || !command) { process.stdout.write(usage); return; }
  if (!['doctor', 'collect', 'status', 'run', 'migrate-execution'].includes(command)) throw new Error(`未知命令 ${command}`);
  if (args.positionals.length !== 1) throw new Error('多余的位置参数');
  if (args.values['request-id'] && command !== 'status' && command !== 'migrate-execution') throw new Error('--request-id 只适用于 status 或 migrate-execution');
  if (command !== 'migrate-execution' && (args.values['task-id'] || args.values.backend || args.values.model || args.values.effort || args.values.reason || args.values['force-offline-abandon'])) {
    throw new Error('--task-id/--backend/--model/--effort/--reason/--force-offline-abandon 只适用于 migrate-execution');
  }
  const configPath = resolve(args.values.config);
  const config = await loadConfig(configPath);
  if (command === 'status') {
    if (args.values['request-id']) {
      const requestId = args.values['request-id'];
      try {
        const id = submissionRequestIdSchema.parse(requestId);
        const missing = { requestId, taskId: null, status: 'not_found', reason: null, chatId: null, threadId: null };
        try { await stat(join(config.dataDir, 'tasks.sqlite')); }
        catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { output(missing); return; } throw error; }
        const store = new Store(config.dataDir, { readOnly: true });
        try {
          const task = store.taskForSource(submissionSourceId(id));
          const route = task ? store.meta(`project-intake-route:${task.id}`) : null;
          output(task ? submissionReceipt(task, route ? intakeRouteSchema.parse(JSON.parse(route)) : null) : missing);
        }
        finally { store.close(); }
      } catch (error) {
        process.stderr.write(`${JSON.stringify({ requestId, error: { code: 'invalid_input', message: errorMessage(error) } })}\n`); process.exitCode = 1;
      }
      return;
    }
    try { await stat(join(config.dataDir, 'tasks.sqlite')); } catch { output({ tasks: [], diagnostics: [], note: '尚未建立任务数据库' }); return; }
    const store = new Store(config.dataDir, { readOnly: true });
    try { output({ tasks: store.tasks().map(task => ({ id: task.id, source: task.source.kind === 'github' ? task.source.issue.url : task.sourceId, status: task.status, reason: task.reason, chatId: task.chatId, threadId: task.threadId, resources: task.resources, messages: store.inputs(task.id).map(item => ({ id: item.id, status: item.status, error: item.error })), outgoing: store.outputs(task.id).map(item => ({ id: item.id, status: item.status, error: item.error })) })), diagnostics: store.diagnostics() }); }
    finally { store.close(); }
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
    const model = args.values.model?.trim();
    const effort = args.values.effort?.trim();
    if (!taskId || !backend || !model || !effort) {
      throw new Error('migrate-execution 需要提供 --task-id、--backend、--model 与 --effort');
    }
    migrationRequest = {
      taskId,
      targetProfile: executionProfileSchema.parse({ backend, model, reasoningEffort: effort }),
      requestId: args.values['request-id']?.trim() || `cli-migrate:${randomUUID()}`,
      ...(args.values.reason?.trim() ? { reason: args.values.reason.trim() } : {}),
      forceOfflineAbandon: args.values['force-offline-abandon'],
    };
  }
  const token = command === 'migrate-execution' ? '' : (config.repositories.length ? secret(config.github.tokenEnv) : '');
  if (command === 'run' && config.feishu.userOpenId.startsWith('REPLACE_')) throw new Error('请先配置飞书用户 open_id');
  const appId = command === 'run' ? secret(config.feishu.appIdEnv) : '';
  const appSecret = command === 'run' ? secret(config.feishu.appSecretEnv) : '';
  const store = new Store(config.dataDir);
  const feishuArtifacts = new FeishuArtifactAdapter(() => {
    const artifactClient = new Client({ appId, appSecret });
    return { image: artifactClient.im.v1.image, file: artifactClient.im.v1.file, message: artifactClient.im.v1.message };
  },
    { maxImageBytes: config.maxAttachmentBytes, maxFileBytes: config.maxAttachmentBytes }, new StoreArtifactDeliveryLedger(store));
  const loop = new AgentLoop(config, {
    github: new GitHubAdapter({ token, apiUrl: config.github.apiUrl, requestTimeoutMs: config.github.requestTimeoutMs }),
    feishu: new FeishuAdapter({ appId, appSecret, userOpenId: config.feishu.userOpenId }), feishuArtifacts,
    codex: new CodexAppServer(config.execution.backends.codex),
    agy: new AgyAppServer({ ...config.execution.backends.agy, anchorCwd: join(config.dataDir, 'agy-runtime-cwd') }),
    workspace: new WorkspaceProvider(config.dataDir),
  }, store);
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
    try { await loop.collect(); output({ collectedTasks: loop.tasks().filter(task => loop.projects.ledger.membership(task.id)?.role !== 'coordinator').length, diagnostics: loop.store.diagnostics() }); if (loop.store.diagnostics().length) process.exitCode = 1; }
    finally { await loop.close(); }
    return;
  }
  let dashboardStart: ReturnType<typeof startDashboard> | undefined;
  const executionWatcher = new ExecutionConfigWatcher(configPath, config, error => process.stderr.write(`execution config reload rejected: ${errorMessage(error)}\n`));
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
    dashboardStart = startDashboard({ execution: loop.execution, dataDir: config.dataDir, host: config.dashboard.host, port: config.dashboard.port });
    const dashboard = await dashboardStart;
    if (closing) { await closing; return; }
    executionWatcher.start();
    await loop.start();
    if (closing) { await closing; return; }
    output({ event: 'started', dataDir: config.dataDir, tasks: loop.tasks().length,
      dashboard: { url: dashboard.url, listenAddress: dashboard.listenAddress, networkUrls: dashboard.networkUrls } });
  } catch (error) { await close(); throw error; }
}
main().catch(error => { process.stderr.write(`${errorMessage(error)}\n`); process.exitCode = 1; });
