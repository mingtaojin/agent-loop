import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { ExecutionConfigWatcher, applyReloadableConfig, configSchema, loadConfig } from '../src/config.js';
import { DEFAULT_COORDINATOR_ROTATION, resolveCoordinatorRotation } from '../src/execution.js';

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
  const skillFile = join(root, 'skill.md');
  const promptA = join(root, 'coordinator-a.md');
  const promptB = join(root, 'coordinator-b.md');
  const emptyPrompt = join(root, 'coordinator-empty.md');
  await writeFile(skillFile, 'Skill guidance');
  await writeFile(promptA, 'Coordinator prompt A');
  await writeFile(promptB, 'Coordinator prompt B');
  await writeFile(emptyPrompt, '   \n ');

  const writeConfig = (options: {
    model?: string;
    engineering?: { skillPath?: string; coordinatorPromptPath?: string };
  }) => writeFile(configPath, JSON.stringify({
    execution: {
      ...execution,
      coordinator: { ...execution.coordinator, model: options.model ?? execution.coordinator.model },
    },
    feishu: { userOpenId: 'owner' },
    ...(options.engineering ? { engineering: options.engineering } : {}),
  }));

  await writeConfig({ engineering: { skillPath: './skill.md' } });
  const target = await loadConfig(configPath);
  assert.equal(target.engineering?.skillPath, skillFile);
  assert.equal(target.engineering?.coordinatorPromptPath, undefined);

  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, target, error => diagnostics.push(error));
  watcher.start(); t.after(() => watcher.close());

  await writeConfig({ engineering: { skillPath: './skill.md', coordinatorPromptPath: './coordinator-a.md' } });
  await waitFor(() => target.engineering?.coordinatorPromptPath === promptA);
  assert.equal(target.engineering?.skillPath, skillFile);

  await writeConfig({ model: 'coordinator-b', engineering: { skillPath: './skill.md', coordinatorPromptPath: './coordinator-b.md' } });
  await waitFor(() => target.engineering?.coordinatorPromptPath === promptB && target.execution.coordinator.model === 'coordinator-b');
  assert.equal(target.engineering?.skillPath, skillFile);

  await writeConfig({ model: 'coordinator-bad-missing', engineering: { skillPath: './skill.md', coordinatorPromptPath: './missing.md' } });
  await waitFor(() => diagnostics.length === 1);
  assert.equal(target.execution.coordinator.model, 'coordinator-b');
  assert.equal(target.engineering?.coordinatorPromptPath, promptB);

  await writeConfig({ model: 'coordinator-bad-empty', engineering: { skillPath: './skill.md', coordinatorPromptPath: './coordinator-empty.md' } });
  await waitFor(() => diagnostics.length === 2);
  assert.equal(target.execution.coordinator.model, 'coordinator-b');
  assert.equal(target.engineering?.coordinatorPromptPath, promptB);

  await writeConfig({ model: 'coordinator-b', engineering: { skillPath: './skill.md' } });
  await waitFor(() => target.engineering?.coordinatorPromptPath === undefined);
  assert.equal(target.engineering?.skillPath, skillFile);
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

test('execution.coordinatorRotation validates composite turn/tool/char thresholds, defaults cleanly, and hot-reloads', () => {
  const base = configSchema.parse({ execution, feishu: { userOpenId: 'owner' } });
  assert.equal(base.execution.coordinatorRotation, undefined);
  assert.deepEqual(resolveCoordinatorRotation(base.execution.coordinatorRotation), DEFAULT_COORDINATOR_ROTATION);

  const partial = configSchema.parse({
    execution: { ...execution, coordinatorRotation: { maxTurns: 18, maxToolCalls: null, maxContextTokens: 180_000 } },
    feishu: { userOpenId: 'owner' },
  });
  assert.deepEqual(resolveCoordinatorRotation(partial.execution.coordinatorRotation), {
    maxTurns: 18,
    maxToolCalls: null,
    maxChars: DEFAULT_COORDINATOR_ROTATION.maxChars,
    maxContextTokens: 180_000,
    maxCompactions: DEFAULT_COORDINATOR_ROTATION.maxCompactions,
  });

  applyReloadableConfig(base, partial);
  assert.deepEqual(resolveCoordinatorRotation(base.execution.coordinatorRotation), {
    maxTurns: 18,
    maxToolCalls: null,
    maxChars: DEFAULT_COORDINATOR_ROTATION.maxChars,
    maxContextTokens: 180_000,
    maxCompactions: DEFAULT_COORDINATOR_ROTATION.maxCompactions,
  });

  for (const bad of [
    { maxTurns: 0 },
    { maxTurns: -1 },
    { maxTurns: 1.5 },
    { maxToolCalls: 0 },
    { maxChars: -100 },
    { maxContextTokens: 0 },
    { maxCompactions: 0 },
    { maxCompactions: 101 },
    { maxTurns: 10, unknownField: 1 },
  ]) {
    assert.equal(
      configSchema.safeParse({ execution: { ...execution, coordinatorRotation: bad }, feishu: { userOpenId: 'owner' } }).success,
      false,
    );
  }
});
