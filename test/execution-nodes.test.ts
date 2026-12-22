import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { AgyMcpBridge } from '../src/adapters/agy-mcp.js';
import { AgyAppServer, buildAgyAcpArgs, buildAgyProcessLaunch } from '../src/adapters/agy.js';
import { ExecutionRouter } from '../src/adapters/execution-router.js';
import {
  remoteEnsureDirectoryCommand,
  remoteExecCommand,
  remoteRemoveAgyConversationCommand,
  remoteWriteFileCommand,
  shellQuote,
  sshArguments,
} from '../src/adapters/ssh.js';
import { applyReloadableConfig, configSchema, ExecutionConfigWatcher, loadConfig, remoteNodeAgySettings } from '../src/config.js';
import {
  executionNodeConfigSchema,
  executionProfileSchema,
  executionRouteKey,
  parseExecutionRouteKey,
  remoteAnchorCwd,
  remoteAttachmentPath,
  remoteDataRoot,
  remoteProjectDirectory,
  remoteSkillPath,
  remoteTaskDirectory,
  replaceHomePrefix,
  sameExecutionProfile,
} from '../src/execution.js';
import type { ExecutionPort } from '../src/ports.js';

const coordinator = { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' };
const localWorker = { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' };
const neoWorker = { backend: 'agy', node: 'neo', model: 'gemini-4-neon', reasoningEffort: 'high' };
const neo = {
  sshTarget: 'neo',
  remoteHome: '/Users/an',
  projectDirectories: { opentest: '/Users/an/IdeaProjects/opentest' },
  agy: { executable: '/Users/an/.local/bin/agy' },
};

function config(execution: Record<string, unknown>) {
  return { feishu: { userOpenId: 'owner' }, execution: { coordinator, worker: [localWorker, neoWorker], nodes: { neo }, backends: { agy: { mcpPublicHost: '192.168.4.5' } }, ...execution } };
}

function rejection(input: unknown): string {
  const parsed = configSchema.safeParse(input);
  assert.equal(parsed.success, false, 'configuration must be rejected');
  return parsed.error!.issues.map(issue => issue.message).join('\n');
}

test('remote SSH nodes parse with defaults while local profiles keep their original shape', () => {
  const parsed = configSchema.parse(config({ worker: [{ ...localWorker, node: 'local' }, neoWorker] }));
  assert.deepEqual(parsed.execution.worker, [localWorker, neoWorker]);
  assert.deepEqual(parsed.execution.coordinator, coordinator);
  assert.deepEqual(parsed.execution.nodes?.neo, { ...neo, transport: 'ssh', sshArgs: [] });
  assert.equal(parsed.execution.backends.agy.mcpHost, '0.0.0.0');
  assert.equal(parsed.execution.backends.agy.mcpPort, 0);
  assert.equal(parsed.execution.backends.agy.mcpPublicHost, '192.168.4.5');

  const localOnly = configSchema.parse({ feishu: { userOpenId: 'owner' }, execution: { coordinator, worker: localWorker } });
  assert.equal(localOnly.execution.nodes, undefined);
});

test('execution node configuration rejects reserved, undeclared, unsupported and unreachable topologies', () => {
  assert.match(rejection(config({ nodes: { local: neo } })), /reserved/);
  assert.match(rejection(config({ nodes: { 'Neo!': neo } })), /lowercase/);
  assert.match(rejection(config({ worker: [{ ...neoWorker, node: 'mini' }] })), /undeclared execution node "mini"/);
  assert.match(rejection(config({ coordinator: { ...coordinator, node: 'mini' } })), /coordinator references undeclared execution node "mini"/);
  assert.match(rejection(config({ worker: [{ backend: 'codex', node: 'neo', model: 'gpt-6.1-sol', reasoningEffort: 'high' }] })), /remote SSH nodes support only agy/);
  assert.match(rejection(config({ backends: { agy: {} } })), /mcpPublicHost/);
  for (const host of ['0.0.0.0', '::', '[::]']) {
    assert.match(rejection(config({ backends: { agy: { mcpPublicHost: host } } })), /mcpPublicHost/);
  }
  assert.match(rejection(config({ nodes: { neo, mini: { sshTarget: 'mini' } }, backends: { agy: { mcpPublicHost: '192.168.4.5', mcpPort: 9100 } } })), /mcpPort must be 0/);
  assert.match(rejection(config({ nodes: { neo: { ...neo, remoteHome: 'Users/an' } } })), /absolute POSIX path/);
  assert.match(rejection(config({ nodes: { neo: { ...neo, remoteSkillPath: 'C:\\Users\\ydk\\SKILL.md' } } })), /absolute POSIX path/);
  assert.match(rejection(config({ nodes: { neo: { ...neo, projectDirectories: { opentest: './opentest' } } } })), /absolute POSIX path/);
  assert.match(rejection(config({ nodes: { neo: { ...neo, sshTarget: '-oProxyCommand=evil' } } })), /must not start with "-"/);
  assert.match(rejection(config({ worker: [localWorker, { ...localWorker, node: 'local' }] })), /unique/);
  assert.equal(configSchema.safeParse(config({ backends: { agy: { mcpPublicHost: '192.168.4.5', mcpPort: 9100 } } })).success, true);
});

test('remote node agy settings inherit backend defaults and drop LAN bridge settings', () => {
  const parsed = configSchema.parse(config({ backends: { agy: { mcpPublicHost: '192.168.4.5', permissionMode: 'accept-edits', requestTimeoutMs: 5_000 } } }));
  const settings = remoteNodeAgySettings(parsed.execution, parsed.execution.nodes!.neo!);
  assert.equal(settings.executable, '/Users/an/.local/bin/agy');
  assert.equal(settings.permissionMode, 'accept-edits');
  assert.equal(settings.requestTimeoutMs, 5_000);
  assert.equal('mcpHost' in settings || 'mcpPort' in settings || 'mcpPublicHost' in settings, false);
});

test('remote path mapping prefers project overrides, then home prefix substitution, then the local path', () => {
  const localHome = '/Users/developer';
  const mapped = executionNodeConfigSchema.parse(neo);
  assert.equal(remoteProjectDirectory(mapped, 'opentest', '/Users/developer/work/opentest', localHome), '/Users/an/IdeaProjects/opentest');
  assert.equal(remoteProjectDirectory(mapped, 'agent-loop', '/Users/developer/IdeaProjects/agent-loop', localHome), '/Users/an/IdeaProjects/agent-loop');
  assert.equal(remoteProjectDirectory(mapped, 'shared', '/Volumes/shared/repo', localHome), '/Volumes/shared/repo');
  assert.equal(remoteProjectDirectory(mapped, 'sibling', '/Users/developer2/repo', localHome), '/Users/developer2/repo');
  assert.equal(remoteSkillPath(mapped, '/Users/developer/.gemini/config/skills/poteto-mode/SKILL.md', localHome), '/Users/an/.gemini/config/skills/poteto-mode/SKILL.md');

  const unmapped = executionNodeConfigSchema.parse({ sshTarget: 'neo' });
  assert.equal(remoteProjectDirectory(unmapped, 'agent-loop', '/Users/developer/IdeaProjects/agent-loop', localHome), '/Users/developer/IdeaProjects/agent-loop');
  assert.equal(remoteSkillPath(unmapped, '/Users/developer/skill.md', localHome), '/Users/developer/skill.md');
  assert.equal(remoteDataRoot(unmapped), '/tmp/agent-loop-remote');

  assert.equal(remoteDataRoot(mapped), '/Users/an/.agent-loop-remote');
  assert.equal(remoteTaskDirectory(mapped, 'task-1'), '/Users/an/.agent-loop-remote/tasks/task-1');
  assert.equal(remoteAnchorCwd(mapped), '/Users/an/.agent-loop-remote/agy-runtime-cwd');
  assert.equal(remoteAttachmentPath(mapped, 'task-1', 'abc', 'f.pdf'), '/Users/an/.agent-loop-remote/attachments/task-1/abc/f.pdf');
  const explicit = executionNodeConfigSchema.parse({ ...neo, remoteDataDir: '/srv/agent-loop' });
  assert.equal(remoteTaskDirectory(explicit, 'task-1'), '/srv/agent-loop/tasks/task-1');
});

test('cross-OS Windows host to POSIX remote path mapping handles backslashes, drive casing, and explicit skill overrides', () => {
  const winHome = 'C:\\Users\\12162\\';
  const macNode = executionNodeConfigSchema.parse({
    sshTarget: 'ydk@192.168.1.50',
    remoteHome: '/Users/ydk',
    projectDirectories: { opentest: '/Users/ydk/workspace/opentest' },
  });

  // Backslash & case-insensitive Windows drive prefix matching, preserving relative path casing
  assert.equal(
    replaceHomePrefix('c:\\users\\12162\\.gemini\\config\\skills\\poteto-mode\\SKILL.md', winHome, '/Users/ydk'),
    '/Users/ydk/.gemini/config/skills/poteto-mode/SKILL.md',
  );
  assert.equal(
    remoteSkillPath(macNode, 'C:\\Users\\12162\\.gemini\\config\\skills\\poteto-mode\\SKILL.md', 'C:\\Users\\12162'),
    '/Users/ydk/.gemini/config/skills/poteto-mode/SKILL.md',
  );
  assert.equal(
    replaceHomePrefix('C:\\Users\\12162', winHome, '/Users/ydk'),
    '/Users/ydk',
  );
  assert.equal(
    remoteProjectDirectory(macNode, 'opentest', 'D:\\soft\\ideaworkspace2\\opentest-github', 'C:\\Users\\12162'),
    '/Users/ydk/workspace/opentest',
  );
  // Sibling Windows home directory does not falsely match
  assert.equal(
    replaceHomePrefix('C:\\Users\\121620\\repo', 'C:\\Users\\12162', '/Users/ydk'),
    'C:\\Users\\121620\\repo',
  );
  // Different drive without project override stays unchanged so doctor can flag non-POSIX path
  assert.equal(
    remoteProjectDirectory(macNode, 'other', 'D:\\soft\\other', 'C:\\Users\\12162'),
    'D:\\soft\\other',
  );
  // Explicit remoteSkillPath overrides home prefix substitution
  const withSkillOverride = executionNodeConfigSchema.parse({
    sshTarget: 'ydk@192.168.1.50',
    remoteHome: '/Users/ydk',
    remoteSkillPath: '/opt/skills/poteto-mode/SKILL.md',
  });
  assert.equal(
    remoteSkillPath(withSkillOverride, 'D:\\skills\\SKILL.md', 'C:\\Users\\12162'),
    '/opt/skills/poteto-mode/SKILL.md',
  );
});

test('route keys and profile identity include the execution node', () => {
  assert.equal(executionRouteKey('agy', 'local'), 'agy');
  assert.equal(executionRouteKey('agy', null), 'agy');
  assert.equal(executionRouteKey('agy', 'neo'), 'agy@neo');
  assert.deepEqual(parseExecutionRouteKey('agy@neo'), { backend: 'agy', node: 'neo' });
  assert.deepEqual(parseExecutionRouteKey('codex'), { backend: 'codex', node: 'local' });
  assert.throws(() => parseExecutionRouteKey('dsh@neo'), /Unsupported execution route/);
  const local = executionProfileSchema.parse(localWorker);
  assert.equal(sameExecutionProfile(local, executionProfileSchema.parse({ ...localWorker, node: 'local' })), true);
  assert.equal(sameExecutionProfile(local, executionProfileSchema.parse(neoWorker)), false);
});

test('SSH helpers, AGY launch builder, MCP bridge LAN config, and ExecutionRouter route by (backend, node)', async t => {
  assert.equal(shellQuote("a'b"), `'a'\\''b'`);
  assert.equal(remoteEnsureDirectoryCommand('/Users/ydk/dir'), `umask 077 && mkdir -p -- '/Users/ydk/dir'`);
  assert.match(remoteWriteFileCommand('/Users/ydk/a/file.png', 'tmp1'), /mkdir -p -- '\/Users\/ydk\/a'/);
  assert.match(remoteRemoveAgyConversationCommand('custom-dir', 'conv-1'), /cd "\$HOME"\/\.gemini\/'custom-dir'/);

  const launch = buildAgyProcessLaunch(
    { transport: { kind: 'ssh', target: 'mac-ydk', args: ['-p', '2222'] }, executable: '/opt/bin/agy', anchorCwd: '/Users/ydk/.agent-loop-remote/agy-runtime-cwd' },
    buildAgyAcpArgs({ permissionMode: 'bypass' }),
  );
  assert.equal(launch.command, 'ssh');
  assert.equal(launch.localCwd, null);
  assert.deepEqual(
    launch.args,
    sshArguments(
      { target: 'mac-ydk', args: ['-p', '2222'] },
      remoteExecCommand('/Users/ydk/.agent-loop-remote/agy-runtime-cwd', ['/opt/bin/agy', 'acp', '--process-per-session', '--dangerously-skip-permissions']),
    ),
  );

  assert.throws(() => new AgyMcpBridge(undefined, { listenHost: '0.0.0.0' }), /non-wildcard publicHost/);
  assert.throws(
    () => new AgyAppServer({ transport: { kind: 'ssh', target: 'mac-ydk' }, anchorCwd: '/tmp/cwd', requestTimeoutMs: 5_000 }),
    /publicHost/,
  );

  const bridge = new AgyMcpBridge(undefined, { listenHost: '127.0.0.1', listenPort: 0, publicHost: '192.168.10.20' });
  t.after(() => bridge.close());
  const session = await bridge.issueSessionServer({ connectionEpoch: 'e1', role: 'worker' });
  assert.match(session.config.url, /^http:\/\/192\.168\.10\.20:\d+\/mcp\//);

  const calls: string[] = [];
  const fakePort = (label: string): ExecutionPort => ({
    async createThread() { calls.push(`create:${label}`); return `thread-${label}`; },
    async inspect(threadId) { calls.push(`inspect:${label}:${threadId}`); return { threadId, turnId: null, status: 'idle', requests: [], seenInputIds: [], outputs: [], error: null }; },
    async activity() { return { kind: 'reconcile' }; },
    isActiveTurn() { return false; },
    async startTurn() { return 'turn-1'; },
    async steer() {},
    async reply() {},
    async respondApproval() { return 'confirmed'; },
    async recover() {},
    async interrupt() {},
    async close() {},
    async readHistory() { calls.push(`history:${label}`); return []; },
  });

  const router = new ExecutionRouter({
    backends: { agy: fakePort('local') },
    routes: { 'agy@mac-ydk': fakePort('mac-ydk') },
    resolveRoute: threadId => threadId === 'thread-mac-ydk' ? { backend: 'agy', node: 'mac-ydk' } : { backend: 'agy', node: 'local' },
  });
  assert.deepEqual(router.routeKeys(), ['agy', 'agy@mac-ydk']);
  assert.equal(router.hasBackend('agy', 'mac-ydk'), true);
  assert.equal(router.hasBackend('agy', 'unknown'), false);
  const localThread = await router.createThread({ backend: 'agy', cwd: '/tmp', instructions: 'x' });
  const remoteThread = await router.createThread({ backend: 'agy', node: 'mac-ydk', cwd: '/Users/ydk', instructions: 'x' });
  await router.inspect(localThread);
  await router.inspect(remoteThread);
  await router.readHistory(remoteThread, { backend: 'agy', node: 'mac-ydk' });
  assert.deepEqual(calls, ['create:local', 'create:mac-ydk', 'inspect:local:thread-local', 'inspect:mac-ydk:thread-mac-ydk', 'history:mac-ydk']);
});

test('hot reload applies remote node and mcpPublicHost edits and flags remoteExecutionChanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-node-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const localOnly = { feishu: { userOpenId: 'owner' }, execution: { coordinator, worker: [localWorker] } };
  await writeFile(path, JSON.stringify(localOnly));
  const target = await loadConfig(path);

  const withNode = configSchema.parse(config({}));
  const applied = applyReloadableConfig(target, withNode);
  assert.equal(applied.remoteExecutionChanged, true);
  assert.equal(target.execution.nodes?.neo?.sshTarget, 'neo');
  assert.equal(target.execution.backends.agy.mcpPublicHost, '192.168.4.5');

  const reloadedChanges: boolean[] = [];
  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(
    path,
    target,
    error => diagnostics.push(error),
    changes => { if (changes.remoteExecutionChanged) reloadedChanges.push(true); },
  );
  watcher.start();
  t.after(() => watcher.close());
  const updatedHost = config({
    nodes: { neo: { ...neo, host: '192.168.5.120' } },
    backends: { agy: { mcpPublicHost: '192.168.5.188' } },
  });
  await writeFile(path, JSON.stringify(updatedHost));
  for (let attempt = 0; attempt < 200 && reloadedChanges.length === 0; attempt++) await delay(10);
  assert.deepEqual(diagnostics, []);
  assert.equal(reloadedChanges.at(-1), true);
  assert.equal(target.execution.nodes?.neo?.host, '192.168.5.120');
  assert.equal(target.execution.backends.agy.mcpPublicHost, '192.168.5.188');
});
