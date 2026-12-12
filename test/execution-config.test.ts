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

test('loadConfig resolves per-project coordinatorPromptPath and rejects missing, blank, or non-file overlay paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-project-overlay-load-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const projectDir = join(root, 'project-a');
  const overlayDir = join(root, 'prompts');
  const overlayFile = join(overlayDir, 'project-a-overlay.md');
  await mkdir(projectDir, { recursive: true });
  await mkdir(overlayDir, { recursive: true });
  await writeFile(overlayFile, 'Project A scoped coordinator overlay.\n');

  const writeConfig = (coordinatorPromptPath?: string) => writeFile(configPath, JSON.stringify({
    execution,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj-a',
      name: 'Project A',
      directory: './project-a',
      repositories: [],
      ...(coordinatorPromptPath === undefined ? {} : { coordinatorPromptPath }),
    }],
  }));

  await writeConfig('./prompts/project-a-overlay.md');
  const loaded = await loadConfig(configPath);
  assert.equal(loaded.projects[0]?.coordinatorPromptPath, overlayFile);

  await writeConfig('   ');
  await assert.rejects(loadConfig(configPath));

  await writeConfig('./prompts/missing-overlay.md');
  await assert.rejects(loadConfig(configPath));

  await writeConfig('./prompts');
  await assert.rejects(loadConfig(configPath), /nonempty file/);

  await writeFile(overlayFile, '  \n\t ');
  await writeConfig('./prompts/project-a-overlay.md');
  await assert.rejects(loadConfig(configPath), /nonempty file/);
});

test('execution watcher hot-reloads per-project coordinator overlays with last-known-good per-project fault isolation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-project-overlay-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const configPath = join(root, 'config.json');
  const dirA = join(root, 'proj-a');
  const dirB = join(root, 'proj-b');
  const baseA = join(root, 'base-a.md');
  const overlayA1 = join(root, 'overlay-a1.md');
  const overlayA2 = join(root, 'overlay-a2.md');
  const overlayB1 = join(root, 'overlay-b1.md');
  const overlayB2 = join(root, 'overlay-b2.md');
  const emptyOverlay = join(root, 'overlay-empty.md');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await writeFile(baseA, 'GLOBAL_BASE_V1');
  await writeFile(overlayA1, 'OVERLAY_A_V1');
  await writeFile(overlayA2, 'OVERLAY_A_V2');
  await writeFile(overlayB1, 'OVERLAY_B_V1');
  await writeFile(overlayB2, 'OVERLAY_B_V2');
  await writeFile(emptyOverlay, '   \n  ');

  const writeConfig = (options: {
    model?: string;
    basePath?: string;
    overlayA?: string;
    overlayB?: string;
    instructionsA?: string;
  }) => writeFile(configPath, JSON.stringify({
    execution: {
      ...execution,
      coordinator: { ...execution.coordinator, model: options.model ?? execution.coordinator.model },
    },
    feishu: { userOpenId: 'owner' },
    ...(options.basePath ? { engineering: { coordinatorPromptPath: options.basePath } } : {}),
    projects: [
      {
        id: 'proj-a',
        name: 'Project A',
        directory: './proj-a',
        repositories: [],
        instructions: options.instructionsA ?? 'Shared A v1',
        ...(options.overlayA ? { coordinatorPromptPath: options.overlayA } : {}),
      },
      {
        id: 'proj-b',
        name: 'Project B',
        directory: './proj-b',
        repositories: [],
        instructions: 'Shared B v1',
        ...(options.overlayB ? { coordinatorPromptPath: options.overlayB } : {}),
      },
    ],
  }));

  await writeConfig({ basePath: './base-a.md', overlayA: './overlay-a1.md', overlayB: './overlay-b1.md' });
  const target = await loadConfig(configPath);
  assert.equal(target.projects[0]?.coordinatorPromptPath, overlayA1);
  assert.equal(target.projects[1]?.coordinatorPromptPath, overlayB1);

  const diagnostics: unknown[] = [];
  let reloadCount = 0;
  const watcher = new ExecutionConfigWatcher(
    configPath,
    target,
    error => diagnostics.push(error),
    () => { reloadCount += 1; },
  );
  watcher.start(); t.after(() => watcher.close());

  // Break Project A overlay while legitimately updating Project B overlay and global model:
  // Project A keeps LKG (overlayA1), while Project B and global config apply cleanly.
  await writeConfig({
    model: 'coordinator-v2',
    basePath: './base-a.md',
    overlayA: './missing-overlay-a.md',
    overlayB: './overlay-b2.md',
    instructionsA: 'Shared A v2',
  });
  await waitFor(() => target.projects[1]?.coordinatorPromptPath === overlayB2
    && target.execution.coordinator.model === 'coordinator-v2'
    && diagnostics.length >= 1);
  assert.equal(target.projects[0]?.coordinatorPromptPath, overlayA1);
  assert.equal(target.projects[0]?.instructions, 'Shared A v2');
  assert.match(String(diagnostics.at(-1)), /proj-a/);
  assert.ok(reloadCount >= 1);

  // Break global base while updating Project A overlay to valid overlayA2:
  // Global keeps LKG (baseA, coordinator-v2), while Project A overlay updates independently.
  const diagBeforeGlobalFault = diagnostics.length;
  await writeConfig({
    model: 'coordinator-bad-global',
    basePath: './missing-base.md',
    overlayA: './overlay-a2.md',
    overlayB: './overlay-b2.md',
  });
  await waitFor(() => target.projects[0]?.coordinatorPromptPath === overlayA2
    && diagnostics.length > diagBeforeGlobalFault);
  assert.equal(target.engineering?.coordinatorPromptPath, baseA);
  assert.equal(target.execution.coordinator.model, 'coordinator-v2');

  // Empty overlay file on Project B is isolated while Project A explicitly unmounts its overlay.
  const diagBeforeEmptyB = diagnostics.length;
  await writeConfig({
    model: 'coordinator-v2',
    basePath: './base-a.md',
    overlayA: undefined,
    overlayB: './overlay-empty.md',
  });
  await waitFor(() => target.projects[0]?.coordinatorPromptPath === undefined
    && diagnostics.length > diagBeforeEmptyB);
  assert.equal('coordinatorPromptPath' in target.projects[0]!, false);
  assert.equal(target.projects[1]?.coordinatorPromptPath, overlayB2);
  assert.match(String(diagnostics.at(-1)), /proj-b/);
});
