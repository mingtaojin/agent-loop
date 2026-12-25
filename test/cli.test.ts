import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, mkdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ControlPlaneStore } from '../src/storage/index.js';

const execute = promisify(execFile);
const cli = resolve('node_modules/tsx/dist/cli.mjs');
const entry = resolve('src/cli.ts');
const execution = { coordinator: { backend: 'codex', model: 'test-coordinator', reasoningEffort: 'high' }, worker: { backend: 'codex', model: 'test-worker', reasoningEffort: 'xhigh' }, backends: { codex: { executable: 'unavailable-codex-must-not-run', approvalPolicy: 'on-request', sandbox: 'workspace-write', requestTimeoutMs: 30_000 } } };

test('doctor reports configured project directories without requiring local repository mappings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-doctor-projects-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, 'projects', 'multi-repo');
  await mkdir(join(projectDir, 'nested'), { recursive: true });
  await writeFile(join(root, 'fixture.env'), '');
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    execution,
    projects: [{ id: 'multi-repo', name: 'Multi Repo', directory: './projects/multi-repo', repositories: [{ name: 'explicit/issues', criteria: {} }] }],
    github: { tokenEnv: 'FIXTURE_DOCTOR_TOKEN' },
    feishu: { userOpenId: 'owner', appIdEnv: 'FIXTURE_DOCTOR_APP', appSecretEnv: 'FIXTURE_DOCTOR_SECRET' },
  }));
  const env = { ...process.env, FIXTURE_DOCTOR_TOKEN: 'fixture', FIXTURE_DOCTOR_APP: 'fixture', FIXTURE_DOCTOR_SECRET: 'fixture' };
  const run = () => execute(process.execPath, [cli, entry, 'doctor', '--config', configPath, '--env-file', join(root, 'fixture.env')], { cwd: root, env });
  const output = JSON.parse((await run()).stdout);
  assert.equal(output.ready, true);
  assert.equal(output.coordinatorPromptPath, null);
  assert.deepEqual(output.execution, { coordinator: execution.coordinator, worker: [execution.worker] });
  assert.deepEqual(output.projects, [{
    id: 'multi-repo', name: 'Multi Repo', directory: projectDir, repositories: ['explicit/issues'], exists: true,
  }]);
  await rm(join(root, 'projects'), { recursive: true });
  await assert.rejects(run(), error => {
    assert.ok(error instanceof Error && 'stdout' in error && typeof error.stdout === 'string');
    const failed = JSON.parse(error.stdout);
    assert.equal(failed.ready, false);
    assert.equal(failed.projects[0].exists, false);
    return true;
  });
});

test('doctor reports resolved coordinatorPromptPath and rejects missing or empty configured prompt files', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-doctor-coord-prompt-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const promptFile = join(root, 'prompts', 'coordinator.md');
  await mkdir(join(root, 'prompts'), { recursive: true });
  await writeFile(promptFile, 'Custom coordinator instructions.');
  await writeFile(join(root, 'fixture.env'), '');
  const configPath = join(root, 'config.json');
  const writeConfig = (coordinatorPromptPath?: string) => writeFile(configPath, JSON.stringify({
    execution,
    ...(coordinatorPromptPath ? { engineering: { coordinatorPromptPath } } : {}),
    feishu: { userOpenId: 'owner', appIdEnv: 'FIXTURE_DOCTOR_APP', appSecretEnv: 'FIXTURE_DOCTOR_SECRET' },
  }));
  const env = { ...process.env, FIXTURE_DOCTOR_APP: 'fixture', FIXTURE_DOCTOR_SECRET: 'fixture' };
  const run = () => execute(process.execPath, [cli, entry, 'doctor', '--config', configPath, '--env-file', join(root, 'fixture.env')], { cwd: root, env });

  await writeConfig(undefined);
  const unset = JSON.parse((await run()).stdout);
  assert.equal(unset.ready, true);
  assert.equal(unset.coordinatorPromptPath, null);

  await writeConfig('./prompts/coordinator.md');
  const configured = JSON.parse((await run()).stdout);
  assert.equal(configured.ready, true);
  assert.equal(configured.coordinatorPromptPath, promptFile);

  await writeFile(promptFile, '  \n ');
  await assert.rejects(run(), error => {
    assert.ok(error instanceof Error && 'stderr' in error && typeof error.stderr === 'string');
    assert.match(error.stderr, /nonempty file/);
    return true;
  });

  await writeConfig('./prompts/missing.md');
  await assert.rejects(run(), error => {
    assert.ok(error instanceof Error && 'stderr' in error && typeof error.stderr === 'string');
    assert.match(error.stderr, /ENOENT/);
    return true;
  });
});

test('doctor and status expose per-coordinator effective prompt sources, hashes, drift state, and isolated overlay errors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-cli-prompt-diag-'));
  const canonicalRoot = await realpath(root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const dirA = join(canonicalRoot, 'proj-a');
  const dirB = join(canonicalRoot, 'proj-b');
  const promptsDir = join(canonicalRoot, 'prompts');
  const basePath = join(promptsDir, 'base.md');
  const overlayAPath = join(promptsDir, 'overlay-a.md');
  await mkdir(dirA, { recursive: true });
  await mkdir(dirB, { recursive: true });
  await mkdir(promptsDir, { recursive: true });
  await writeFile(basePath, 'DIAG_GLOBAL_BASE_V1');
  await writeFile(overlayAPath, 'DIAG_OVERLAY_A_V1');
  await writeFile(join(canonicalRoot, 'fixture.env'), '');

  const configPath = join(canonicalRoot, 'config.json');
  await writeFile(configPath, JSON.stringify({
    execution,
    dataDir: './data',
    engineering: { coordinatorPromptPath: './prompts/base.md' },
    projects: [
      { id: 'proj-a', name: 'Project A', directory: './proj-a', repositories: [], instructions: 'Shared A', coordinatorPromptPath: './prompts/overlay-a.md' },
      { id: 'proj-b', name: 'Project B', directory: './proj-b', repositories: [], instructions: 'Shared B' },
    ],
    feishu: { userOpenId: 'owner', appIdEnv: 'FIXTURE_DOCTOR_APP', appSecretEnv: 'FIXTURE_DOCTOR_SECRET' },
  }));

  const env = { ...process.env, FIXTURE_DOCTOR_APP: 'fixture', FIXTURE_DOCTOR_SECRET: 'fixture' };
  const runCli = (cmd: 'doctor' | 'status') => execute(
    process.execPath,
    [cli, entry, cmd, '--config', configPath, '--env-file', join(canonicalRoot, 'fixture.env')],
    { cwd: canonicalRoot, env },
  );

  // 1. doctor exposes base + per-project coordinator sources and role prompt hashes before DB exists
  const docOut = JSON.parse((await runCli('doctor')).stdout);
  assert.equal(docOut.ready, true);
  assert.equal(docOut.coordinatorPrompt.mode, 'append');
  assert.deepEqual(docOut.coordinatorPrompt.layerOrder, [
    'tool_definitions',
    'global_base',
    'project_overlay',
    'project_shared_context_and_runtime_environment',
  ]);
  assert.equal(docOut.coordinatorPrompt.base.kind, 'configured');
  assert.equal(docOut.coordinatorPrompt.base.path, basePath);
  assert.match(docOut.coordinatorPrompt.base.sha256, /^[a-f0-9]{64}$/);
  assert.equal(docOut.coordinators.length, 2);

  const docA = docOut.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-a');
  const docB = docOut.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-b');
  assert.ok(docA && docB);
  assert.equal(docA.sources.base.path, basePath);
  assert.equal(docA.sources.overlay.path, overlayAPath);
  assert.equal(docB.sources.overlay, null);
  assert.notEqual(docA.effectiveRolePromptHash, docB.effectiveRolePromptHash);
  assert.deepEqual(docA.errors, []);
  assert.deepEqual(docB.errors, []);

  // 2. Seed persisted coordinators and verify status computes exact effectiveInstructionsHash and pendingRefresh
  const store = new ControlPlaneStore(join(canonicalRoot, 'data'));
  const coordAId = 'coord-a';
  const coordBId = 'coord-b';
  try {
    store.projects.ensureProjectRow({ id: 'proj-a', name: 'Project A', directory: dirA, repositories: [], instructions: 'Shared A' });
    store.projects.ensureProjectRow({ id: 'proj-b', name: 'Project B', directory: dirB, repositories: [], instructions: 'Shared B' });
    store.actors.createCoordinator({
      id: coordAId, projectId: 'proj-a', sourceId: 'project:proj-a:coordinator',
      prompt: 'Coordinate Project A.', contextDirectory: join(canonicalRoot, 'data', 'tasks', coordAId), skillPath: null,
    });
    store.actors.createCoordinator({
      id: coordBId, projectId: 'proj-b', sourceId: 'project:proj-b:coordinator',
      prompt: 'Coordinate Project B.', contextDirectory: join(canonicalRoot, 'data', 'tasks', coordBId), skillPath: null,
    });
  } finally {
    store.close();
  }

  const statusBefore = JSON.parse((await runCli('status')).stdout);
  const statusA1 = statusBefore.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-a');
  const statusB1 = statusBefore.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-b');
  assert.equal(statusA1.coordinatorTaskId, coordAId);
  assert.equal(statusB1.coordinatorTaskId, coordBId);
  assert.match(statusA1.effectiveInstructionsHash, /^[a-f0-9]{64}$/);
  assert.match(statusB1.effectiveInstructionsHash, /^[a-f0-9]{64}$/);
  assert.equal(statusA1.deliveredInstructionsHash, null);
  assert.equal(statusA1.pendingRefresh, true);

  // Mark both delivered hashes equal to current effective hashes
  const storeMark = new ControlPlaneStore(join(canonicalRoot, 'data'));
  try {
    storeMark.actors.setDeliveredInstructionsHash(coordAId, statusA1.effectiveInstructionsHash);
    storeMark.actors.setDeliveredInstructionsHash(coordBId, statusB1.effectiveInstructionsHash);
  } finally {
    storeMark.close();
  }

  const statusSynced = JSON.parse((await runCli('status')).stdout);
  assert.equal(statusSynced.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-a').pendingRefresh, false);
  assert.equal(statusSynced.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-b').pendingRefresh, false);

  // Edit proj-a overlay only: only proj-a reports pendingRefresh=true
  await writeFile(overlayAPath, 'DIAG_OVERLAY_A_V2');
  const statusDrifted = JSON.parse((await runCli('status')).stdout);
  const driftedA = statusDrifted.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-a');
  const driftedB = statusDrifted.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-b');
  assert.equal(driftedA.pendingRefresh, true);
  assert.notEqual(driftedA.effectiveInstructionsHash, statusA1.effectiveInstructionsHash);
  assert.equal(driftedB.pendingRefresh, false);
  assert.equal(driftedB.effectiveInstructionsHash, statusB1.effectiveInstructionsHash);

  // Corrupt proj-a overlay file: status still succeeds and isolates the diagnostic error to proj-a
  await writeFile(overlayAPath, '   \n  ');
  const statusBroken = JSON.parse((await runCli('status')).stdout);
  const brokenA = statusBroken.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-a');
  const healthyB = statusBroken.coordinators.find((item: { projectId: string }) => item.projectId === 'proj-b');
  assert.equal(brokenA.sources.overlay, null);
  assert.ok(brokenA.errors.some((message: string) => message.includes('nonempty file')));
  assert.deepEqual(healthyB.errors, []);
  assert.equal(healthyB.pendingRefresh, false);
});

for (const scenario of [
  { name: 'default Bug scope', taskTypes: undefined, expectedNumbers: [], classification: 'feature' },
  { name: 'enabled Feature scope', taskTypes: ['feature'], expectedNumbers: [1, 2], classification: 'feature' },
  { name: 'enabled custom type', taskTypes: ['refactor'], expectedNumbers: [1, 2], classification: 'refactor' },
  { name: 'disabled custom type', taskTypes: ['bug'], expectedNumbers: [], classification: 'refactor' },
]) test(`CLI collection preserves ${scenario.name}, follows pages and starts no Feishu or Codex`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-cli-'));
  await mkdir(join(root, 'repository'));
  await writeFile(join(root, 'SKILL.md'), '# Skill');
  const requests: string[] = [];
  let apiUrl = '';
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    assert.equal(request.headers.authorization, 'Bearer test-token');
    response.setHeader('content-type', 'application/json');
    if (request.url?.endsWith('/comments?per_page=100')) { response.end('[]'); return; }
    const secondPage = request.url === '/repos/example/project/issues?page=2';
    if (!secondPage) response.setHeader('link', `<${apiUrl}/repos/example/project/issues?page=2>; rel="next"`);
    const number = /issues\/2$/.test(request.url ?? '') || secondPage ? 2 : 1;
    const value = { node_id: `I_FEATURE_${number}`, number, html_url: `https://github.com/example/project/issues/${number}`, title: 'A feature', body: 'A request', state: 'open', assignees: [{ login: 'owner' }], labels: [{ name: scenario.classification }], type: secondPage ? null : { name: scenario.classification }, updated_at: '2026-11-04T00:00:00Z' };
    response.end(JSON.stringify(/issues\/\d+$/.test(request.url ?? '') ? value : [value]));
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(async () => { await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())); await rm(root, { recursive: true, force: true }); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  apiUrl = `http://127.0.0.1:${address.port}`;
  await writeFile(join(root, 'config.json'), JSON.stringify({
    execution,
    dataDir: './data',
    projects: [{
      id: 'example', name: 'Example', directory: './repository',
      repositories: [{ name: 'example/project', criteria: { taskTypes: scenario.taskTypes, nativeTypes: { [scenario.classification]: scenario.classification }, typeLabels: { [scenario.classification]: scenario.classification } } }],
    }],
    engineering: { skillPath: './SKILL.md' },
    github: { tokenEnv: 'TEST_GITHUB_TOKEN', apiUrl },
    feishu: { appIdEnv: 'UNSET_FEISHU_APP_ID', appSecretEnv: 'UNSET_FEISHU_SECRET', userOpenId: 'REPLACE_WITH_YOUR_OPEN_ID' },
  }));
  const options = { cwd: root, env: { ...process.env, TEST_GITHUB_TOKEN: 'test-token' }, timeout: 15_000 };
  const collect = await execute(process.execPath, [cli, entry, 'collect', '--config', 'config.json'], options);
  assert.deepEqual(JSON.parse(collect.stdout), { collectedIssues: scenario.expectedNumbers.length, diagnostics: [] });
  assert.equal(requests.filter(url => !/issues\/\d+/.test(url)).length, 2);
  assert.equal(requests[1], '/repos/example/project/issues?page=2');
  const repeated = await execute(process.execPath, [cli, entry, 'collect', '--config', 'config.json'], options);
  assert.deepEqual(JSON.parse(repeated.stdout), { collectedIssues: scenario.expectedNumbers.length, diagnostics: [] });
  const store = new ControlPlaneStore(join(root, 'data'), { readOnly: true });
  const coordinator = store.actors.tasks().find(task => task.source.kind === 'coordinator');
  assert.ok(coordinator);
  const coordinatorInputs = store.mailbox.inputs(coordinator.id).filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  const reasons = store.projects.sources().map(record => record.reason);
  store.close();
  assert.equal(coordinatorInputs.length, scenario.expectedNumbers.length);
  if (scenario.expectedNumbers.length) assert.ok(reasons.every(reason => reason === 'project:example'));
  else assert.deepEqual(reasons, ['type_not_enabled', 'type_not_enabled']);
  const status = await execute(process.execPath, [cli, entry, 'status', '--config', 'config.json'], { ...options, env: { ...process.env } });
  const saved = JSON.parse(status.stdout);
  assert.equal(saved.diagnostics.length, 0);
  const savedCoordinator = saved.tasks.find((task: { id: string }) => task.id === coordinator.id);
  assert.ok(savedCoordinator);
  assert.equal(savedCoordinator.messages.length, scenario.expectedNumbers.length + 1);
});

async function listen(port = 0, host = '127.0.0.1') {
  const server = createServer();
  await new Promise<void>((done, reject) => { server.once('error', reject); server.listen(port, host, done); });
  const address = server.address(); assert.ok(address && typeof address !== 'string');
  return { port: address.port, close: () => new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())) };
}

async function waitFor(check: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 10_000;
  while (!await check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for CLI state');
    await delay(20);
  }
}

async function runFixture(t: TestContext, options: {
  port?: number; command?: string; startup?: 'ready' | 'fail' | 'slow'; closeFails?: boolean; signalWhileBinding?: boolean;
} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-cli-manual-'));
  if (!options.port) {
    const reservation = await listen(); options.port = reservation.port; await reservation.close();
  }
  await writeFile(join(root, 'config.json'), JSON.stringify({
    execution,
    dataDir: './data', github: { tokenEnv: 'UNSET_MANUAL_ONLY_GITHUB' },
    dashboard: { port: options.port }, executionPollMs: 50,
    feishu: { appIdEnv: 'FIXTURE_FEISHU_APP', appSecretEnv: 'FIXTURE_FEISHU_SECRET', userOpenId: 'ou_fixture' },
  }));
  const sdk = `
    import { existsSync, writeFileSync } from 'node:fs';
    export const Domain = { Feishu: 'fixture' };
    export const LoggerLevel = { error: 0 };
    export const defaultHttpInstance = { request() { throw new Error('Unexpected network call'); } };
    export class Client { constructor() { throw new Error('No task should call Feishu HTTP'); } }
    export class EventDispatcher { register(handlers) { if (!handlers['im.message.receive_v1']) throw new Error('No receiver'); return this; } }
    export class WSClient {
      constructor(options) { this.options = options; }
      async start() {
        writeFileSync('feishu-started', 'yes');
        ${options.startup === 'fail' ? "throw new Error('Fixture Feishu startup failed');" : ''}
        ${options.startup === 'slow' ? "while (!existsSync('finish-startup')) await new Promise(resolve => setTimeout(resolve, 10));" : ''}
        this.options.onReady();
      }
      close() { ${options.closeFails ? "throw new Error('Fixture Feishu cleanup failed');" : ''} }
    }
  `;
  const hook = join(root, 'sdk-hook.mjs');
  await writeFile(hook, `import { registerHooks } from 'node:module';
    import http from 'node:http'; import https from 'node:https';
    http.request = https.request = () => { throw new Error('External network forbidden in fixture'); };
    ${options.signalWhileBinding ? `
      const listen = http.Server.prototype.listen;
      http.Server.prototype.listen = function(...args) {
        const ready = args.pop();
        return listen.call(this, ...args, () => {
          process.kill(process.pid, 'SIGTERM');
          setTimeout(ready, 100);
        });
      };
    ` : ''}
    registerHooks({ resolve(specifier, context, nextResolve) {
      if (specifier === '@larksuiteoapi/node-sdk') return { url: ${JSON.stringify(`data:text/javascript,${encodeURIComponent(sdk)}`)}, shortCircuit: true };
      return nextResolve(specifier, context);
    } });`);
  const env: NodeJS.ProcessEnv = { ...process.env, FIXTURE_FEISHU_APP: 'fixture-app', FIXTURE_FEISHU_SECRET: 'fixture-secret' };
  delete env.UNSET_MANUAL_ONLY_GITHUB;
  const child = spawn(process.execPath, ['--import', resolve('node_modules/tsx/dist/loader.mjs'), '--import', hook, entry, options.command ?? 'run', '--config', 'config.json'], { cwd: root, env, timeout: 20_000, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((done, reject) => {
    child.once('error', reject); child.once('close', (code, signal) => done({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited; await rm(root, { recursive: true, force: true });
  });
  return { root, child, exited, url: `http://127.0.0.1:${options.port}`, port: options.port,
    stdout: () => stdout, stderr: () => stderr };
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) test(`actual CLI run serves dashboard and releases runtime resources on ${signal}`, async t => {
  const fixture = await runFixture(t);
  await waitFor(() => {
    assert.equal(fixture.child.exitCode, null, fixture.stderr());
    return fixture.stdout().trimEnd().endsWith('}');
  });
  const started = JSON.parse(fixture.stdout());
  assert.equal(started.event, 'started'); assert.equal(started.dataDir, join(await realpath(fixture.root), 'data')); assert.equal(started.tasks, 0);
  assert.equal(started.dashboard.url, fixture.url); assert.equal(started.dashboard.listenAddress, `0.0.0.0:${fixture.port}`);
  assert.ok(Array.isArray(started.dashboard.networkUrls));
  const page = await fetch(fixture.url);
  assert.equal(page.status, 200); assert.match(await page.text(), /监督控制与决策分诊工作台/);
  const snapshot = await (await fetch(fixture.url + '/api/snapshot')).json();
  assert.equal(snapshot.runtime.pid, fixture.child.pid); assert.equal(snapshot.runtime.status, 'running');
  assert.deepEqual(snapshot.tasks, []);
  await waitFor(async () => (await (await fetch(fixture.url + '/api/snapshot')).json()).runtime.lastSeenAt > snapshot.runtime.lastSeenAt);
  assert.throws(() => new ControlPlaneStore(join(fixture.root, 'data')), /已有 Agent Loop/);
  fixture.child.kill(signal);
  assert.deepEqual(await fixture.exited, { code: 0, signal: null });
  assert.equal(fixture.stderr(), '');
  const rebound = await listen(fixture.port); await rebound.close();
  const store = new ControlPlaneStore(join(fixture.root, 'data'));
  try {
    assert.equal(store.actors.tasks().length, 0); assert.deepEqual(store.diagnostics(), []);
    const heartbeat = store.heartbeat();
    assert.ok(heartbeat);
    assert.equal(heartbeat.pid, fixture.child.pid); assert.equal(heartbeat.status, 'stopped');
  } finally { store.close(); }
});

test('CLI run rejects an occupied dashboard port before starting Feishu and releases the writer lock', async t => {
  const occupied = await listen(0, '0.0.0.0'); t.after(() => occupied.close());
  const fixture = await runFixture(t, { port: occupied.port });
  assert.deepEqual(await fixture.exited, { code: 1, signal: null });
  assert.match(fixture.stderr(), /EADDRINUSE/); assert.equal(fixture.stdout(), '');
  await assert.rejects(access(join(fixture.root, 'feishu-started')));
  const store = new ControlPlaneStore(join(fixture.root, 'data')); store.close();
});

for (const closeFails of [false, true]) test(`CLI startup failure closes dashboard even when runtime cleanup ${closeFails ? 'fails' : 'succeeds'}`, async t => {
  const fixture = await runFixture(t, { startup: 'fail', closeFails });
  assert.deepEqual(await fixture.exited, { code: 1, signal: null });
  assert.match(fixture.stderr(), /Fixture Feishu startup failed/); assert.equal(fixture.stdout(), '');
  if (closeFails) assert.match(fixture.stderr(), /Fixture Feishu cleanup failed/);
  const rebound = await listen(fixture.port); await rebound.close();
  const store = new ControlPlaneStore(join(fixture.root, 'data')); store.close();
});

test('CLI repeated signals during runtime startup close both services without announcing started', async t => {
  const fixture = await runFixture(t, { startup: 'slow' });
  await waitFor(() => access(join(fixture.root, 'feishu-started')).then(() => true, () => false));
  await waitFor(() => fetch(fixture.url, { headers: { connection: 'close' } }).then(response => { void response.body?.cancel(); return response.status === 200; }, () => false));
  fixture.child.kill('SIGTERM');
  await waitFor(() => fetch(fixture.url, { headers: { connection: 'close' } }).then(response => { void response.body?.cancel(); return false; }, () => true));
  fixture.child.kill('SIGTERM');
  await writeFile(join(fixture.root, 'finish-startup'), 'yes');
  assert.deepEqual(await fixture.exited, { code: 0, signal: null });
  assert.equal(fixture.stdout(), ''); assert.equal(fixture.stderr(), '');
  const rebound = await listen(fixture.port); await rebound.close();
  const store = new ControlPlaneStore(join(fixture.root, 'data'));
  try { assert.equal(store.heartbeat()?.status, 'stopped'); }
  finally { store.close(); }
});

test('CLI signal while dashboard binding is pending still closes it and skips runtime startup', async t => {
  const fixture = await runFixture(t, { signalWhileBinding: true });
  assert.deepEqual(await fixture.exited, { code: 0, signal: null });
  assert.equal(fixture.stdout(), ''); assert.equal(fixture.stderr(), '');
  await assert.rejects(access(join(fixture.root, 'feishu-started')));
  const rebound = await listen(fixture.port); await rebound.close();
  const store = new ControlPlaneStore(join(fixture.root, 'data')); store.close();
});

test('CLI help and accepted commands remove standalone dashboard', async () => {
  const help = await execute(process.execPath, [cli, entry, '--help']);
  assert.doesNotMatch(help.stdout, /npm start -- dashboard/);
  await assert.rejects(execute(process.execPath, [cli, entry, 'dashboard']), error => {
    assert.ok(error instanceof Error && 'stderr' in error && typeof error.stderr === 'string');
    assert.match(error.stderr, /未知命令 dashboard/); return true;
  });
});

for (const command of ['doctor', 'collect', 'status']) test(`CLI ${command} does not bind dashboard or start Feishu`, async t => {
  const occupied = await listen(); t.after(() => occupied.close());
  const fixture = await runFixture(t, { command, port: occupied.port });
  assert.deepEqual(await fixture.exited, { code: 0, signal: null });
  assert.equal(fixture.stderr(), ''); assert.ok(JSON.parse(fixture.stdout()));
  await assert.rejects(access(join(fixture.root, 'feishu-started')));
});
