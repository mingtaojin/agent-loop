import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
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
  sameExecutionProfile,
} from '../src/execution.js';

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

test('hot reload rejects remote node changes until restart and keeps applying other execution edits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-node-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const localOnly = { feishu: { userOpenId: 'owner' }, execution: { coordinator, worker: [localWorker] } };
  await writeFile(path, JSON.stringify(localOnly));
  const target = await loadConfig(path);

  const withNode = configSchema.parse(config({}));
  assert.throws(() => applyReloadableConfig(target, withNode), /restart Agent Loop/);
  assert.deepEqual(target.execution.worker, [localWorker]);

  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(path, target, error => diagnostics.push(error));
  watcher.start();
  t.after(() => watcher.close());
  await writeFile(path, JSON.stringify(config({})));
  for (let attempt = 0; attempt < 200 && diagnostics.length === 0; attempt++) await delay(10);
  assert.match(String(diagnostics[0]), /restart Agent Loop/);
  assert.equal(target.execution.nodes, undefined);
  assert.deepEqual(target.execution.worker, [localWorker]);

  await writeFile(path, JSON.stringify({ ...localOnly, execution: { ...localOnly.execution, worker: [{ ...localWorker, reasoningEffort: 'low' }] } }));
  for (let attempt = 0; attempt < 200 && target.execution.worker[0]?.reasoningEffort !== 'low'; attempt++) await delay(10);
  assert.equal(target.execution.worker[0]?.reasoningEffort, 'low');
});
