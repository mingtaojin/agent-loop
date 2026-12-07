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

test('loadConfig resolves engineering.coordinatorPromptPath and rejects missing, blank, or non-file paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-coordinator-prompt-load-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const promptFile = join(root, 'prompts', 'custom.md');
  await mkdir(join(root, 'prompts'), { recursive: true });
  await writeFile(promptFile, 'Custom coordinator guidance.\n');

  const writeConfig = (coordinatorPromptPath: string | undefined) => writeFile(configPath, JSON.stringify({
    execution,
    feishu: { userOpenId: 'owner' },
    ...(coordinatorPromptPath === undefined ? {} : { engineering: { coordinatorPromptPath } }),
  }));

  await writeConfig('./prompts/custom.md');
  const loaded = await loadConfig(configPath);
  assert.equal(loaded.engineering?.coordinatorPromptPath, promptFile);

  await writeConfig('   ');
  await assert.rejects(loadConfig(configPath));

  await writeConfig('./prompts/missing.md');
  await assert.rejects(loadConfig(configPath));

  await writeConfig('./prompts');
  await assert.rejects(loadConfig(configPath), /nonempty file/);

  await writeFile(promptFile, '  \n\t  ');
  await writeConfig('./prompts/custom.md');
  await assert.rejects(loadConfig(configPath), /nonempty file/);
});

test('execution watcher hot-reloads engineering.coordinatorPromptPath while preserving unrelated fields and rejecting invalid edits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-coordinator-prompt-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const projectsDir = join(root, 'projects');
  const promptA = join(root, 'coordinator-a.md');
  const promptB = join(root, 'coordinator-b.md');
  const emptyPrompt = join(root, 'coordinator-empty.md');
  await mkdir(projectsDir, { recursive: true });
  await writeFile(promptA, 'Coordinator prompt A');
  await writeFile(promptB, 'Coordinator prompt B');
  await writeFile(emptyPrompt, '   \n ');

  const writeConfig = (options: {
    model?: string;
    engineering?: { projectRoot?: string; coordinatorPromptPath?: string };
  }) => writeFile(configPath, JSON.stringify({
    execution: {
      ...execution,
      coordinator: { ...execution.coordinator, model: options.model ?? execution.coordinator.model },
    },
    feishu: { userOpenId: 'owner' },
    ...(options.engineering ? { engineering: options.engineering } : {}),
  }));

  await writeConfig({ engineering: { projectRoot: './projects' } });
  const target = await loadConfig(configPath);
  assert.equal(target.engineering?.projectRoot, projectsDir);
  assert.equal(target.engineering?.coordinatorPromptPath, undefined);

  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, target, error => diagnostics.push(error));
  watcher.start(); t.after(() => watcher.close());

  await writeConfig({ engineering: { projectRoot: './projects', coordinatorPromptPath: './coordinator-a.md' } });
  await waitFor(() => target.engineering?.coordinatorPromptPath === promptA);
  assert.equal(target.engineering?.projectRoot, projectsDir);

  await writeConfig({ model: 'coordinator-b', engineering: { projectRoot: './projects', coordinatorPromptPath: './coordinator-b.md' } });
  await waitFor(() => target.engineering?.coordinatorPromptPath === promptB && target.execution.coordinator.model === 'coordinator-b');
  assert.equal(target.engineering?.projectRoot, projectsDir);

  await writeConfig({ model: 'coordinator-bad-missing', engineering: { projectRoot: './projects', coordinatorPromptPath: './missing.md' } });
  await waitFor(() => diagnostics.length === 1);
  assert.equal(target.execution.coordinator.model, 'coordinator-b');
  assert.equal(target.engineering?.coordinatorPromptPath, promptB);

  await writeConfig({ model: 'coordinator-bad-empty', engineering: { projectRoot: './projects', coordinatorPromptPath: './coordinator-empty.md' } });
  await waitFor(() => diagnostics.length === 2);
  assert.equal(target.execution.coordinator.model, 'coordinator-b');
  assert.equal(target.engineering?.coordinatorPromptPath, promptB);

  await writeConfig({ model: 'coordinator-b', engineering: { projectRoot: './projects' } });
  await waitFor(() => target.engineering?.coordinatorPromptPath === undefined);
  assert.equal(target.engineering?.projectRoot, projectsDir);
  assert.equal('coordinatorPromptPath' in (target.engineering ?? {}), false);

  const minimalPath = join(root, 'minimal-config.json');
  await writeFile(minimalPath, JSON.stringify({ execution, feishu: { userOpenId: 'owner' }, engineering: { coordinatorPromptPath: './coordinator-a.md' } }));
  const minimalTarget = await loadConfig(minimalPath);
  assert.equal(minimalTarget.engineering?.coordinatorPromptPath, promptA);
  const minimalWatcher = new ExecutionConfigWatcher(minimalPath, minimalTarget, error => diagnostics.push(error));
  minimalWatcher.start(); t.after(() => minimalWatcher.close());
  await writeFile(minimalPath, JSON.stringify({ execution, feishu: { userOpenId: 'owner' } }));
  await waitFor(() => minimalTarget.engineering === undefined);
  assert.equal(diagnostics.length, 2);
});
