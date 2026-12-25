import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AgyAppServer } from '../src/adapters/agy.js';
import { AgyMcpBridge } from '../src/adapters/agy-mcp.js';
import { ExecutionRouter } from '../src/adapters/execution-router.js';
import { sshArguments, SshRemoteFiles } from '../src/adapters/ssh.js';
import { loadConfig } from '../src/config.js';
import { createRemoteExecution, probeRemoteNode, syncRemoteExecutionRuntime } from '../src/control/remote-sync.js';
import { LoopbackCsrfGuard } from '../src/dashboard/auth-guard.js';
import { createRemoteNodesController } from '../src/dashboard/remote-nodes.js';
import { startDashboard } from '../src/dashboard/server.js';

function baseConfig(dataDir: string) {
  return {
    dataDir,
    feishu: { userOpenId: 'owner' },
    projects: [
      {
        id: 'opentest',
        name: 'OpenTest',
        directory: dataDir,
        repositories: [],
        instructions: 'test',
      },
    ],
    execution: {
      coordinator: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      worker: [
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
        { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      backends: {
        agy: {
          executable: 'agy',
          mcpHost: '127.0.0.1',
          mcpPort: 0,
          mcpPublicHost: '192.168.5.159',
        },
      },
      nodes: {
        'mac-ydk': {
          transport: 'ssh',
          sshTarget: 'mac-ydk',
          host: '192.168.5.107',
          remoteHome: '/Users/mac-ydk',
          projectDirectories: { opentest: '/Users/mac-ydk/workspace/opentest-github' },
          agy: { executable: '/Users/mac-ydk/.local/bin/agy' },
        },
      },
    },
  };
}

test('sshArguments injects HostName override ahead of user args while preserving target alias', () => {
  const args = sshArguments({ target: 'mac-ydk', host: '192.168.5.120', args: ['-p', '2222'] }, 'true');
  const hostOptIdx = args.indexOf('HostName=192.168.5.120');
  assert.ok(hostOptIdx > 0);
  assert.equal(args[hostOptIdx - 1], '-o');
  assert.ok(hostOptIdx < args.indexOf('-p'));
  assert.equal(args.at(-3), 'mac-ydk');
});

test('AgyMcpBridge updates publicHost live without restarting listener port', async t => {
  const bridge = new AgyMcpBridge(undefined, { listenHost: '127.0.0.1', listenPort: 0, publicHost: '192.168.5.159' });
  t.after(() => bridge.close());

  const first = await bridge.issueSessionServer({ connectionEpoch: 'e1', role: 'worker' });
  const firstUrl = new URL(first.config.url);
  assert.equal(firstUrl.hostname, '192.168.5.159');
  const port = Number(firstUrl.port);
  assert.ok(port > 0);

  assert.equal(bridge.setPublicHost('192.168.5.188'), true);
  assert.equal(bridge.setPublicHost('192.168.5.188'), false);
  assert.throws(() => bridge.setPublicHost('0.0.0.0'), /non-wildcard/);

  const second = await bridge.issueSessionServer({ connectionEpoch: 'e1', role: 'worker' });
  const secondUrl = new URL(second.config.url);
  assert.equal(secondUrl.hostname, '192.168.5.188');
  assert.equal(Number(secondUrl.port), port);
});

test('AgyAppServer.reconfigure updates MCP publicHost and resets idle connection without closing server', async t => {
  let closeCalls = 0;
  let connectCalls = 0;
  const server = new AgyAppServer(
    {
      transport: { kind: 'ssh', target: 'mac-ydk', host: '192.168.5.107' },
      mcp: { listenHost: '127.0.0.1', listenPort: 0, publicHost: '192.168.5.159' },
      anchorCwd: '/Users/mac-ydk/.agent-loop-remote/agy-runtime-cwd',
      requestTimeoutMs: 5_000,
    },
    {
      transportFactory: async handlers => {
        connectCalls++;
        return {
          send: async line => {
            const msg = JSON.parse(line) as { id?: number; method?: string };
            if (msg.method === 'initialize') {
              handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }));
            } else if (msg.method === 'session/new') {
              handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `sess-${connectCalls}` } }));
            } else if (msg.method === 'session/set_mode') {
              handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
            } else if (msg.method === 'session/close') {
              handlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
            }
          },
          close: async () => { closeCalls++; },
        };
      },
    },
  );
  t.after(() => server.close());

  const t1 = await server.createThread({ cwd: '/Users/mac-ydk/work', instructions: 'hi', role: 'worker' });
  assert.equal(t1, 'sess-1');
  assert.equal(server.mcpBridge.currentPublicHost(), '192.168.5.159');

  const reconf = await server.reconfigure({
    transport: { kind: 'ssh', target: 'mac-ydk', host: '192.168.5.125' },
    mcp: { publicHost: '192.168.5.199' },
  });
  assert.equal(reconf.changed, true);
  assert.equal(reconf.transportReset, true);
  assert.equal(reconf.deferredReset, false);
  assert.equal(closeCalls, 1);
  assert.equal(server.mcpBridge.currentPublicHost(), '192.168.5.199');

  const t2 = await server.createThread({ cwd: '/Users/mac-ydk/work', instructions: 'hi again', role: 'worker' });
  assert.equal(t2, 'sess-2');
  assert.equal(connectCalls, 2);
});

test('dashboard /api/remote-nodes hot-updates LAN IP, remote node host override, new node, and probe endpoint', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-remote-ui-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify(baseConfig(root), null, 2));

  const config = await loadConfig(configPath);
  const remote = createRemoteExecution(config);
  const localAgy = new AgyAppServer({
    anchorCwd: join(root, 'agy-cwd'),
    requestTimeoutMs: 5_000,
  });
  const router = new ExecutionRouter({
    backends: { agy: localAgy },
    routes: remote.routes,
    resolveRoute: () => ({ backend: 'agy', node: 'local' }),
  });
  t.after(() => router.close());

  const token = 'test-local-csrf-token';
  const authGuard = new LoopbackCsrfGuard(token);
  const controller = createRemoteNodesController({
    config,
    configPath,
    executionRouter: router,
    remoteFiles: remote.remoteFiles,
    listLocalIps: () => ['192.168.5.159', '192.168.5.188'],
    probeNode: async input => probeRemoteNode(input, {
      executionRouter: router,
      runSshImpl: async (_endpoint, command) => {
        assert.match(command, /__SSH_OK__/);
        return [
          '__SSH_OK__=1',
          `__REMOTE_IP__=${input.host || '192.168.5.107'}`,
          '__AGY_OK__=1',
          '__AGY_VER__=1.6.0',
          '__PROJ_DIR__=opentest|1',
          '__MCP_CODE__=403',
        ].join('\n');
      },
    }),
  });

  const dashboard = await startDashboard({
    dataDir: root,
    host: '127.0.0.1',
    port: 0,
    authGuard,
    config,
    remoteNodes: controller,
  });
  t.after(() => dashboard.close());

  // 1. GET snapshot
  const getRes = await fetch(`${dashboard.url}/api/remote-nodes`);
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json() as {
    configured: boolean;
    editable: boolean;
    localLanIps: string[];
    mcpCallback: { publicHost: string };
    nodes: Array<{ name: string; host: string; sshTarget: string }>;
  };
  assert.equal(getJson.configured, true);
  assert.equal(getJson.editable, true);
  assert.deepEqual(getJson.localLanIps, ['192.168.5.159', '192.168.5.188']);
  assert.equal(getJson.mcpCallback.publicHost, '192.168.5.159');
  assert.equal(getJson.nodes[0]?.host, '192.168.5.107');

  // 2. POST probe with unsaved draft IP
  const probeRes = await fetch(`${dashboard.url}/api/remote-nodes/probe`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      origin: dashboard.url,
    },
    body: JSON.stringify({
      nodeName: 'mac-ydk',
      sshTarget: 'mac-ydk',
      host: '192.168.5.120',
      agyExecutable: '/Users/mac-ydk/.local/bin/agy',
      mcpPublicHost: '192.168.5.188',
      projectDirectories: { opentest: '/Users/mac-ydk/workspace/opentest-github' },
    }),
  });
  assert.equal(probeRes.status, 200);
  const probeJson = await probeRes.json() as { ok: boolean; sshOk: boolean; agyOk: boolean; mcpCallbackOk: boolean; remoteIp: string };
  assert.equal(probeJson.ok, true);
  assert.equal(probeJson.sshOk, true);
  assert.equal(probeJson.agyOk, true);
  assert.equal(probeJson.mcpCallbackOk, true);
  assert.equal(probeJson.remoteIp, '192.168.5.120');

  // 3. PUT hot-update LAN IP + remote node IP + add second node
  const putRes = await fetch(`${dashboard.url}/api/remote-nodes`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      origin: dashboard.url,
    },
    body: JSON.stringify({
      mcpPublicHost: '192.168.5.188',
      nodes: {
        'mac-ydk': {
          sshTarget: 'mac-ydk',
          host: '192.168.5.120',
          remoteHome: '/Users/mac-ydk',
          projectDirectories: { opentest: '/Users/mac-ydk/workspace/opentest-github' },
          agyExecutable: '/Users/mac-ydk/.local/bin/agy',
        },
        'mac-spare': {
          sshTarget: 'mac-spare',
          host: '192.168.5.121',
          remoteHome: '/Users/spare',
        },
      },
    }),
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json() as {
    ok: boolean;
    sync: { addedNodes: string[]; updatedNodes: string[] };
    snapshot: { mcpCallback: { publicHost: string }; nodes: Array<{ name: string; host: string }> };
  };
  assert.equal(putJson.ok, true);
  assert.deepEqual(putJson.sync.addedNodes, ['mac-spare']);
  assert.deepEqual(putJson.sync.updatedNodes, ['mac-ydk']);
  assert.equal(putJson.snapshot.mcpCallback.publicHost, '192.168.5.188');

  // Verify live runtime objects updated immediately without restart
  const macPort = router.portFor('agy', 'mac-ydk');
  assert.ok(macPort instanceof AgyAppServer);
  assert.equal(macPort.mcpBridge.currentPublicHost(), '192.168.5.188');
  assert.equal(router.hasBackend('agy', 'mac-spare'), true);
  assert.equal(remote.remoteFiles.endpointFor('mac-ydk')?.host, '192.168.5.120');
  assert.equal(remote.remoteFiles.endpointFor('mac-spare')?.host, '192.168.5.121');

  // Verify config.json persisted cleanly with auto-cloned worker profile for new node
  const savedRaw = JSON.parse(await readFile(configPath, 'utf8')) as {
    execution: {
      backends: { agy: { mcpPublicHost: string } };
      nodes: Record<string, { host?: string }>;
      worker: Array<{ node?: string }>;
    };
  };
  assert.equal(savedRaw.execution.backends.agy.mcpPublicHost, '192.168.5.188');
  assert.equal(savedRaw.execution.nodes['mac-ydk']?.host, '192.168.5.120');
  assert.equal(savedRaw.execution.nodes['mac-spare']?.host, '192.168.5.121');
  assert.ok(savedRaw.execution.worker.some(item => item.node === 'mac-spare'));

  // 4. Sync removal of idle node
  const remoteFiles = new SshRemoteFiles({});
  delete config.execution.nodes!['mac-spare'];
  const removal = await syncRemoteExecutionRuntime(config, router, remoteFiles);
  assert.deepEqual(removal.removedNodes, ['mac-spare']);
  assert.equal(router.hasBackend('agy', 'mac-spare'), false);
  assert.equal(remoteFiles.endpointFor('mac-spare'), undefined);
});

test('dashboard /api/remote-nodes reads and hot-updates local and remote maxConcurrentWorkers without resetting SSH connections', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-node-concurrency-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const seeded = baseConfig(root);
  (seeded.execution as Record<string, unknown>).maxConcurrentWorkers = { local: 1 };
  await writeFile(configPath, JSON.stringify(seeded, null, 2));

  const config = await loadConfig(configPath);
  const remote = createRemoteExecution(config);
  const localAgy = new AgyAppServer({ anchorCwd: join(root, 'agy-cwd'), requestTimeoutMs: 5_000 });
  const router = new ExecutionRouter({
    backends: { agy: localAgy },
    routes: remote.routes,
    resolveRoute: () => ({ backend: 'agy', node: 'local' }),
  });
  t.after(() => router.close());

  let slotReloadCalls = 0;
  let syncCalls = 0;
  const token = 'test-concurrency-token';
  const authGuard = new LoopbackCsrfGuard(token);
  const controller = createRemoteNodesController({
    config,
    configPath,
    executionRouter: router,
    remoteFiles: remote.remoteFiles,
    getWorkerSlotStatus: () => [
      {
        routeKey: 'agy',
        limit: 1,
        runningTaskIds: ['w-local-1'],
        reservedTaskIds: [],
        queued: [
          {
            taskId: 'w-local-2',
            routeKey: 'agy',
            priority: 'normal',
            queuedAt: 100,
            activeCount: 1,
            limit: 1,
          },
        ],
      },
      {
        routeKey: 'agy@mac-ydk',
        limit: 3,
        runningTaskIds: ['w-mac-1', 'w-mac-2'],
        reservedTaskIds: [],
        queued: [],
      },
    ],
    onSynced: () => { syncCalls++; },
    onWorkerSlotsChanged: () => { slotReloadCalls++; },
  });

  const dashboard = await startDashboard({
    dataDir: root,
    host: '127.0.0.1',
    port: 0,
    authGuard,
    config,
    remoteNodes: controller,
  });
  t.after(() => dashboard.close());

  // 1. GET snapshot exposes localNode & remote node concurrency limits and live slot counts
  const getRes = await fetch(`${dashboard.url}/api/remote-nodes`);
  assert.equal(getRes.status, 200);
  const snap = await getRes.json() as {
    localNode: { maxConcurrentWorkers: number | null; runningCount: number; queuedCount: number };
    nodes: Array<{ name: string; maxConcurrentWorkers: number | null; activeWorkCount: number; queuedCount: number }>;
  };
  assert.deepEqual(snap.localNode, { maxConcurrentWorkers: 1, runningCount: 1, queuedCount: 1 });
  assert.equal(snap.nodes[0]?.name, 'mac-ydk');
  assert.equal(snap.nodes[0]?.maxConcurrentWorkers, null);
  assert.equal(snap.nodes[0]?.activeWorkCount, 2);
  assert.equal(snap.nodes[0]?.queuedCount, 0);

  // 2. PUT concurrency-only update persists to config.json, hot-reloads slots, and skips SSH transport reset
  const putRes = await fetch(`${dashboard.url}/api/remote-nodes`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      origin: dashboard.url,
    },
    body: JSON.stringify({
      mcpPublicHost: '192.168.5.159',
      localMaxConcurrentWorkers: 2,
      nodes: {
        'mac-ydk': {
          sshTarget: 'mac-ydk',
          host: '192.168.5.107',
          remoteHome: '/Users/mac-ydk',
          projectDirectories: { opentest: '/Users/mac-ydk/workspace/opentest-github' },
          agyExecutable: '/Users/mac-ydk/.local/bin/agy',
          maxConcurrentWorkers: 3,
        },
      },
    }),
  });
  assert.equal(putRes.status, 200);
  const putJson = await putRes.json() as {
    ok: boolean;
    snapshot: {
      localNode: { maxConcurrentWorkers: number | null };
      nodes: Array<{ name: string; maxConcurrentWorkers: number | null }>;
    };
  };
  assert.equal(putJson.ok, true);
  assert.equal(putJson.snapshot.localNode.maxConcurrentWorkers, 2);
  assert.equal(putJson.snapshot.nodes[0]?.maxConcurrentWorkers, 3);
  assert.equal(slotReloadCalls, 1);
  assert.equal(syncCalls, 0);

  const saved1 = JSON.parse(await readFile(configPath, 'utf8')) as {
    execution: {
      maxConcurrentWorkers?: Record<string, number>;
      nodes?: Record<string, { maxConcurrentWorkers?: number }>;
    };
  };
  assert.deepEqual(saved1.execution.maxConcurrentWorkers, { local: 2 });
  assert.equal(saved1.execution.nodes?.['mac-ydk']?.maxConcurrentWorkers, 3);

  // 3. Clearing limits with null restores unlimited concurrency cleanly
  const clearRes = await fetch(`${dashboard.url}/api/remote-nodes`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      origin: dashboard.url,
    },
    body: JSON.stringify({
      mcpPublicHost: '192.168.5.159',
      localMaxConcurrentWorkers: null,
      nodes: {
        'mac-ydk': {
          sshTarget: 'mac-ydk',
          host: '192.168.5.107',
          remoteHome: '/Users/mac-ydk',
          projectDirectories: { opentest: '/Users/mac-ydk/workspace/opentest-github' },
          agyExecutable: '/Users/mac-ydk/.local/bin/agy',
          maxConcurrentWorkers: null,
        },
      },
    }),
  });
  assert.equal(clearRes.status, 200);
  const clearJson = await clearRes.json() as {
    snapshot: {
      localNode: { maxConcurrentWorkers: number | null };
      nodes: Array<{ maxConcurrentWorkers: number | null }>;
    };
  };
  assert.equal(clearJson.snapshot.localNode.maxConcurrentWorkers, null);
  assert.equal(clearJson.snapshot.nodes[0]?.maxConcurrentWorkers, null);
  assert.equal(slotReloadCalls, 2);

  // 4. Invalid limit (0) is rejected with 400
  const badRes = await fetch(`${dashboard.url}/api/remote-nodes`, {
    method: 'PUT',
    headers: {
      'content-type': 'application/json',
      'x-agentloop-token': token,
      origin: dashboard.url,
    },
    body: JSON.stringify({
      mcpPublicHost: '192.168.5.159',
      localMaxConcurrentWorkers: 0,
      nodes: {
        'mac-ydk': { sshTarget: 'mac-ydk', host: '192.168.5.107' },
      },
    }),
  });
  assert.equal(badRes.status, 400);
});
