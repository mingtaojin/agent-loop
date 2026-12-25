import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ExecutionConfigWatcher, configSchema, loadConfig } from '../src/config.js';

const execution = {
  coordinator: { backend: 'codex', model: 'coordinator-a', reasoningEffort: 'high' as const },
  worker: { backend: 'codex', model: 'worker-a', reasoningEffort: 'xhigh' as const },
};

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Timed out waiting for execution config reload');
}

test('execution watcher applies valid changes and keeps the last valid config after an invalid edit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-execution-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'config.json');
  const configFile = (profile: typeof execution = execution) => JSON.stringify({ execution: profile, feishu: { userOpenId: 'owner' } });
  await writeFile(path, configFile());
  const target = await loadConfig(path);
  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(path, target, error => diagnostics.push(error));
  watcher.start(); t.after(() => watcher.close());

  await writeFile(path, configFile({ ...execution, coordinator: { ...execution.coordinator, model: 'coordinator-b' } }));
  await waitFor(() => target.execution.coordinator.model === 'coordinator-b');
  await writeFile(path, '{ invalid json');
  await waitFor(() => diagnostics.length === 1);
  assert.equal(target.execution.coordinator.model, 'coordinator-b');

  const invalid = configSchema.safeParse({ execution: { ...execution, worker: { ...execution.worker, backend: 'dsh' } }, feishu: { userOpenId: 'owner' } });
  assert.equal(invalid.success, false);
});

test('configSchema rejects retired coordinatorPromptPath fields and hot-reloads per-project instructions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-project-instructions-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const dirA = join(root, 'proj-a');
  const dirB = join(root, 'proj-b');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });

  assert.equal(
    configSchema.safeParse({
      execution,
      feishu: { userOpenId: 'owner' },
      engineering: { coordinatorPromptPath: './prompts/coordinator.md' },
    }).success,
    false,
  );
  assert.equal(
    configSchema.safeParse({
      execution,
      feishu: { userOpenId: 'owner' },
      projects: [{
        id: 'proj-a',
        name: 'Project A',
        directory: './proj-a',
        repositories: [],
        coordinatorPromptPath: './prompts/overlay.md',
      }],
    }).success,
    false,
  );

  const writeConfig = (options: { model?: string; instructionsA?: string; instructionsB?: string }) => writeFile(configPath, JSON.stringify({
    execution: {
      ...execution,
      coordinator: { ...execution.coordinator, model: options.model ?? execution.coordinator.model },
    },
    feishu: { userOpenId: 'owner' },
    projects: [
      { id: 'proj-a', name: 'Project A', directory: './proj-a', repositories: [], instructions: options.instructionsA ?? 'Shared A v1' },
      { id: 'proj-b', name: 'Project B', directory: './proj-b', repositories: [], instructions: options.instructionsB ?? 'Shared B v1' },
    ],
  }));

  await writeConfig({});
  const target = await loadConfig(configPath);
  const diagnostics: unknown[] = [];
  let reloadCount = 0;
  const watcher = new ExecutionConfigWatcher(
    configPath,
    target,
    error => diagnostics.push(error),
    () => { reloadCount += 1; },
  );
  watcher.start(); t.after(() => watcher.close());

  await writeConfig({ model: 'coordinator-v2', instructionsA: 'Shared A v2' });
  await waitFor(() => target.execution.coordinator.model === 'coordinator-v2' && target.projects[0]?.instructions === 'Shared A v2');
  assert.equal(target.projects[1]?.instructions, 'Shared B v1');
  assert.ok(reloadCount >= 1);
  assert.deepEqual(diagnostics, []);
});

test('loadConfig and watcher symmetrically resolve, validate, and hot-reload prompts.coordinator and prompts.worker', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-role-prompts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const coordFile = join(root, 'coord.md');
  const workerFileA = join(root, 'worker-a.md');
  const workerFileB = join(root, 'worker-b.md');
  const emptyFile = join(root, 'empty.md');
  await writeFile(coordFile, 'Custom coordinator role.');
  await writeFile(workerFileA, 'Custom worker role A.');
  await writeFile(workerFileB, 'Custom worker role B.');
  await writeFile(emptyFile, '  \n\t ');

  const writeConfig = (prompts?: { coordinator?: string; worker?: string }) => writeFile(configPath, JSON.stringify({
    execution,
    feishu: { userOpenId: 'owner' },
    ...(prompts ? { prompts } : {}),
  }));

  await writeConfig({ coordinator: './coord.md', worker: './worker-a.md' });
  const loaded = await loadConfig(configPath);
  assert.equal(loaded.prompts?.coordinator, coordFile);
  assert.equal(loaded.prompts?.worker, workerFileA);

  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, loaded, error => diagnostics.push(error));
  watcher.start(); t.after(() => watcher.close());

  await writeConfig({ coordinator: './coord.md', worker: './worker-b.md' });
  await waitFor(() => loaded.prompts?.worker === workerFileB);
  assert.equal(loaded.prompts?.coordinator, coordFile);

  // Reject empty or missing prompt files while preserving last valid paths
  await writeConfig({ coordinator: './coord.md', worker: './empty.md' });
  await waitFor(() => diagnostics.length === 1);
  assert.equal(loaded.prompts?.worker, workerFileB);

  await writeConfig({ coordinator: './missing.md', worker: './worker-b.md' });
  await waitFor(() => diagnostics.length === 2);
  assert.equal(loaded.prompts?.coordinator, coordFile);

  // Removing prompts reverts cleanly to undefined (built-in defaults)
  await writeConfig(undefined);
  await waitFor(() => loaded.prompts === undefined);
  assert.equal(diagnostics.length, 2);

  await writeConfig({ worker: './missing.md' });
  await assert.rejects(loadConfig(configPath));
});
