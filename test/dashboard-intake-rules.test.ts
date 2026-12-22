import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { ExecutionConfigWatcher, loadConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { createIntakeRulesController } from '../src/dashboard/intake-rules.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { startDashboard } from '../src/dashboard/server.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { testExecution } from './test-config.js';

async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for condition');
}

function extractLocalCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag on loopback GET /');
  return match[1];
}

test('ExecutionConfigWatcher hot-reloads project intake repositories while preserving directory identity', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-intake-watch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  const writeCfg = (taskTypes: string[] | null, assigneesAny: string[]) => writeFile(configPath, JSON.stringify({
    dataDir: './data',
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'Demo Project',
      directory: './workspace',
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], assigneesAny, taskTypes, labelsNone: ['in-progress'] },
      }],
    }],
  }, null, 2));

  await writeCfg(['bug'], ['alice']);
  const target = await loadConfig(configPath);
  const errors: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, target, err => errors.push(err));
  watcher.start();
  t.after(() => watcher.close());

  await writeCfg(['bug', 'feature'], ['alice', 'bob']);
  await waitFor(() =>
    target.projects[0]?.repositories[0]?.criteria.taskTypes?.includes('feature') === true
    && target.projects[0]?.repositories[0]?.criteria.assigneesAny.includes('bob') === true,
  );
  assert.equal(errors.length, 0);
  assert.equal(target.projects[0]?.directory, projectDir);
});

test('dashboard intake rules supports local preview, atomic config persistence, hot reload and immediate collection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-intake-api-'));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  const initialRaw = {
    dataDir: './data',
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    pollIntervalMs: 30_000,
    projects: [{
      id: 'proj',
      name: 'OpenTest 项目协调者',
      directory: './workspace',
      instructions: 'KEEP_MY_CUSTOM_INSTRUCTIONS',
      repositories: [{
        name: 'example/project',
        criteria: {
          states: ['open'],
          assigneesAny: ['alice'],
          taskTypes: ['bug'],
          labelsAll: [],
          labelsAny: [],
          labelsNone: ['needs-qa', 'in-progress'],
          nativeTypes: { Bug: 'bug', Feature: 'feature' },
          typeLabels: { bug: 'bug', enhancement: 'feature' },
        },
      }],
    }],
  };
  await writeFile(configPath, JSON.stringify(initialRaw, null, 2) + '\n', 'utf8');

  const config = await loadConfig(configPath);
  const github = new GitHubFake();
  github.sources = [
    issue(101, { title: 'Existing bug for alice', assignees: ['alice'], nativeType: 'Bug', labels: ['bug'] }),
    issue(102, { title: 'Feature for alice', assignees: ['alice'], nativeType: 'Feature', labels: ['enhancement'] }),
    issue(103, { title: 'Bug for bob', assignees: ['bob'], nativeType: 'Bug', labels: ['bug', 'needs-qa'] }),
    issue(104, { title: 'PR should skip', assignees: ['alice'], isPullRequest: true, nativeType: 'Bug' }),
  ];

  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  let savedCollectRuns = 0;
  let lastCollectPromise: Promise<void> = Promise.resolve();
  const dashboard = await startDashboard({
    execution: loop.execution,
    dataDir: config.dataDir,
    host: '127.0.0.1',
    port: 0,
    intakeRules: createIntakeRulesController({
      config,
      configPath,
      hasGitHubToken: true,
      onSaved: () => {
        savedCollectRuns++;
        lastCollectPromise = loop.collect();
      },
    }),
  });
  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  // Initial collect: only #101 matches
  await loop.collect();
  assert.deepEqual(loop.store.projects.project('proj')?.issues.map(item => item.number), [101]);

  // 1. Snapshot advertises intakeRulesConfigured and loopback GET / provides local CSRF token
  const homeHtml = await (await fetch(dashboard.url + '/')).text();
  const csrfToken = extractLocalCsrfToken(homeHtml);
  const snap = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snap.intakeRulesConfigured, true);

  // 2. GET /api/intake-rules returns editable state, suggestions & current preview
  const rulesRes = await fetch(dashboard.url + '/api/intake-rules');
  assert.equal(rulesRes.status, 200);
  const rulesData = await rulesRes.json();
  assert.equal(rulesData.configured, true);
  assert.equal(rulesData.editable, true);
  assert.equal(rulesData.projects.length, 1);
  assert.ok(rulesData.projects[0].suggestions.assignees.includes('alice'));
  assert.ok(rulesData.projects[0].suggestions.assignees.includes('bob'));
  assert.ok(rulesData.projects[0].suggestions.labels.includes('enhancement'));
  assert.equal(rulesData.projects[0].preview.wouldNewlyMatchCount, 0);
  assert.equal(rulesData.projects[0].preview.alreadyTracked, 1);

  // 3. POST /api/intake-rules/preview requires CSRF token and predicts newly matched #102 when authorized
  const widenedRepos = [{
    name: 'example/project',
    criteria: {
      states: ['open'],
      assigneesAny: [],
      taskTypes: ['bug', 'feature'],
      labelsAll: [],
      labelsAny: [],
      labelsNone: ['needs-qa', 'in-progress'],
      nativeTypes: { Bug: 'bug', Feature: 'feature' },
      typeLabels: { bug: 'bug', enhancement: 'feature' },
    },
  }];
  const unauthPreviewRes = await fetch(dashboard.url + '/api/intake-rules/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'proj', repositories: widenedRepos }),
  });
  assert.equal(unauthPreviewRes.status, 403);

  const previewRes = await fetch(dashboard.url + '/api/intake-rules/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ projectId: 'proj', repositories: widenedRepos }),
  });
  assert.equal(previewRes.status, 200);
  const preview = await previewRes.json();
  assert.equal(preview.wouldNewlyMatchCount, 1);
  assert.equal(preview.wouldNewlyMatchSamples[0].number, 102);
  assert.ok(preview.warnings.some((msg: string) => msg.includes('未限定经办人或标签')));

  // 4. PUT /api/intake-rules persists cleanly, preserves relative paths/instructions, hot-reloads & collects #102
  const saveRepos = [{
    name: 'example/project',
    criteria: {
      states: ['open'],
      assigneesAny: ['alice'],
      taskTypes: ['bug', 'feature'],
      labelsAll: [],
      labelsAny: [],
      labelsNone: ['needs-qa', 'in-progress'],
      nativeTypes: { Bug: 'bug', Feature: 'feature' },
      typeLabels: { bug: 'bug', enhancement: 'feature' },
    },
  }];
  const saveRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ projectId: 'proj', repositories: saveRepos }),
  });
  assert.equal(saveRes.status, 200);
  const saved = await saveRes.json();
  assert.equal(saved.ok, true);
  assert.equal(saved.triggeredCollection, true);
  assert.equal(savedCollectRuns, 1);
  await lastCollectPromise;

  // Newly matched #102 is now tracked without service restart!
  assert.deepEqual(loop.store.projects.project('proj')?.issues.map(item => item.number).sort((a, b) => a - b), [101, 102]);
  assert.deepEqual(config.projects[0]?.repositories[0]?.criteria.taskTypes, ['bug', 'feature']);

  // On-disk config preserves original relative paths and unrelated fields
  const diskJson = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(diskJson.dataDir, './data');
  assert.equal(diskJson.projects[0].directory, './workspace');
  assert.equal(diskJson.projects[0].instructions, 'KEEP_MY_CUSTOM_INSTRUCTIONS');
  assert.deepEqual(diskJson.projects[0].repositories[0].criteria.taskTypes, ['bug', 'feature']);

  // 5. Validation errors reject invalid repo names and duplicate repos cleanly without corrupting disk file
  const badRepoRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      projectId: 'proj',
      repositories: [{ name: 'not-a-valid-repo', criteria: {} }],
    }),
  });
  assert.equal(badRepoRes.status, 400);

  const dupRepoRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      projectId: 'proj',
      repositories: [
        { name: 'example/project', criteria: {} },
        { name: 'Example/Project', criteria: {} },
      ],
    }),
  });
  assert.equal(dupRepoRes.status, 400);

  // 6. Cross-site write, missing/wrong token, and non-JSON content-type are rejected; unrelated POST still returns 405
  const csrfRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ projectId: 'proj', repositories: saveRepos }),
  });
  assert.equal(csrfRes.status, 403);

  const previewCsrfRes = await fetch(dashboard.url + '/api/intake-rules/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'sec-fetch-site': 'cross-site', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ projectId: 'proj', repositories: widenedRepos }),
  });
  assert.equal(previewCsrfRes.status, 403);

  const missingTokenPutRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ projectId: 'proj', repositories: saveRepos }),
  });
  assert.equal(missingTokenPutRes.status, 403);

  const wrongTypeRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'text/plain', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ projectId: 'proj', repositories: saveRepos }),
  });
  assert.equal(wrongTypeRes.status, 415);
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { method: 'POST' })).status, 405);
});

test('wildcard dashboard rejects remote LAN writes to intake rules while allowing local view', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-intake-lan-'));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');
  await writeFile(configPath, JSON.stringify({
    dataDir: './data',
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'LAN Guard Project',
      directory: './workspace',
      repositories: [{ name: 'example/project', criteria: { states: ['open'], taskTypes: ['bug'] } }],
    }],
  }, null, 2));
  const config = await loadConfig(configPath);
  const dashboard = await startDashboard({
    dataDir: config.dataDir,
    host: '0.0.0.0',
    port: 0,
    intakeRules: createIntakeRulesController({ config, configPath, hasGitHubToken: true }),
  });
  t.after(async () => {
    await dashboard.close();
    await rm(root, { recursive: true, force: true });
  });

  const localToken = extractLocalCsrfToken(await (await fetch(dashboard.url + '/')).text());
  const port = new URL(dashboard.url).port;
  const nonLoopbackIp = Object.values(networkInterfaces())
    .flatMap(items => items ?? [])
    .find(item => item.family === 'IPv4' && !item.internal)?.address;

  const sendWithHost = (method: string, path: string, hostHeader: string, body?: unknown) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const payload = body === undefined ? undefined : JSON.stringify(body);
      const req = httpRequest(
        dashboard.url + path,
        {
          method,
          headers: {
            host: hostHeader,
            ...(payload !== undefined ? { 'content-type': 'application/json', 'x-agentloop-token': localToken } : {}),
          },
        },
        res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      req.on('error', reject);
      if (payload !== undefined) req.write(payload);
      req.end();
    });

  // Always verify non-loopback Host header (0.0.0.0) rejects both preview and PUT and omits CSRF meta token
  const nonLoopbackHtml = await sendWithHost('GET', '/', `0.0.0.0:${port}`);
  assert.equal(nonLoopbackHtml.status, 200);
  assert.doesNotMatch(nonLoopbackHtml.body, /agent-loop-local-token/);
  const nonLoopbackRules = await sendWithHost('GET', '/api/intake-rules', `0.0.0.0:${port}`);
  assert.equal(nonLoopbackRules.status, 200);
  assert.equal(JSON.parse(nonLoopbackRules.body).editable, false);
  assert.equal((await sendWithHost('POST', '/api/intake-rules/preview', `0.0.0.0:${port}`, { projectId: 'proj', repositories: [] })).status, 403);
  assert.equal((await sendWithHost('PUT', '/api/intake-rules', `0.0.0.0:${port}`, { projectId: 'proj', repositories: [] })).status, 403);

  if (nonLoopbackIp) {
    const lanBase = `http://${nonLoopbackIp}:${port}`;
    const lanPage = await (await fetch(lanBase + '/')).text();
    assert.doesNotMatch(lanPage, /agent-loop-local-token/);
    const getRes = await fetch(lanBase + '/api/intake-rules');
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.configured, true);
    assert.equal(getBody.editable, false);
    assert.match(getBody.readonlyReason ?? '', /127\.0\.0\.1/);

    const previewRes = await fetch(lanBase + '/api/intake-rules/preview', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agentloop-token': localToken },
      body: JSON.stringify({ projectId: 'proj', repositories: [] }),
    });
    assert.equal(previewRes.status, 403);

    const putRes = await fetch(lanBase + '/api/intake-rules', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-agentloop-token': localToken },
      body: JSON.stringify({ projectId: 'proj', repositories: [] }),
    });
    assert.equal(putRes.status, 403);
  }
});

test('dashboard intake modal UI loads rules, previews newly matched issues, and saves updates via PUT', async () => {
  class DomElement {
    private _children: DomElement[] = [];
    private _text = '';
    className = '';
    value = '';
    hidden = false;
    disabled = false;
    open = false;
    type = '';
    href = '';
    target = '';
    rel = '';
    title = '';
    placeholder = '';
    scrollTop = 0;
    scrollHeight = 400;
    clientHeight = 200;
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    listeners = new Map<string, ((event?: unknown) => void)[]>();
    classList = {
      add: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(name); this.className = [...s].join(' '); },
      remove: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(name); this.className = [...s].join(' '); },
      toggle: (name: string, force?: boolean) => {
        const s = new Set(this.className.split(/\s+/).filter(Boolean));
        const next = force !== undefined ? force : !s.has(name);
        if (next) s.add(name); else s.delete(name);
        this.className = [...s].join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
    };
    constructor(readonly tagName = '') {}
    private flatten(children: DomElement[]): DomElement[] {
      const result: DomElement[] = [];
      for (const child of children) {
        if (child.tagName === 'fragment') {
          result.push(...child._children);
          child._children = [];
        } else {
          result.push(child);
        }
      }
      return result;
    }
    get childNodes(): MockNodeList<DomElement> { return new MockNodeList(this._children); }
    get textContent(): string { return this._children.length ? this._children.map(child => child.textContent).join('') : this._text; }
    set textContent(value: string) { this._text = String(value ?? ''); this._children = []; }
    get innerText(): string { return this._children.length ? this._children.map(child => child.innerText).join('\n') : this._text; }
    append(...children: DomElement[]) { this._children.push(...this.flatten(children)); }
    replaceChildren(...children: DomElement[]) { this._text = ''; this._children = this.flatten(children); }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    addEventListener(name: string, listener: (event?: unknown) => void) {
      const list = this.listeners.get(name) ?? [];
      list.push(listener);
      this.listeners.set(name, list);
    }
    dispatch(name: string, event?: unknown) {
      for (const listener of this.listeners.get(name) ?? []) listener(event);
    }
    descendants(): DomElement[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
  }

  const elements = new Map<string, DomElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new DomElement('div'); elements.set(id, el); }
    return el;
  };
  getEl('intake-modal-backdrop').hidden = true;
  getEl('intake-rules-btn').hidden = true;

  let savedPayload: unknown = null;
  let previewCalls = 0;

  const baseRepo = {
    name: 'crysound/OpenTest',
    criteria: {
      states: ['open'],
      assigneesAny: ['yangdekun2026'],
      taskTypes: ['bug'],
      labelsAll: [],
      labelsAny: [],
      labelsNone: ['needs-qa', 'qa-verified', 'in-progress'],
      nativeTypes: { Bug: 'bug', Feature: 'feature' },
      typeLabels: { bug: 'bug', enhancement: 'feature' },
    },
  };

  const context = createContext({
    document: {
      getElementById: getEl,
      createElement: (tag: string) => new DomElement(tag),
      createDocumentFragment: () => new DomElement('fragment'),
      querySelectorAll: () => new MockNodeList<DomElement>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout(fn: () => void) { fn(); return 1; }, clearTimeout() {}, innerWidth: 1440 },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            intakeRulesConfigured: true,
            tasks: [],
            projects: [{ id: 'opentest', name: 'OpenTest 项目协调者', directory: '/repo', coordinatorTaskId: 'coord', members: [], tasks: [] }],
            businessTasks: [],
            unassociatedWorkers: [],
            now: 1000,
            runtime: null,
            dataDir: '/data',
          }),
        };
      }
      if (url === '/api/intake-rules' && (!init || !init.method || init.method === 'GET')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            configured: true,
            editable: true,
            readonlyReason: null,
            pollIntervalMs: 30_000,
            hasGitHubToken: true,
            projects: [{
              id: 'opentest',
              name: 'OpenTest 项目协调者',
              repositories: [baseRepo],
              stats: { totalObserved: 10, trackedCount: 2, filteredCount: 8, pullRequestsSkipped: 1 },
              suggestions: { assignees: ['yangdekun2026', 'dev2'], labels: ['bug', 'enhancement', 'needs-qa'], nativeTypes: ['Bug', 'Feature'], repositories: ['crysound/OpenTest'] },
              preview: {
                projectId: 'opentest',
                totalObserved: 10,
                pullRequestsSkipped: 1,
                alreadyTracked: 2,
                totalMatchingCount: 2,
                wouldNewlyMatchCount: 0,
                wouldNewlyMatchSamples: [],
                filteredCount: 8,
                filteredReasons: { type_not_enabled: 3, state: 5 },
                warnings: [],
              },
            }],
          }),
        };
      }
      if (url === '/api/intake-rules/preview' && init?.method === 'POST') {
        previewCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            projectId: 'opentest',
            totalObserved: 10,
            pullRequestsSkipped: 1,
            alreadyTracked: 2,
            totalMatchingCount: 5,
            wouldNewlyMatchCount: 3,
            wouldNewlyMatchSamples: [
              { repository: 'crysound/OpenTest', number: 888, title: '支持自定义规则', url: 'https://github.com/crysound/OpenTest/issues/888', state: 'open', assignees: ['yangdekun2026'], labels: ['enhancement'], nativeType: 'Feature' },
            ],
            filteredCount: 5,
            filteredReasons: { state: 5 },
            warnings: [],
          }),
        };
      }
      if (url === '/api/intake-rules' && init?.method === 'PUT') {
        savedPayload = JSON.parse(init.body ?? '{}');
        const repos = (savedPayload as { repositories: unknown[] }).repositories;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            triggeredCollection: true,
            note: '接单规则已写入本地配置并热生效',
            project: {
              id: 'opentest',
              name: 'OpenTest 项目协调者',
              repositories: repos,
              stats: { totalObserved: 10, trackedCount: 2, filteredCount: 8, pullRequestsSkipped: 1 },
              suggestions: { assignees: ['yangdekun2026'], labels: ['bug', 'enhancement'], nativeTypes: ['Bug', 'Feature'], repositories: ['crysound/OpenTest'] },
              preview: {
                projectId: 'opentest',
                totalObserved: 10,
                pullRequestsSkipped: 1,
                alreadyTracked: 2,
                totalMatchingCount: 5,
                wouldNewlyMatchCount: 3,
                wouldNewlyMatchSamples: [],
                filteredCount: 5,
                filteredReasons: { state: 5 },
                warnings: [],
              },
            },
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  runInContext(dashboardScript, context);
  await delay(20);

  // Trigger button is visible with 1 repo count
  assert.equal(getEl('intake-rules-btn').hidden, false);
  assert.equal(getEl('intake-rules-badge').textContent, '1 仓');

  // Open modal
  getEl('intake-rules-btn').dispatch('click');
  await delay(20);
  assert.equal(getEl('intake-modal-backdrop').hidden, false);
  assert.equal(getEl('intake-save-btn').disabled, true);

  // Enable 'feature' type toggle pill (now displays downstream trust level badge alongside type name)
  const featureBtn = getEl('intake-repo-list')
    .descendants()
    .find(el => el.tagName === 'button' && el.dataset.taskType === 'feature');
  assert.ok(featureBtn, 'Expected feature toggle button');
  assert.match(featureBtn.textContent, /人工监督/);
  featureBtn.dispatch('click');
  await delay(20);

  assert.equal(previewCalls, 1);
  assert.match(getEl('intake-preview-body').innerText, /#888/);
  assert.match(getEl('intake-preview-body').innerText, /支持自定义规则/);
  assert.equal(getEl('intake-save-btn').disabled, false);

  // Ordinary narrow tweak (assignees bounded, <10 new matches, no closed state) saves in one click
  getEl('intake-save-btn').dispatch('click');
  await delay(20);

  assert.ok(savedPayload);
  const typed = savedPayload as { projectId: string; repositories: { criteria: { taskTypes: string[] } }[] };
  assert.equal(typed.projectId, 'opentest');
  assert.deepEqual(typed.repositories[0]?.criteria.taskTypes, ['bug', 'feature']);
  assert.equal(getEl('intake-save-btn').disabled, true);
  assert.match(getEl('intake-modal-banner').textContent, /热生效/);
  assert.ok(getEl('intake-modal-banner').classList.contains('ok'));
});

test('intake preview backend exposes facets, speculative diff with ratchet overlap, disjunctive open counts and single-issue troubleshooter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-intake-speculative-'));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  await writeFile(configPath, JSON.stringify({
    dataDir: './data',
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'Speculative Plan Project',
      directory: './workspace',
      repositories: [{
        name: 'example/project',
        criteria: {
          states: ['open'],
          assigneesAny: ['alice'],
          taskTypes: ['bug'],
          labelsAll: [],
          labelsAny: [],
          labelsNone: ['needs-qa'],
          nativeTypes: { Bug: 'bug', Feature: 'feature' },
          typeLabels: { bug: 'bug', enhancement: 'feature' },
        },
      }],
    }],
  }, null, 2));

  const config = await loadConfig(configPath);
  const github = new GitHubFake();
  github.sources = [
    issue(201, { title: 'Tracked bug for alice', assignees: ['alice'], nativeType: 'Bug', labels: ['bug'] }),
    issue(202, { title: 'Open feature for alice', assignees: ['alice'], nativeType: 'Feature', labels: ['enhancement', 'ready-for-agent'] }),
    issue(203, { title: 'Unclassified open issue', assignees: ['alice'], nativeType: null, labels: ['ui-ux'] }),
    issue(204, { title: 'Closed historical bug', state: 'closed', assignees: ['alice'], nativeType: 'Bug', labels: ['bug'] }),
    issue(205, { title: 'Excluded bug for alice', assignees: ['alice'], nativeType: 'Bug', labels: ['bug', 'needs-qa'] }),
  ];

  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  const controller = createIntakeRulesController({ config, configPath, hasGitHubToken: true });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.collect();
  const snap = controller.snapshot(loop.store, { editable: true, readonlyReason: null });
  const proj = snap.projects[0]!;
  assert.ok(proj.lastSyncedAt && proj.lastSyncedAt > 0);
  assert.equal(proj.trust.byTaskType.bug, 'auto');
  assert.equal(proj.trust.byTaskType.feature, 'supervised');
  const bugFacet = proj.facets.labels.find(item => item.value === 'bug');
  assert.equal(bugFacet?.count, 3);

  // Tighten rule to require ready-for-agent while enabling feature:
  // #201 (tracked) no longer matches draft -> ratchet overlap = 1
  // #202 newly matches -> newlyMatching = 1
  // Troubleshoot #205 -> blocked at labels_all (missing ready-for-agent), labels_none short-circuited with independentPass=false
  const preview = controller.preview(loop.store, {
    projectId: 'proj',
    repositories: [{
      name: 'example/project',
      criteria: {
        states: ['open'],
        assigneesAny: ['alice'],
        taskTypes: ['bug', 'feature'],
        labelsAll: ['ready-for-agent'],
        labelsAny: [],
        labelsNone: ['needs-qa'],
        nativeTypes: { Bug: 'bug', Feature: 'feature' },
        typeLabels: { bug: 'bug', enhancement: 'feature' },
      },
    }],
    troubleshootIssue: '#205',
  });

  assert.equal(preview.trackedNoLongerMatchingCount, 1);
  assert.equal(preview.diff.newlyMatchingCount, 1);
  assert.equal(preview.diff.noLongerMatchingCount, 1);
  assert.equal(preview.diff.trackedNoLongerMatchingCount, 1);
  assert.equal(preview.wouldNewlyMatchSamples[0]?.number, 202);
  assert.equal(preview.wouldNewlyMatchSamples[0]?.inferredType, 'feature');
  assert.equal(preview.wouldNewlyMatchSamples[0]?.trustLevel, 'supervised');

  // Disjunctive open counts exclude closed #204 and count #203 (unclassified) and #205 (labels_none + labels_all) independently
  assert.equal(preview.disjunctiveOpen.openCount, 4);
  assert.equal(preview.disjunctiveOpen.reasons.unclassified, 1);
  assert.equal(preview.disjunctiveOpen.reasons.labels_none, 1);
  assert.equal(preview.disjunctiveOpen.reasons.labels_all, 3);
  assert.ok((preview.filteredReasonSamples.unclassified ?? []).some(item => item.number === 203));

  // Single-issue troubleshooter on #205
  assert.ok(preview.troubleshoot);
  assert.equal(preview.troubleshoot.found, true);
  assert.equal(preview.troubleshoot.matches, false);
  assert.equal(preview.troubleshoot.stoppedReason, 'labels_all');
  const step4 = preview.troubleshoot.steps.find(s => s.key === 'labels_all');
  const step6 = preview.troubleshoot.steps.find(s => s.key === 'labels_none');
  assert.equal(step4?.status, 'fail');
  assert.equal(step6?.status, 'skip');
  assert.equal(step6?.independentPass, false);
});

test('intake modal UI enforces guardrails: combobox blocking, static conflicts, disclosure persistence, high-risk confirm, stale lock, and unsaved guard', async () => {
  class DomElement {
    private _children: DomElement[] = [];
    private _text = '';
    className = '';
    value = '';
    hidden = false;
    disabled = false;
    type = '';
    placeholder = '';
    title = '';
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    listeners = new Map<string, ((event?: unknown) => void)[]>();
    classList = {
      add: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(name); this.className = [...s].join(' '); },
      remove: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(name); this.className = [...s].join(' '); },
      toggle: (name: string, force?: boolean) => {
        const s = new Set(this.className.split(/\s+/).filter(Boolean));
        const next = force !== undefined ? force : !s.has(name);
        if (next) s.add(name); else s.delete(name);
        this.className = [...s].join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
    };
    constructor(readonly tagName = '') {}
    private flatten(children: DomElement[]): DomElement[] {
      const result: DomElement[] = [];
      for (const child of children) {
        if (child.tagName === 'fragment') {
          result.push(...child._children);
          child._children = [];
        } else {
          result.push(child);
        }
      }
      return result;
    }
    get childNodes(): MockNodeList<DomElement> { return new MockNodeList(this._children); }
    get textContent(): string { return this._children.length ? this._children.map(child => child.textContent).join('') : this._text; }
    set textContent(value: string) { this._text = String(value ?? ''); this._children = []; }
    get innerText(): string { return this._children.length ? this._children.map(child => child.innerText).join('\n') : this._text; }
    append(...children: DomElement[]) { this._children.push(...this.flatten(children)); }
    replaceChildren(...children: DomElement[]) { this._text = ''; this._children = this.flatten(children); }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    removeAttribute(name: string) { this.attributes.delete(name); }
    addEventListener(name: string, listener: (event?: unknown) => void) {
      const list = this.listeners.get(name) ?? [];
      list.push(listener);
      this.listeners.set(name, list);
    }
    dispatch(name: string, event?: unknown) {
      for (const listener of this.listeners.get(name) ?? []) listener(event);
    }
    descendants(): DomElement[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
    querySelectorAll(selector: string): DomElement[] {
      const attrMatch = /^\[data-([a-z-]+)\]$/.exec(selector);
      if (!attrMatch) return [];
      const key = attrMatch[1]!.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
      return this.descendants().filter(el => key in el.dataset);
    }
  }

  const elements = new Map<string, DomElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new DomElement('div'); elements.set(id, el); }
    return el;
  };
  getEl('intake-modal-backdrop').hidden = true;
  getEl('intake-rules-btn').hidden = true;
  getEl('intake-confirm-overlay').hidden = true;
  getEl('intake-unsaved-overlay').hidden = true;
  getEl('intake-stale-bar').hidden = true;

  let putCalls = 0;
  let pendingTimerFn: (() => void) | null = null;

  const projectA = {
    id: 'proj-a',
    name: 'Project A',
    trust: { byTaskType: { bug: 'auto', feature: 'supervised' }, manualDefault: 'supervised', fallback: 'supervised', autoMergeReview: true },
    lastSyncedAt: Date.now() - 120_000,
    repositories: [{
      name: 'crysound/OpenTest',
      criteria: {
        states: ['open'],
        assigneesAny: ['alice'],
        taskTypes: ['bug', 'perf'],
        labelsAll: [],
        labelsAny: [],
        labelsNone: ['needs-qa'],
        nativeTypes: { Bug: 'bug' },
        typeLabels: { bug: 'bug' },
      },
    }],
    stats: { totalObserved: 20, trackedCount: 2, filteredCount: 18, pullRequestsSkipped: 0 },
    suggestions: { assignees: ['alice'], labels: ['bug', 'needs-qa', 'audio-engine'], nativeTypes: ['Bug'], repositories: ['crysound/OpenTest'] },
    facets: {
      assignees: [{ value: 'alice', count: 10 }],
      labels: [{ value: 'bug', count: 12 }, { value: 'needs-qa', count: 5 }, { value: 'audio-engine', count: 8 }],
      nativeTypes: [{ value: 'Bug', count: 12 }],
      repositories: [{ value: 'crysound/OpenTest', count: 20 }],
    },
    preview: {
      projectId: 'proj-a',
      lastSyncedAt: Date.now() - 120_000,
      totalObserved: 20,
      pullRequestsSkipped: 0,
      alreadyTracked: 2,
      trackedNoLongerMatchingCount: 0,
      totalMatchingCount: 2,
      wouldNewlyMatchCount: 0,
      wouldNewlyMatchSamples: [],
      filteredCount: 18,
      filteredReasons: { unclassified: 4 },
      filteredReasonSamples: { unclassified: [{ repository: 'crysound/OpenTest', number: 419, title: 'Unclassified sample', url: '', state: 'open', assignees: [], labels: ['ui-ux'], nativeType: null }] },
      disjunctiveOpen: { openCount: 10, reasons: { unclassified: 4 }, reasonSamples: {} },
      diff: { newlyMatchingCount: 0, noLongerMatchingCount: 0, trackedNoLongerMatchingCount: 0, reasonChangedCount: 0 },
      staticIssues: [],
      highRiskReasons: [],
      troubleshoot: null,
      warnings: [],
    },
  };
  const projectB = { ...cloneDeep(projectA), id: 'proj-b', name: 'Project B' };
  function cloneDeep<T>(val: T): T { return JSON.parse(JSON.stringify(val)); }

  const context = createContext({
    document: {
      getElementById: getEl,
      createElement: (tag: string) => new DomElement(tag),
      createDocumentFragment: () => new DomElement('fragment'),
      querySelectorAll: () => new MockNodeList<DomElement>(),
      addEventListener() {},
      activeElement: null,
    },
    window: {
      addEventListener() {},
      removeEventListener() {},
      setInterval() {},
      setTimeout(fn: () => void, ms?: number) {
        if (ms === 260) { pendingTimerFn = fn; return 42; }
        fn();
        return 1;
      },
      clearTimeout() { pendingTimerFn = null; },
      innerWidth: 1440,
    },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/snapshot') {
        return { ok: true, status: 200, json: async () => ({ intakeRulesConfigured: true, tasks: [], projects: [], businessTasks: [], unassociatedWorkers: [], now: 1000, runtime: null, dataDir: '/data' }) };
      }
      if (url === '/api/intake-rules' && (!init || !init.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => ({ configured: true, editable: true, readonlyReason: null, pollIntervalMs: 30_000, hasGitHubToken: true, projects: [projectA, projectB] }) };
      }
      if (url === '/api/intake-rules/preview' && init?.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ...projectA.preview,
            wouldNewlyMatchCount: 12,
            diff: { newlyMatchingCount: 12, noLongerMatchingCount: 0, trackedNoLongerMatchingCount: 0, reasonChangedCount: 0 },
          }),
        };
      }
      if (url === '/api/intake-rules' && init?.method === 'PUT') {
        putCalls++;
        const parsed = JSON.parse(init.body ?? '{}');
        return { ok: true, status: 200, json: async () => ({ ok: true, triggeredCollection: true, note: '已保存', project: { ...projectA, repositories: parsed.repositories } }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  runInContext(dashboardScript, context);
  await delay(20);

  // Open modal
  getEl('intake-rules-btn').dispatch('click');
  await delay(20);

  // 1. Switching to 不限类型 and back to 限定类型 preserves ['bug', 'perf']
  const anyBtn = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && el.textContent.includes('不限类型'));
  assert.ok(anyBtn);
  anyBtn.dispatch('click');
  await delay(10);
  const limitedBtn = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && el.textContent === '限定类型');
  assert.ok(limitedBtn);
  limitedBtn.dispatch('click');
  await delay(10);
  const perfBtn = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && el.dataset.taskType === 'perf');
  assert.ok(perfBtn && perfBtn.classList.contains('active'), 'Expected previous taskTypes selection to be restored');

  // 2. Clicking 展开映射 ↗ in preview opens mapping disclosure and switches toggle copy; adding a mapping keeps it open!
  const jumpBtn = getEl('intake-preview-body').descendants().find(el => el.tagName === 'button' && el.textContent.includes('展开映射'));
  assert.ok(jumpBtn);
  jumpBtn.dispatch('click');
  let advToggle = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && 'mappingToggle' in el.dataset);
  assert.ok(advToggle && advToggle.textContent.includes('收起映射配置'));

  // Add a label mapping and confirm panel stays open (no auto-collapse)
  const newMapKey = getEl('intake-repo-list').descendants().find(el => el.tagName === 'input' && el.dataset.intakeFocus?.endsWith(':labelMap:newKey'));
  const newMapVal = getEl('intake-repo-list').descendants().find(el => el.tagName === 'input' && el.dataset.intakeFocus?.endsWith(':labelMap:newVal'));
  assert.ok(newMapKey && newMapVal);
  newMapKey.value = 'ui-ux';
  newMapVal.value = 'bug';
  newMapVal.dispatch('keydown', { key: 'Enter', preventDefault() {} });
  await delay(10);
  advToggle = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && 'mappingToggle' in el.dataset);
  assert.ok(advToggle && advToggle.textContent.includes('收起映射配置'), 'Expected mapping disclosure to remain open after adding mapping');

  // 3. Combobox blocks already-excluded label 'needs-qa' from include recommendations
  const labelComboInput = getEl('intake-repo-list').descendants().find(el => el.tagName === 'input' && el.dataset.intakeFocus?.endsWith(':labelCombo'));
  assert.ok(labelComboInput);
  labelComboInput.dispatch('focus');
  const blockedOpt = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && el.textContent.includes('needs-qa'));
  assert.ok(blockedOpt && blockedOpt.disabled, 'Excluded label should be disabled in include combobox');

  // 4. Typing a conflicting label 'needs-qa' triggers static error and disables save until resolved
  labelComboInput.value = 'needs-qa';
  labelComboInput.dispatch('keydown', { key: 'Enter', preventDefault() {} });
  await delay(10);
  assert.equal(getEl('intake-save-btn').disabled, true, 'Static polarity conflict must disable save');
  const fixConflictBtn = getEl('intake-repo-list').descendants().find(el => el.tagName === 'button' && el.textContent === '从包含中移除');
  assert.ok(fixConflictBtn);
  fixConflictBtn.dispatch('click');
  await delay(10);

  // 5. Debounced preview shows stale bar & locks save while recalculating
  const repoInput = getEl('intake-repo-list').descendants().find(el => el.tagName === 'input' && el.dataset.intakeFocus?.endsWith(':repoName'));
  assert.ok(repoInput);
  repoInput.value = 'crysound/OpenTest';
  repoInput.dispatch('input');
  assert.equal(getEl('intake-stale-bar').hidden, false, 'Expected stale indicator while debounce timer pending');
  assert.equal(getEl('intake-save-btn').disabled, true, 'Save must be locked while preview is stale');
  const runPendingTimer = pendingTimerFn as (() => void) | null;
  assert.ok(runPendingTimer);
  runPendingTimer();
  await delay(20);
  assert.equal(getEl('intake-stale-bar').hidden, true);

  // 6. Unsaved changes guard blocks close while dirty
  getEl('intake-modal-close').dispatch('click');
  assert.equal(getEl('intake-unsaved-overlay').hidden, false, 'Expected unsaved guard dialog on dirty close');
  assert.equal(getEl('intake-modal-backdrop').hidden, false);
  getEl('intake-unsaved-stay').dispatch('click');
  assert.equal(getEl('intake-unsaved-overlay').hidden, true);

  // 7. High-risk preview (>=10 newly matched) opens confirmation dialog instead of blind PUT
  getEl('intake-save-btn').dispatch('click');
  await delay(10);
  assert.equal(putCalls, 0, 'High-risk save must require explicit confirmation');
  assert.equal(getEl('intake-confirm-overlay').hidden, false);
  getEl('intake-confirm-proceed').dispatch('click');
  await delay(20);
  assert.equal(putCalls, 1);
  assert.equal(getEl('intake-confirm-overlay').hidden, true);
});
