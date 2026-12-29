import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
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
import { boundWorkerProfile, executionRouteKey, type ExecutionProfile } from '../src/execution.js';
import type { RemoteFilesPort } from '../src/ports.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { coordinatorToolCallSchema, workerToolCallSchema } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';

const execFileAsync = promisify(execFile);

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

  const remoteCmd = remoteExecCommand("/Users/an/dir with 'quote'", ['/Users/an/.local/bin/agy', 'acp', '--process-per-session']);
  assert.equal(
    remoteCmd,
    "mkdir -p '/Users/an/dir with '\\''quote'\\''' && cd '/Users/an/dir with '\\''quote'\\''' && exec '/Users/an/.local/bin/agy' 'acp' '--process-per-session'",
  );

  const launch = buildAgyProcessLaunch(
    {
      transport: { kind: 'ssh', target: 'neo', args: ['-p', '2222'] },
      executable: '/Users/an/.local/bin/agy',
      anchorCwd: '/Users/an/.agent-loop-remote/agy-runtime-cwd',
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
    'neo',
    '--',
  ]);
  assert.match(launch.args[13]!, /exec '\/Users\/an\/\.local\/bin\/agy' 'acp' '--process-per-session' '--dangerously-skip-permissions'/);

  const ensureCmd = remoteEnsureDirectoryCommand('/Users/an/.agent-loop-remote/tasks/t-1');
  assert.equal(ensureCmd, "umask 077 && mkdir -p -- '/Users/an/.agent-loop-remote/tasks/t-1'");

  const writeCmd = remoteWriteFileCommand('/Users/an/.agent-loop-remote/attachments/t-1/h/file.txt', 'fixed-id');
  assert.match(writeCmd, /^umask 077 && mkdir -p -- '\/Users\/an\/\.agent-loop-remote\/attachments\/t-1\/h'/);
  assert.match(writeCmd, /tmp='\/Users\/an\/\.agent-loop-remote\/attachments\/t-1\/h\/file\.txt\.partial\.fixed-id'/);
  assert.match(writeCmd, /trap 'rm -f -- "\$tmp"' EXIT && cat > "\$tmp" && mv -f -- "\$tmp" '\/Users\/an\/\.agent-loop-remote\/attachments\/t-1\/h\/file\.txt' && trap - EXIT$/);

  const cleanupCmd = remoteRemoveAgyConversationCommand('antigravity-cli', 'conv-123');
  assert.match(cleanupCmd, /cd "\$HOME"\/\.gemini\/'antigravity-cli' && rm -rf -- 'conversations\/conv-123\.db'/);
  assert.deepEqual(sshArguments({ target: 'neo' }, 'echo ok').slice(-2), ['--', 'echo ok']);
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
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'project_board', arguments: { view: 'my_task' } } }),
  });
  assert.equal(toolResp.status, 200);
  const body = await toolResp.json() as { result?: { isError?: boolean; content?: { text: string }[] } };
  assert.equal(body.result?.isError, false);
  assert.deepEqual(calls, [{ tool: 'project_board', role: 'worker' }]);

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
      transport: { kind: 'ssh', target: 'neo' },
      executable: '/Users/an/.local/bin/agy',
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
    cwd: '/Users/an/IdeaProjects/opentest',
    instructions: 'Work on neo',
    role: 'worker',
    model: 'gemini-4-neon',
    reasoningEffort: 'high',
  });
  assert.equal(sessionId, 'remote-sess-1');
  assert.equal(existsSync(remoteOnlyAnchor), false, 'SSH transport must not create anchorCwd locally');
  assert.equal(lastSessionNew!.cwd, '/Users/an/IdeaProjects/opentest');
  assert.match(lastSessionNew!.mcpServers[0]!.url, /^http:\/\/192\.168\.4\.5:\d+\/mcp\//);

  const firstUrl = lastSessionNew!.mcpServers[0]!.url;
  currentHandlers!.error(new Error('ssh connection reset'));
  await server.recover();
  const snapshot = await server.inspect(sessionId, 'Work on neo', 'gemini-4-neon', 'high', 'w-1', 'worker', '/Users/an/IdeaProjects/opentest');
  assert.equal(connections, 2);
  assert.equal(snapshot.status, 'idle');
  assert.equal(lastSessionLoad!.sessionId, sessionId);
  assert.equal(lastSessionLoad!.cwd, '/Users/an/IdeaProjects/opentest');
  assert.notEqual(lastSessionLoad!.mcpServers[0]!.url, firstUrl);
  assert.match(lastSessionLoad!.mcpServers[0]!.url, /^http:\/\/192\.168\.4\.5:\d+\/mcp\//);
});

test('ExecutionRouter routes and recovers local agy and remote agy@neo independently', async () => {
  const localAgy = new AgyFake('local');
  const neoAgy = new AgyFake('neo');
  const router = new ExecutionRouter({
    backends: { agy: localAgy },
    routes: { [executionRouteKey('agy', 'neo')]: neoAgy },
    resolveRoute: () => ({ backend: 'agy', node: 'local' }),
  });

  assert.equal(router.hasBackend('agy'), true);
  assert.equal(router.hasBackend('agy', 'neo'), true);
  assert.equal(router.hasBackend('agy', 'other'), false);

  const localThread = await router.createThread({ backend: 'agy', cwd: '/local/proj', instructions: 'Local' });
  const neoThread = await router.createThread({ backend: 'agy', node: 'neo', cwd: '/remote/proj', instructions: 'Remote' });
  assert.equal(localAgy.created.length, 1);
  assert.equal(neoAgy.created.length, 1);

  await router.recover('agy', 'neo');
  assert.equal(localAgy.recoverCalls, 0);
  assert.equal(neoAgy.recoverCalls, 1);

  await router.startTurn({ threadId: neoThread, input: [{ kind: 'text', text: 'hi' }], deliveryId: 'd-1' });
  assert.equal(neoAgy.starts.length, 1);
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
  const neoWorkerProfile: ExecutionProfile = { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' };

  const config = configSchema.parse({
    dataDir,
    projects: [{ id: 'opentest', name: 'OpenTest', directory: projectDir, repositories: [], nodePool: ['local', 'neo'] }],
    feishu: { userOpenId: 'owner-1' },
    engineering: { skillPath: skillFile },
    execution: {
      coordinator: coordProfile,
      worker: [localWorkerProfile, neoWorkerProfile],
      nodes: {
        neo: {
          transport: 'ssh',
          sshTarget: 'neo',
          remoteHome: '/Users/an',
          remoteDataDir: '/Users/an/.agent-loop-remote',
          projectDirectories: { opentest: '/Users/an/IdeaProjects/opentest' },
          agy: { executable: '/Users/an/.local/bin/agy' },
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
  const neoAgy = new AgyFake('neo');
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const remoteFiles = new MemoryRemoteFiles();

  const startRuntime = () => new ControlPlaneRuntime(
    config,
    {
      github,
      feishu,
      agy: localAgy,
      routes: { [executionRouteKey('agy', 'neo')]: neoAgy },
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
    config,
    coordProfile,
    localWorkerProfile,
    neoWorkerProfile,
    localAgy,
    neoAgy,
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

test('local AGY coordinator dispatches to both local and remote neo AGY workers with mapped directories, attachment staging, restart, migration, and dashboard identity', async t => {
  const f = await createMultiNodeFixture(t);

  const coordTask = f.runtime.store.actors.task(f.coordinatorId);
  assert.equal(coordTask.threadBackend, 'agy');
  assert.equal(coordTask.threadNode, 'local');
  assert.equal(f.localAgy.created.length, 1);
  assert.equal(f.neoAgy.created.length, 0);

  const localDispatch = z.object({ taskId: z.string() }).parse(await f.runtime.projectCall(
    f.coordinatorId,
    coordinatorToolCallSchema.parse({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'disp-local',
        title: 'Handle local work',
        prompt: 'Handle local work',
        execution: f.localWorkerProfile,
        newTask: { title: 'Handle local work' },
      },
    }),
  ));
  const neoDispatch = z.object({ taskId: z.string() }).parse(await f.runtime.projectCall(
    f.coordinatorId,
    coordinatorToolCallSchema.parse({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'disp-neo',
        title: 'Handle heavy work on neo',
        prompt: 'Handle heavy work on neo',
        execution: f.neoWorkerProfile,
        newTask: { title: 'Handle heavy work on neo' },
      },
    }),
  ));
  await f.runtime.lanes.drain();
  await f.runtime.tick();

  const localWorker = f.runtime.store.actors.task(localDispatch.taskId);
  const neoWorker = f.runtime.store.actors.task(neoDispatch.taskId);

  assert.equal(localWorker.threadBackend, 'agy');
  assert.equal(localWorker.threadNode, 'local');
  assert.equal(neoWorker.threadBackend, 'agy');
  assert.equal(neoWorker.threadNode, 'neo');
  assert.deepEqual(neoWorker.workerExecution ? boundWorkerProfile(neoWorker.workerExecution) : null, f.neoWorkerProfile);

  assert.equal(f.neoAgy.created.length, 1);
  const neoCreated = f.neoAgy.created[0]!;
  assert.equal(neoCreated.cwd, '/Users/an/IdeaProjects/opentest');
  assert.match(neoCreated.instructions, /项目目录=\/Users\/an\/IdeaProjects\/opentest；/);
  assert.match(neoCreated.instructions, /"cwd":"\/Users\/an\/IdeaProjects\/opentest"/);
  assert.match(neoCreated.instructions, new RegExp(`"taskDataDirectory":"/Users/an/\\.agent-loop-remote/tasks/${neoWorker.id}"`));
  assert.deepEqual(f.remoteFiles.ensured, [{ node: 'neo', path: `/Users/an/.agent-loop-remote/tasks/${neoWorker.id}` }]);

  const neoBoard = await f.runtime.projectCall(
    neoWorker.id,
    workerToolCallSchema.parse({ tool: 'project_board', arguments: { view: 'my_task' } }),
  ) as { directory: string; myAssignment: { taskId: string } };
  assert.equal(neoBoard.directory, '/Users/an/IdeaProjects/opentest');
  assert.equal(neoBoard.myAssignment.taskId, neoWorker.id);
  const coordBoard = await f.runtime.projectCall(
    f.coordinatorId,
    coordinatorToolCallSchema.parse({ tool: 'project_board', arguments: { view: 'active' } }),
  ) as { items: { workers: { taskId: string; node: string }[] }[] };
  const neoBoardRow = coordBoard.items.flatMap(item => item.workers).find(item => item.taskId === neoWorker.id);
  assert.equal(neoBoardRow?.node, 'neo');

  assert.equal(neoWorker.chatId, null, 'Remote Worker must not bind an independent Feishu group');
  f.neoAgy.complete(neoWorker.threadId!, 'Ready for attachment');
  await f.runtime.tick();

  f.feishu.resources.set('file-1', Buffer.from('diagnostic log payload'));
  f.runtime.store.mailbox.receive(neoWorker.id, {
    id: 'msg-att-1',
    chatId: '',
    senderId: 'owner-1',
    chatType: 'group',
    text: 'Please inspect this log',
    attachments: [{ kind: 'file', key: 'file-1', name: 'crash.log' }],
    createdAt: Date.now(),
  });
  await f.runtime.tick();

  assert.equal(f.remoteFiles.staged.length, 1);
  const staged = f.remoteFiles.staged[0]!;
  assert.equal(staged.node, 'neo');
  assert.match(staged.remotePath, new RegExp(`^/Users/an/\\.agent-loop-remote/attachments/${neoWorker.id}/[0-9a-f]+/[0-9a-f]+\\.log$`));
  const lastNeoStart = f.neoAgy.starts.at(-1)!;
  assert.ok(lastNeoStart.input.some(item => item.kind === 'text' && item.text.includes(staged.remotePath)));

  f.neoAgy.complete(neoWorker.threadId!, 'Analyzed log');
  await f.runtime.tick();
  f.feishu.resources.set('file-2', Buffer.from('second log'));
  f.remoteFiles.failNextStageWith = 'ssh neo unreachable';
  const startsBeforeFailure = f.neoAgy.starts.length;
  f.runtime.store.mailbox.receive(neoWorker.id, {
    id: 'msg-att-fail',
    chatId: '',
    senderId: 'owner-1',
    chatType: 'group',
    text: 'Check second log',
    attachments: [{ kind: 'file', key: 'file-2', name: 'second.log' }],
    createdAt: Date.now(),
  });
  await f.runtime.tick();
  assert.equal(f.neoAgy.starts.length, startsBeforeFailure);
  assert.equal(f.runtime.store.mailbox.input(neoWorker.id, 'msg-att-fail')?.status, 'failed');

  await f.restart();
  const afterRestart = f.runtime.store.actors.task(neoWorker.id);
  assert.equal(afterRestart.threadNode, 'neo');
  assert.deepEqual(afterRestart.workerExecution ? boundWorkerProfile(afterRestart.workerExecution) : null, f.neoWorkerProfile);

  const reader = new ProjectDashboardReader(f.runtime.store, new LiveExecution(f.runtime.executionRouter, 128, f.runtime.store));
  const overview = reader.overview();
  const neoCard = overview.tasks.find(item => item.id === neoWorker.id);
  const localCard = overview.tasks.find(item => item.id === localWorker.id);
  assert.equal(neoCard?.threadNode, 'neo');
  assert.equal(neoCard?.execution?.node, 'neo');
  assert.equal(localCard?.threadNode, 'local');
  assert.equal(localCard?.execution?.node, 'local');

  await f.runtime.control(neoWorker.id, 'pause');
  const receipt = await f.runtime.migrateExecution({
    taskId: neoWorker.id,
    targetProfile: f.localWorkerProfile,
    requestId: 'mig-neo-to-local',
    actor: 'operator:test',
    reason: 'Move back to local',
  });
  assert.equal(receipt.previousThreadNode, 'neo');
  assert.deepEqual(receipt.fromProfile, f.neoWorkerProfile);
  assert.deepEqual(receipt.toProfile, f.localWorkerProfile);

  await f.runtime.control(neoWorker.id, 'resume');
  await f.runtime.tick();
  const migrated = f.runtime.store.actors.task(neoWorker.id);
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
    projects: [{ id: 'opentest', name: 'OpenTest', directory: projectDir, repositories: [], nodePool: ['local', 'neo'] }],
    feishu: { userOpenId: 'owner-1' },
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      worker: [
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
        { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      nodes: {
        neo: {
          transport: 'ssh',
          sshTarget: 'neo',
          remoteHome: '/Users/an',
          projectDirectories: { opentest: '/Users/an/IdeaProjects/opentest' },
          agy: { executable: '/Users/an/.local/bin/agy' },
        },
      },
      backends: {
        agy: { mcpHost: '0.0.0.0', mcpPublicHost: '192.168.4.5' },
      },
    },
  }));

  const env = { ...process.env, FEISHU_APP_ID: 'app-id', FEISHU_APP_SECRET: 'app-secret' };
  const tsxBin = join(process.cwd(), 'node_modules', '.bin', 'tsx');
  const cliEntry = join(process.cwd(), 'src', 'cli.ts');

  const doctorOut = await execFileAsync(tsxBin, [cliEntry, 'doctor', '--config', configPath], { env });
  const doctorJson = JSON.parse(doctorOut.stdout) as {
    ready: boolean;
    executionNodes: { name: string; sshTarget: string; agyExecutable: string; projects: { id: string; remoteDirectory: string }[] }[];
    mcpCallback: { listenHost: string; publicHost: string } | null;
  };
  assert.equal(doctorJson.ready, true);
  assert.equal(doctorJson.executionNodes.length, 1);
  assert.equal(doctorJson.executionNodes[0]!.name, 'neo');
  assert.equal(doctorJson.executionNodes[0]!.agyExecutable, '/Users/an/.local/bin/agy');
  assert.equal(doctorJson.executionNodes[0]!.projects[0]!.remoteDirectory, '/Users/an/IdeaProjects/opentest');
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
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'bound', node: 'local' },
  });
  store.actors.pauseActorOffline(worker.id, 'Move to neo');
  store.close();

  const migrateOut = await execFileAsync(
    tsxBin,
    [
      cliEntry, 'migrate-execution',
      '--config', configPath,
      '--task-id', worker.id,
      '--backend', 'agy',
      '--node', 'neo',
      '--model', 'gemini-4-neon',
      '--effort', 'high',
      '--request-id', 'cli-mig-neo',
    ],
    { env },
  );
  const receipt = JSON.parse(migrateOut.stdout) as { toProfile: ExecutionProfile };
  assert.deepEqual(receipt.toProfile, { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' });

  const verifyStore = new ControlPlaneStore(dataDir, { readOnly: true });
  t.after(() => verifyStore.close());
  const verifiedExec = verifyStore.actors.task(worker.id).workerExecution;
  assert.deepEqual(verifiedExec ? boundWorkerProfile(verifiedExec) : null, {
    backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high',
  });
  assert.equal(typeof homedir(), 'string');
});
