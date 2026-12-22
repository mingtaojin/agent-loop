import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AgyAppServer,
  buildAgyAcpArgs,
  buildAgyProcessLaunch,
  type AgyTransport,
  type AgyTransportFactory,
  type AgyTransportHandlers,
} from '../src/adapters/agy.js';
import { AgyMcpBridge, type AgyMcpServerConfig } from '../src/adapters/agy-mcp.js';
import { ExecutionRouter } from '../src/adapters/execution-router.js';
import {
  remoteEnsureDirectoryCommand,
  remoteExecCommand,
  remoteRemoveAgyConversationCommand,
  remoteWriteFileCommand,
  shellQuote,
  sshArguments,
} from '../src/adapters/ssh.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { executionRouteKey, remoteSkillPath, type ExecutionProfile } from '../src/execution.js';
import type { RemoteFilesPort } from '../src/ports.js';
import { ControlPlaneStore, V8_SCHEMA_DDL } from '../src/storage/index.js';
import { projectActionSchema } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';

const execFileAsync = promisify(execFile);
const tsxCli = resolve('node_modules/tsx/dist/cli.mjs');
const cliEntry = resolve('src/cli.ts');

class AgyFake extends CodexFake {
  readonly backend = 'agy' as const;
  readonly capabilities = {
    backend: 'agy' as const,
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: false,
  };
  readonly promptGuidance = 'Use MCP host tools directly.';
  recoverCalls = 0;

  constructor(private readonly threadPrefix = 'agy') {
    super();
  }

  override async createThread(input: Parameters<CodexFake['createThread']>[0]): Promise<string> {
    const raw = await super.createThread(input);
    const id = `${this.threadPrefix}-${raw}`;
    const snap = this.threads.get(raw);
    if (snap) {
      this.threads.delete(raw);
      this.threads.set(id, { ...snap, threadId: id });
    }
    return id;
  }

  override async recover(): Promise<void> {
    this.recoverCalls += 1;
    await super.recover();
  }
}

class MemoryRemoteFiles implements RemoteFilesPort {
  readonly ensured: { node: string; path: string }[] = [];
  readonly staged: { node: string; localPath: string; remotePath: string }[] = [];
  failNextStageWith: string | null = null;

  async ensureDirectory(node: string, path: string): Promise<void> {
    this.ensured.push({ node, path });
  }

  async stageFile(node: string, localPath: string, remotePath: string): Promise<void> {
    if (this.failNextStageWith) {
      const message = this.failNextStageWith;
      this.failNextStageWith = null;
      throw new Error(message);
    }
    this.staged.push({ node, localPath, remotePath });
  }
}

test('SSH command builders quote safely, keep non-interactive options, and stage files atomically with trap cleanup', () => {
  assert.equal(shellQuote("a'b c"), "'a'\\''b c'");

  const remoteCmd = remoteExecCommand("/Users/ydk/dir with 'quote'", ['/Users/ydk/.local/bin/agy', 'acp', '--process-per-session']);
  assert.equal(
    remoteCmd,
    "mkdir -p '/Users/ydk/dir with '\\''quote'\\''' && cd '/Users/ydk/dir with '\\''quote'\\''' && exec '/Users/ydk/.local/bin/agy' 'acp' '--process-per-session'",
  );

  const launch = buildAgyProcessLaunch(
    {
      transport: { kind: 'ssh', target: 'mac-ydk', args: ['-p', '2222'] },
      executable: '/Users/ydk/.local/bin/agy',
      anchorCwd: '/Users/ydk/.agent-loop-remote/agy-runtime-cwd',
    },
    buildAgyAcpArgs({ permissionMode: 'bypass', sandbox: false, includeDefaultCustomizations: true }),
  );
  assert.equal(launch.command, 'ssh');
  assert.equal(launch.localCwd, null);
  assert.deepEqual(launch.args.slice(0, 13), [
    '-T',
    '-o', 'BatchMode=yes',
    '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3',
    '-o', 'ConnectTimeout=10',
    '-p', '2222',
    'mac-ydk',
    '--',
  ]);
  assert.match(launch.args[13]!, /exec '\/Users\/ydk\/\.local\/bin\/agy' 'acp' '--process-per-session' '--dangerously-skip-permissions'/);

  const ensureCmd = remoteEnsureDirectoryCommand('/Users/ydk/.agent-loop-remote/tasks/t-1');
  assert.equal(ensureCmd, "umask 077 && mkdir -p -- '/Users/ydk/.agent-loop-remote/tasks/t-1'");

  const writeCmd = remoteWriteFileCommand('/Users/ydk/.agent-loop-remote/attachments/t-1/h/file.txt', 'fixed-id');
  assert.match(writeCmd, /^umask 077 && mkdir -p -- '\/Users\/ydk\/\.agent-loop-remote\/attachments\/t-1\/h'/);
  assert.match(writeCmd, /tmp='\/Users\/ydk\/\.agent-loop-remote\/attachments\/t-1\/h\/file\.txt\.partial\.fixed-id'/);
  assert.match(writeCmd, /trap 'rm -f -- "\$tmp"' EXIT && cat > "\$tmp" && mv -f -- "\$tmp" '\/Users\/ydk\/\.agent-loop-remote\/attachments\/t-1\/h\/file\.txt' && trap - EXIT$/);

  const cleanupCmd = remoteRemoveAgyConversationCommand('antigravity-cli', 'conv-123');
  assert.match(cleanupCmd, /cd "\$HOME"\/\.gemini\/'antigravity-cli' && rm -rf -- 'conversations\/conv-123\.db'/);
  assert.deepEqual(sshArguments({ target: 'mac-ydk' }, 'echo ok').slice(-2), ['--', 'echo ok']);
});

test('AgyMcpBridge supports LAN binding with explicit publicHost, IPv6 brackets, bearer auth, and rejects wildcard without publicHost', async t => {
  assert.throws(() => new AgyMcpBridge(undefined, { listenHost: '0.0.0.0' }), /publicHost/);
  assert.throws(() => new AgyMcpBridge(undefined, { listenHost: '::' }), /publicHost/);
  assert.throws(() => new AgyMcpBridge(undefined, { listenHost: '0.0.0.0', publicHost: '0.0.0.0' }), /publicHost/);
  assert.throws(() => new AgyMcpBridge(undefined, { listenPort: 70000 }), /port/i);

  const calls: { tool: string; role: string }[] = [];
  const lanBridge = new AgyMcpBridge(async call => {
    calls.push({ tool: call.tool, role: call.role });
    return { ok: true };
  }, { listenHost: '0.0.0.0', listenPort: 0, publicHost: '192.168.4.5' });
  t.after(() => lanBridge.close());

  const issued = await lanBridge.issueSessionServer({ threadId: 'sess-1', taskId: 'task-1', role: 'worker', connectionEpoch: 'ep-1' });
  assert.match(issued.config.url, /^http:\/\/192\.168\.4\.5:\d+\/mcp\/[0-9a-f]+$/);
  const port = new URL(issued.config.url).port;

  const loopbackUrl = `http://127.0.0.1:${port}/mcp/${issued.token}`;
  const forbidden = await fetch(loopbackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong-token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(forbidden.status, 403);

  const toolResp = await fetch(loopbackUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${issued.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_action', arguments: { action: 'status' } } }),
  });
  assert.equal(toolResp.status, 200);
  const body = await toolResp.json() as { result?: { isError?: boolean; content?: { text: string }[] } };
  assert.equal(body.result?.isError, false);
  assert.deepEqual(calls, [{ tool: 'project_action', role: 'worker' }]);

  const ipv6Bridge = new AgyMcpBridge(undefined, { listenHost: '127.0.0.1', publicHost: 'fd00::5' });
  t.after(() => ipv6Bridge.close());
  const ipv6Issued = await ipv6Bridge.issueSessionServer({ role: 'worker', connectionEpoch: 'ep-2' });
  assert.match(ipv6Issued.config.url, /^http:\/\/\[fd00::5\]:\d+\/mcp\//);
});

test('AgyAppServer over SSH transport does not mkdir local anchorCwd, issues LAN MCP URL, and recovers after disconnect', async t => {
  const scratch = await mkdtemp(join(tmpdir(), 'agent-loop-ssh-agy-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const remoteOnlyAnchor = join(scratch, 'must-not-exist-locally', 'agy-runtime-cwd');

  let connections = 0;
  let lastSessionNew: { cwd: string; mcpServers: AgyMcpServerConfig[] } | null = null;
  let lastSessionLoad: { sessionId: string; cwd: string; mcpServers: AgyMcpServerConfig[] } | null = null;
  let currentHandlers: AgyTransportHandlers | null = null;

  const transportFactory: AgyTransportFactory = async handlers => {
    connections += 1;
    currentHandlers = handlers;
    let closed = false;
    return {
      send: async line => {
        if (closed) throw new Error('closed');
        const msg = JSON.parse(line) as { id?: number | string; method?: string; params?: Record<string, unknown> };
        if (msg.method === 'initialize') {
          handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
        } else if (msg.method === 'session/new') {
          lastSessionNew = {
            cwd: String(msg.params?.cwd),
            mcpServers: (msg.params?.mcpServers ?? []) as AgyMcpServerConfig[],
          };
          handlers.message(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'remote-sess-1',
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
                { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
              ],
            },
          }));
        } else if (msg.method === 'session/set_config_option') {
          handlers.message(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
                { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
              ],
            },
          }));
        } else if (msg.method === 'session/load') {
          lastSessionLoad = {
            sessionId: String(msg.params?.sessionId),
            cwd: String(msg.params?.cwd),
            mcpServers: (msg.params?.mcpServers ?? []) as AgyMcpServerConfig[],
          };
          handlers.message(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              configOptions: [
                { id: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
                { id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }] },
              ],
            },
          }));
        } else if (msg.method === 'session/close') {
          handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        }
      },
      close: async () => { closed = true; },
    } satisfies AgyTransport;
  };

  const server = new AgyAppServer(
    {
      transport: { kind: 'ssh', target: 'mac-ydk' },
      executable: '/Users/ydk/.local/bin/agy',
      permissionMode: 'bypass',
      anchorCwd: remoteOnlyAnchor,
      requestTimeoutMs: 10_000,
      mcp: { listenHost: '0.0.0.0', listenPort: 0, publicHost: '192.168.4.5' },
    },
    { transportFactory },
  );
  t.after(() => server.close());

  const sessionId = await server.createThread({
    taskId: 'w-1',
    cwd: '/Users/ydk/IdeaProjects/opentest',
    instructions: 'Work on mac-ydk',
    role: 'worker',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  assert.equal(sessionId, 'remote-sess-1');
  assert.equal(existsSync(remoteOnlyAnchor), false, 'SSH transport must not create anchorCwd locally');
  assert.equal(lastSessionNew!.cwd, '/Users/ydk/IdeaProjects/opentest');
  assert.match(lastSessionNew!.mcpServers[0]!.url, /^http:\/\/192\.168\.4\.5:\d+\/mcp\//);

  const firstUrl = lastSessionNew!.mcpServers[0]!.url;
  currentHandlers!.error(new Error('ssh connection reset'));
  await server.recover();
  const snapshot = await server.inspect(sessionId, 'Work on mac-ydk', 'gemini-4-neon', 'high', 'w-1', 'worker', '/Users/ydk/IdeaProjects/opentest');
  assert.equal(connections, 2);
  assert.equal(snapshot.status, 'idle');
  assert.equal(lastSessionLoad!.sessionId, sessionId);
  assert.equal(lastSessionLoad!.cwd, '/Users/ydk/IdeaProjects/opentest');
  assert.notEqual(lastSessionLoad!.mcpServers[0]!.url, firstUrl);
  assert.match(lastSessionLoad!.mcpServers[0]!.url, /^http:\/\/192\.168\.4\.5:\d+\/mcp\//);
});

test('ExecutionRouter routes and recovers local agy and remote agy@mac-ydk independently', async () => {
  const localAgy = new AgyFake('local');
  const macAgy = new AgyFake('mac');
  const router = new ExecutionRouter({
    backends: { agy: localAgy },
    routes: { [executionRouteKey('agy', 'mac-ydk')]: macAgy },
    resolveRoute: () => ({ backend: 'agy', node: 'local' }),
  });

  assert.equal(router.hasBackend('agy'), true);
  assert.equal(router.hasBackend('agy', 'mac-ydk'), true);
  assert.equal(router.hasBackend('agy', 'other'), false);

  const localThread = await router.createThread({ backend: 'agy', cwd: '/local/proj', instructions: 'Local' });
  const macThread = await router.createThread({ backend: 'agy', node: 'mac-ydk', cwd: '/remote/proj', instructions: 'Remote' });
  assert.equal(localAgy.created.length, 1);
  assert.equal(macAgy.created.length, 1);

  await router.recover('agy', 'mac-ydk');
  assert.equal(localAgy.recoverCalls, 0);
  assert.equal(macAgy.recoverCalls, 1);

  await router.startTurn({ threadId: macThread, input: [{ kind: 'text', text: 'hi' }], deliveryId: 'd-1' });
  assert.equal(macAgy.starts.length, 1);
  assert.equal(localAgy.starts.length, 0);
  assert.equal((await router.inspect(localThread)).threadId, localThread);
});

async function createMultiNodeFixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-multinode-')));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'proj');
  const skillFile = join(root, 'skill.md');
  await mkdir(projectDir, { recursive: true });
  await writeFile(skillFile, 'Engineering skill content\n');

  const coordProfile: ExecutionProfile = { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' };
  const localWorkerProfile: ExecutionProfile = { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' };
  const macWorkerProfile: ExecutionProfile = { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' };

  const config = configSchema.parse({
    dataDir,
    projects: [{ id: 'opentest', name: 'OpenTest', directory: projectDir, repositories: [] }],
    feishu: { userOpenId: 'owner-1' },
    engineering: { skillPath: skillFile },
    execution: {
      coordinator: coordProfile,
      worker: [localWorkerProfile, macWorkerProfile],
      nodes: {
        'mac-ydk': {
          transport: 'ssh',
          sshTarget: 'mac-ydk',
          remoteHome: '/Users/ydk',
          remoteDataDir: '/Users/ydk/.agent-loop-remote',
          projectDirectories: { opentest: '/Users/ydk/IdeaProjects/opentest' },
          agy: { executable: '/Users/ydk/.local/bin/agy' },
        },
      },
      backends: {
        agy: {
          mcpHost: '0.0.0.0',
          mcpPublicHost: '192.168.4.5',
        },
      },
    },
  });

  const localAgy = new AgyFake('local');
  const macAgy = new AgyFake('mac');
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const remoteFiles = new MemoryRemoteFiles();

  const startRuntime = () => new ControlPlaneRuntime(
    config,
    {
      github,
      feishu,
      agy: localAgy,
      routes: { [executionRouteKey('agy', 'mac-ydk')]: macAgy },
      remoteFiles,
    },
    new ControlPlaneStore(dataDir),
  );

  let runtime = startRuntime();
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  await runtime.collect();
  await runtime.tick();
  const project = runtime.store.projects.project('opentest');
  assert.ok(project);

  return {
    root,
    dataDir,
    projectDir,
    skillFile,
    config,
    coordProfile,
    localWorkerProfile,
    macWorkerProfile,
    localAgy,
    macAgy,
    feishu,
    remoteFiles,
    coordinatorId: project.coordinatorTaskId,
    get runtime() { return runtime; },
    async restart() {
      await runtime.close();
      runtime = startRuntime();
      await runtime.recover();
    },
  };
}

test('local AGY coordinator dispatches to local and remote mac-ydk AGY workers with mapped directories, skillPath, attachment staging, restart, and migration', async t => {
  const f = await createMultiNodeFixture(t);

  const coordTask = f.runtime.store.actors.task(f.coordinatorId);
  assert.equal(coordTask.threadBackend, 'agy');
  assert.equal(coordTask.threadNode, 'local');
  assert.equal(f.localAgy.created.length, 1);
  assert.equal(f.macAgy.created.length, 0);

  const localDispatch = z.object({ taskId: z.string() }).parse(await f.runtime.projectAction(
    f.coordinatorId,
    projectActionSchema.parse({
      action: 'dispatch',
      requestId: 'disp-local',
      prompt: 'Handle local work',
      execution: f.localWorkerProfile,
    }),
  ));
  const macDispatch = z.object({ taskId: z.string() }).parse(await f.runtime.projectAction(
    f.coordinatorId,
    projectActionSchema.parse({
      action: 'dispatch',
      requestId: 'disp-mac',
      prompt: 'Handle heavy work on mac-ydk',
      execution: f.macWorkerProfile,
    }),
  ));
  await f.runtime.tick();

  const localWorker = f.runtime.store.actors.task(localDispatch.taskId);
  const macWorker = f.runtime.store.actors.task(macDispatch.taskId);

  assert.equal(localWorker.threadBackend, 'agy');
  assert.equal(localWorker.threadNode, 'local');
  assert.equal(macWorker.threadBackend, 'agy');
  assert.equal(macWorker.threadNode, 'mac-ydk');
  assert.deepEqual(macWorker.workerExecution?.profile, f.macWorkerProfile);

  assert.equal(f.macAgy.created.length, 1);
  const macCreated = f.macAgy.created[0]!;
  assert.equal(macCreated.cwd, '/Users/ydk/IdeaProjects/opentest');
  assert.match(macCreated.instructions, /Directory: \/Users\/ydk\/IdeaProjects\/opentest\./);
  assert.match(macCreated.instructions, /"cwd":"\/Users\/ydk\/IdeaProjects\/opentest"/);
  assert.match(macCreated.instructions, new RegExp(`"taskDataDirectory":"/Users/ydk/\\.agent-loop-remote/tasks/${macWorker.id}"`));
  const expectedSkillPath = remoteSkillPath(f.config.execution.nodes!['mac-ydk']!, f.skillFile, homedir());
  assert.ok(macCreated.instructions.includes(`Engineering skill path: ${JSON.stringify(expectedSkillPath)}.`));
  assert.deepEqual(f.remoteFiles.ensured, [{ node: 'mac-ydk', path: `/Users/ydk/.agent-loop-remote/tasks/${macWorker.id}` }]);

  const macStatus = await f.runtime.projectAction(macWorker.id, projectActionSchema.parse({ action: 'status' })) as {
    directory: string;
    tasks: { taskId: string; threadBackend: string | null; threadNode: string | null }[];
  };
  assert.equal(macStatus.directory, '/Users/ydk/IdeaProjects/opentest');
  const macStatusRow = macStatus.tasks.find(item => item.taskId === macWorker.id);
  assert.equal(macStatusRow?.threadBackend, 'agy');
  assert.equal(macStatusRow?.threadNode, 'mac-ydk');

  const opened = z.object({ chatId: z.string() }).parse(await f.runtime.projectAction(
    f.coordinatorId,
    projectActionSchema.parse({ action: 'open_group', requestId: 'open-mac', taskId: macWorker.id }),
  ));
  f.macAgy.complete(macWorker.threadId!, 'Ready for attachment');
  await f.runtime.tick();

  f.feishu.resources.set('file-1', Buffer.from('diagnostic log payload'));
  await f.runtime.receive({
    id: 'msg-att-1',
    chatId: opened.chatId,
    senderId: 'owner-1',
    chatType: 'group',
    text: 'Please inspect this log',
    attachments: [{ kind: 'file', key: 'file-1', name: 'crash.log' }],
    createdAt: Date.now(),
  });
  await f.runtime.tick();

  assert.equal(f.remoteFiles.staged.length, 1);
  const staged = f.remoteFiles.staged[0]!;
  assert.equal(staged.node, 'mac-ydk');
  assert.match(staged.remotePath, new RegExp(`^/Users/ydk/\\.agent-loop-remote/attachments/${macWorker.id}/[0-9a-f]+/[0-9a-f]+\\.log$`));
  const lastMacStart = f.macAgy.starts.at(-1)!;
  assert.ok(lastMacStart.input.some(item => item.kind === 'text' && item.text.includes(staged.remotePath)));

  f.macAgy.complete(macWorker.threadId!, 'Analyzed log');
  await f.runtime.tick();
  f.feishu.resources.set('file-2', Buffer.from('second log'));
  f.remoteFiles.failNextStageWith = 'ssh mac-ydk unreachable';
  const startsBeforeFailure = f.macAgy.starts.length;
  await f.runtime.receive({
    id: 'msg-att-fail',
    chatId: opened.chatId,
    senderId: 'owner-1',
    chatType: 'group',
    text: 'Check second log',
    attachments: [{ kind: 'file', key: 'file-2', name: 'second.log' }],
    createdAt: Date.now(),
  });
  await f.runtime.tick();
  assert.equal(f.macAgy.starts.length, startsBeforeFailure);
  assert.equal(f.runtime.store.mailbox.input(macWorker.id, 'msg-att-fail')?.status, 'failed');

  await f.restart();
  const afterRestart = f.runtime.store.actors.task(macWorker.id);
  assert.equal(afterRestart.threadNode, 'mac-ydk');
  assert.deepEqual(afterRestart.workerExecution?.profile, f.macWorkerProfile);

  const reader = new ProjectDashboardReader(f.runtime.store, new LiveExecution(f.runtime.executionRouter, 128, f.runtime.store));
  const overview = reader.overview();
  const macCard = overview.tasks.find(item => item.id === macWorker.id);
  const localCard = overview.tasks.find(item => item.id === localWorker.id);
  assert.equal(macCard?.threadNode, 'mac-ydk');
  assert.equal(macCard?.execution?.node, 'mac-ydk');
  assert.equal(localCard?.threadNode, 'local');
  assert.equal(localCard?.execution?.node, 'local');

  await f.runtime.control(macWorker.id, 'pause');
  const receipt = await f.runtime.migrateExecution({
    taskId: macWorker.id,
    targetProfile: f.localWorkerProfile,
    requestId: 'mig-mac-to-local',
    actor: 'operator:test',
    reason: 'Move back to local',
  });
  assert.equal(receipt.previousThreadNode, 'mac-ydk');
  assert.deepEqual(receipt.fromProfile, f.macWorkerProfile);
  assert.deepEqual(receipt.toProfile, f.localWorkerProfile);

  await f.runtime.control(macWorker.id, 'resume');
  await f.runtime.tick();
  const migrated = f.runtime.store.actors.task(macWorker.id);
  assert.equal(migrated.threadNode, 'local');
  assert.equal(f.localAgy.created.length, 3);
});

test('CLI doctor reports configured remote nodes and migrate-execution supports --node', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-loop-cli-node-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  const projectDir = join(root, 'proj');
  const configPath = join(root, 'config.json');
  await mkdir(projectDir, { recursive: true });
  await writeFile(configPath, JSON.stringify({
    dataDir,
    projects: [{ id: 'opentest', name: 'OpenTest', directory: projectDir, repositories: [] }],
    feishu: { userOpenId: 'owner-1' },
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      worker: [
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
        { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      nodes: {
        'mac-ydk': {
          transport: 'ssh',
          sshTarget: 'mac-ydk',
          remoteHome: '/Users/ydk',
          projectDirectories: { opentest: '/Users/ydk/IdeaProjects/opentest' },
          agy: { executable: '/Users/ydk/.local/bin/agy' },
        },
      },
      backends: {
        agy: { mcpHost: '0.0.0.0', mcpPublicHost: '192.168.4.5' },
      },
    },
  }));

  const env = { ...process.env, FEISHU_APP_ID: 'app-id', FEISHU_APP_SECRET: 'app-secret' };

  const doctorOut = await execFileAsync(process.execPath, [tsxCli, cliEntry, 'doctor', '--config', configPath], { env });
  const doctorJson = JSON.parse(doctorOut.stdout) as {
    ready: boolean;
    executionNodes: { name: string; sshTarget: string; agyExecutable: string; projects: { id: string; remoteDirectory: string }[] }[];
    mcpCallback: { listenHost: string; publicHost: string } | null;
  };
  assert.equal(doctorJson.ready, true);
  assert.equal(doctorJson.executionNodes.length, 1);
  assert.equal(doctorJson.executionNodes[0]!.name, 'mac-ydk');
  assert.equal(doctorJson.executionNodes[0]!.agyExecutable, '/Users/ydk/.local/bin/agy');
  assert.equal(doctorJson.executionNodes[0]!.projects[0]!.remoteDirectory, '/Users/ydk/IdeaProjects/opentest');
  assert.equal(doctorJson.mcpCallback?.publicHost, '192.168.4.5');

  const store = new ControlPlaneStore(dataDir);
  store.projects.ensureProjectRow({ id: 'opentest', name: 'OpenTest', directory: projectDir, repositories: [], instructions: '' });
  store.actors.createCoordinator({
    id: 'coord-1', projectId: 'opentest', sourceId: 'project:opentest:coordinator', prompt: 'Coordinate',
    contextDirectory: join(dataDir, 'tasks', 'coord-1'), skillPath: null,
  });
  const worker = store.actors.createWorker({
    id: 'worker-1', projectId: 'opentest', sourceId: 'project:opentest:dispatch:coord-1:r1', prompt: 'Work',
    dispatchedAt: 1, dispatchRequestId: 'r1', dispatchedByActorId: 'coord-1',
    contextDirectory: join(dataDir, 'tasks', 'worker-1'), skillPath: null,
    execution: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
  });
  store.actors.pauseActorOffline(worker.id, 'Move to mac-ydk');
  store.close();

  const migrateOut = await execFileAsync(
    process.execPath,
    [
      tsxCli, cliEntry, 'migrate-execution',
      '--config', configPath,
      '--task-id', worker.id,
      '--backend', 'agy',
      '--node', 'mac-ydk',
      '--model', 'gemini-4-neon',
      '--effort', 'high',
      '--request-id', 'cli-mig-mac',
    ],
    { env },
  );
  const receipt = JSON.parse(migrateOut.stdout) as { toProfile: ExecutionProfile };
  assert.deepEqual(receipt.toProfile, { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' });

  const verifyStore = new ControlPlaneStore(dataDir, { readOnly: true });
  try {
    assert.deepEqual(verifyStore.actors.task(worker.id).workerExecution?.profile, {
      backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high',
    });
  } finally {
    verifyStore.close();
  }
});

test('ProjectDashboardReader falls back threadNode and execution.node to local on read-only v8 databases', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v8-ro-dashboard-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = ON;');
  raw.exec(V8_SCHEMA_DDL);
  raw.exec('PRAGMA user_version = 8;');
  raw.prepare("INSERT INTO projects (id, name, canonical_directory, created_at, updated_at) VALUES ('p8', 'Proj8', ?, 100, 100)")
    .run(join(dir, 'repo'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, coordinator_prompt, thread_id, thread_backend, created_at, updated_at
    ) VALUES ('coord-8', 'p8', 'project:p8', 'coordinator', ?, NULL, 'idle', 'idle', 'Coordinate.', 'thr-c8', 'agy', 100, 100)
  `).run(join(dir, 'ctx-c8'));
  raw.prepare(`
    INSERT INTO actors (
      id, project_id, source_id, role, context_directory, skill_path,
      lifecycle_status, execution_status, delegation_prompt, dispatched_at, dispatch_request_id, dispatched_by_actor_id,
      execution_backend, execution_model, execution_effort, thread_id, thread_backend, created_at, updated_at
    ) VALUES (
      'w-8', 'p8', 'dispatch:w8', 'worker', ?, NULL,
      'running', 'running', 'Run task', 100, 'req-w8', 'coord-8',
      'agy', 'gemini-4-neon', 'high', 'thr-w8', 'agy', 100, 120
    )
  `).run(join(dir, 'ctx-w8'));
  raw.close();

  const roStore = new ControlPlaneStore(dir, { readOnly: true });
  try {
    const reader = new ProjectDashboardReader(roStore, new LiveExecution(undefined, 64, roStore));
    const overview = reader.overview();
    const workerCard = overview.tasks.find(item => item.id === 'w-8');
    assert.equal(workerCard?.threadNode, 'local');
    assert.equal(workerCard?.execution?.node, 'local');
    const coordCard = overview.tasks.find(item => item.id === 'coord-8');
    assert.equal(coordCard?.threadNode, 'local');
  } finally {
    roStore.close();
  }
});
