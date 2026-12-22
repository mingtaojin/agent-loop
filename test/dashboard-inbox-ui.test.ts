import assert from 'node:assert/strict';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Script, createContext, runInContext } from 'node:vm';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { createIntakeRulesController } from '../src/dashboard/intake-rules.js';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { projectDecisionForDashboard } from '../src/decision-content.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { DecisionInterrupt, PendingRequest } from '../src/domain.js';
import { dispatchWorker } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { testExecution } from './test-config.js';

class MockDomElement {
  private _children: MockDomElement[] = [];
  private _parent: MockDomElement | null = null;
  private _text = '';
  id = '';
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
  focused = false;
  classList = {
    add: (name: string) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      s.add(name);
      this.className = [...s].join(' ');
    },
    remove: (name: string) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      s.delete(name);
      this.className = [...s].join(' ');
    },
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name);
      else s.delete(name);
      this.className = [...s].join(' ');
    },
    contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
  };

  constructor(readonly tagName = 'div') {}

  private flatten(children: MockDomElement[]): MockDomElement[] {
    const out: MockDomElement[] = [];
    for (const child of children) {
      if (child.tagName === 'fragment') {
        for (const grand of child._children) {
          grand._parent = this;
          out.push(grand);
        }
        child._children = [];
      } else {
        child._parent = this;
        out.push(child);
      }
    }
    return out;
  }

  get childNodes(): MockNodeList<MockDomElement> {
    return new MockNodeList(this._children);
  }
  get textContent(): string {
    return this._children.length ? this._children.map(c => c.textContent).join('') : this._text;
  }
  set textContent(value: string) {
    this._text = String(value ?? '');
    this._children = [];
  }
  get innerText(): string {
    return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text;
  }
  append(...children: MockDomElement[]) {
    this._children.push(...this.flatten(children));
  }
  replaceChildren(...children: MockDomElement[]) {
    this._text = '';
    this._children = this.flatten(children);
  }
  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }
  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name === 'href') this.href = '';
  }
  addEventListener(name: string, listener: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  dispatch(name: string, event?: unknown) {
    for (const listener of this.listeners.get(name) ?? []) listener(event);
  }
  click() {
    this.dispatch('click', { stopPropagation() {} });
    if (this.tagName === 'summary' && this._parent?.tagName === 'details') {
      this._parent.open = !this._parent.open;
      this._parent.dispatch('toggle');
    }
  }
  focus() {
    this.focused = true;
  }
  scrollTo(opts: { top: number }) {
    this.scrollTop = opts.top;
  }
  contains(node: unknown): boolean {
    return node === this || this._children.some(child => child.contains(node));
  }
  descendants(): MockDomElement[] {
    return this._children.flatMap(child => [child, ...child.descendants()]);
  }
}

class FakeEventSource {
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = 0;
  closed = false;
  onopen = () => {};
  onerror = () => {};
  listeners = new Map<string, ((message: { data: string }) => void)[]>();

  constructor(readonly url: string) {}

  close() {
    this.closed = true;
    this.readyState = FakeEventSource.CLOSED;
  }
  addEventListener(name: string, listener: (message: { data: string }) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(listener);
    this.listeners.set(name, list);
  }
  emit(name: string, value: unknown) {
    const message = { data: JSON.stringify(value) };
    for (const listener of this.listeners.get(name) ?? []) {
      listener(message);
    }
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) return;
    await delay(10);
  }
}

function sendRawHttp(
  urlString: string,
  options: { method: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: IncomingMessage['headers']; body: string }> {
  return new Promise((done, reject) => {
    const req = httpRequest(
      urlString,
      { method: options.method, headers: options.headers },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => done({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function extractLocalCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag in loopback HTML');
  return match[1];
}

function createHarness(options: {
  csrfToken?: string | null;
  hash?: string;
  fetchHandler: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
    ok: boolean;
    status: number;
    json: () => Promise<unknown>;
  }>;
}) {
  const elements = new Map<string, MockDomElement>();
  const getEl = (id: string): MockDomElement => {
    let el = elements.get(id);
    if (!el) {
      el = new MockDomElement('div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  getEl('intake-modal-backdrop').hidden = true;
  getEl('intake-rules-btn').hidden = true;
  getEl('focus-inbox-pane').hidden = true;
  getEl('inspector-drawer').hidden = true;
  getEl('artifact-sheet').hidden = true;
  getEl('runtime-popover').hidden = true;

  const findByIdInTree = (id: string): MockDomElement | null => {
    if (elements.has(id)) return elements.get(id)!;
    for (const rootEl of elements.values()) {
      const hit = rootEl.descendants().find(d => d.id === id);
      if (hit) return hit;
    }
    return null;
  };

  const tokenMeta = options.csrfToken ? new MockDomElement('meta') : null;
  if (tokenMeta && options.csrfToken) {
    tokenMeta.setAttribute('name', 'agent-loop-local-token');
    tokenMeta.setAttribute('content', options.csrfToken);
  }

  const streams: FakeEventSource[] = [];
  const windowListeners = new Map<string, ((event?: unknown) => void)[]>();
  const locationObj = { hash: options.hash ?? '', search: '' };

  const context = createContext({
    document: {
      getElementById: (id: string) => findByIdInTree(id) ?? getEl(id),
      createElement: (tag: string) => new MockDomElement(tag),
      createDocumentFragment: () => new MockDomElement('fragment'),
      querySelector: (selector: string) => {
        if (selector === 'meta[name="agent-loop-local-token"]') return tokenMeta;
        if (selector === '.control-bar') return getEl('control-bar');
        return null;
      },
      querySelectorAll: () => new MockNodeList<MockDomElement>(),
      addEventListener() {},
      activeElement: null,
    },
    window: {
      location: locationObj,
      addEventListener(name: string, fn: (event?: unknown) => void) {
        const list = windowListeners.get(name) ?? [];
        list.push(fn);
        windowListeners.set(name, list);
      },
      removeEventListener() {},
      setInterval() {
        return 1;
      },
      setTimeout(fn: () => void) {
        fn();
        return 1;
      },
      clearTimeout() {},
      innerWidth: 1440,
    },
    EventSource: class extends FakeEventSource {
      constructor(url: string) {
        super(url);
        streams.push(this);
      }
    },
    fetch: options.fetchHandler,
  });

  runInContext(dashboardScript, context);
  return {
    getEl,
    findByIdInTree,
    streams,
    locationObj,
    dispatchHashChange(nextHash: string) {
      locationObj.hash = nextHash;
      for (const fn of windowListeners.get('hashchange') ?? []) fn();
    },
    run(code: string) {
      return runInContext(code, context);
    },
  };
}

test('dashboard inbox UI script compiles cleanly and HTML preserves all existing runtime hooks plus loopback-only token injection', async t => {
  assert.doesNotThrow(() => new Function(dashboardScript));
  assert.doesNotThrow(() => new Script(dashboardScript));
  assert.doesNotMatch(dashboardScript, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/);

  const root = await mkdtemp(join(tmpdir(), 'agent-inbox-html-'));
  const dashboard = await startDashboard({ dataDir: join(root, 'data'), port: 0, host: '0.0.0.0' });
  t.after(async () => {
    await dashboard.close();
    await rm(root, { recursive: true, force: true });
  });

  const loopbackHtml = await (await fetch(dashboard.url + '/')).text();
  assert.match(loopbackHtml, /id="mode-panorama-btn"[^>]*>全景态势/);
  assert.match(loopbackHtml, /id="mode-focus-btn"[\s\S]*专注连批/);
  assert.match(loopbackHtml, /id="attention-count-badge"/);
  assert.match(loopbackHtml, /id="readonly-pill"/);
  assert.match(loopbackHtml, /id="coordinator-strip-list"/);
  assert.match(loopbackHtml, /id="kpi-filters"/);
  assert.match(loopbackHtml, /id="search"/);
  assert.match(loopbackHtml, /id="project-filter"/);
  assert.match(loopbackHtml, /id="toggle-archived"/);
  assert.match(loopbackHtml, /id="inspector-drawer"/);
  assert.match(loopbackHtml, /id="artifact-sheet"/);
  assert.match(loopbackHtml, /id="intake-modal"/);
  assert.match(loopbackHtml, /id="decision-view"/);
  assert.match(loopbackHtml, /id="drawer-trust-slot"/);
  assert.match(loopbackHtml, /id="focus-inbox-pane"/);
  assert.match(loopbackHtml, /<meta\s+name="agent-loop-local-token"\s+content="[0-9a-f]{64}">/);

  const port = new URL(dashboard.url).port;
  const nonLoopback = await sendRawHttp(dashboard.url + '/', {
    method: 'GET',
    headers: { host: `0.0.0.0:${port}` },
  });
  assert.equal(nonLoopback.status, 200);
  assert.doesNotMatch(nonLoopback.body, /agent-loop-local-token/);
  assert.match(dashboardCss, /\.readonly-pill\.writable/);
  assert.match(dashboardCss, /\.focus-inbox-pane/);
});

test('remote read-only client hides all write actions, retains 6 KPIs and 3 right lanes, and displays trust pills', async () => {
  const decision = {
    id: 'dec-ro-1',
    projectId: 'proj-1',
    businessTaskId: 'business:ro-1',
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve caching strategy',
    summary: 'Evaluate LRU cache bounds for reader.',
    recommendation: 'Use 250ms TTL cache.',
    options: [{ id: 'opt-1', title: '250ms TTL', description: 'Balanced freshness' }],
    artifacts: ['tasks/w-1/plan.md'],
    requestId: 'req-ro-1',
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
  };
  const nativeApproval = {
    id: 'native:w-native:ep1:req-nat-1',
    requestId: 'req-nat-1',
    taskId: 'w-native',
    taskTitle: 'Run DB migration',
    projectId: 'proj-1',
    businessTaskId: 'business:ro-2',
    kind: 'approval',
    prompt: 'Approve executing `npm run migrate`?',
    method: 'item/commandExecution/requestApproval',
    epoch: 'ep1',
    threadId: 'thr-nat',
    turnId: 'turn-nat',
    chatId: null,
    cardId: null,
    expiresAt: null,
    updatedAt: 1900,
  };
  const workers = [
    {
      id: 'w-native',
      projectId: 'proj-1',
      role: 'worker',
      title: 'Run DB migration',
      status: 'paused',
      executionStatus: 'interrupted',
      requests: [{ kind: 'approval', prompt: 'Approve executing `npm run migrate`?' }],
      recovery: { attempts: 0, lastError: null },
      operational: {
        status: 'attention',
        subLabel: '等待审批',
        rank: 5,
        guidance: { kind: 'approval', headline: '需人工介入 · 等待审批', prompt: 'Approve executing `npm run migrate`?', destinations: [] },
      },
      updatedAt: 1900,
    },
    {
      id: 'w-run',
      projectId: 'proj-1',
      role: 'worker',
      title: 'Implement parser',
      status: 'running',
      executionStatus: 'running',
      requests: [],
      recovery: { attempts: 0, lastError: null },
      operational: { status: 'running', subLabel: '推进中', rank: 3, guidance: null },
      updatedAt: 1800,
    },
  ];
  const businessTasks = [
    {
      id: 'business:ro-1',
      projectId: 'proj-1',
      title: 'Cache optimization',
      source: { kind: 'manual', messageId: 'm1', chatId: 'c1', senderId: 'u1', text: 'Optimize cache', createdAt: 900 },
      lifecycle: { kind: 'active', summary: 'Awaiting plan approval', at: 1000, authorTaskId: 'coord-1' },
      version: 1,
      trustLevel: 'supervised',
      trustSource: 'project_default',
      openDecision: decision,
      recentDecisions: [decision],
      owner: { taskId: 'coord-1', title: 'Coordinator' },
      project: { id: 'proj-1', name: 'Alpha', directory: '/repo' },
      workers: [],
      counts: { taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 0, delivered: 0, terminated: 0 } },
      rollup: { status: 'attention', subLabel: '方案拍板', rank: 5, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 }, note: 'Evaluate LRU cache bounds' },
      updatedAt: 2000,
    },
    {
      id: 'business:ro-2',
      projectId: 'proj-1',
      title: 'Running migration task',
      source: { kind: 'manual', messageId: 'm2', chatId: 'c1', senderId: 'u1', text: 'Run migration', createdAt: 900 },
      lifecycle: { kind: 'active', summary: 'In progress', at: 1000, authorTaskId: 'coord-1' },
      version: 1,
      trustLevel: 'auto',
      trustSource: 'manual_override',
      openDecision: null,
      recentDecisions: [],
      owner: { taskId: 'coord-1', title: 'Coordinator' },
      project: { id: 'proj-1', name: 'Alpha', directory: '/repo' },
      workers: [workers[1]],
      counts: { taskStatus: { pending: 0, running: 1, idle: 0, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 1, completed: 0, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 1, delivered: 0, terminated: 0 } },
      rollup: { status: 'running', subLabel: '推进中', rank: 3, counts: { attention: 0, failed: 0, running: 1, idle: 0, completed: 0 }, note: '' },
      updatedAt: 1800,
    },
  ];

  const harness = createHarness({
    csrfToken: null,
    fetchHandler: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            dataDir: '/data',
            now: 2500,
            runtime: null,
            intakeRulesConfigured: false,
            tasks: workers,
            projects: [{ id: 'proj-1', name: 'Alpha', directory: '/repo', coordinatorTaskId: 'coord-1', members: [], tasks: workers }],
            businessTasks,
            unassociatedWorkers: [],
            openDecisions: [decision],
            recentDecisions: [decision],
            pendingNativeApprovals: [nativeApproval],
          }),
        };
      }
      throw new Error('Unexpected fetch in read-only test: ' + url);
    },
  });
  await delay(20);

  assert.equal(harness.getEl('readonly-pill').textContent, '局域网只读 · 仅观测');
  assert.equal(harness.getEl('readonly-pill').classList.contains('writable'), false);
  assert.equal(harness.getEl('attention-count-badge').textContent, '2');
  assert.equal(harness.getEl('attention-count-badge').hidden, false);

  const kpiText = harness.getEl('kpi-filters').innerText;
  for (const label of ['活跃任务', '需人工介入', '执行失败', '执行中', '空闲待命', '已交付/终止']) {
    assert.ok(kpiText.includes(label), 'Missing KPI label: ' + label);
  }

  const urgentLane = harness.getEl('primary-pane').descendants().find(d => d.id === 'lane-urgent');
  assert.ok(urgentLane);
  assert.match(urgentLane.innerText, /Approve caching strategy/);
  assert.match(urgentLane.innerText, /Run DB migration/);
  const urgentButtons = urgentLane.descendants().filter(d => d.tagName === 'button').map(b => b.textContent);
  assert.equal(urgentButtons.some(t => /批准|拒绝|答复|打回/.test(t)), false);

  const runningLane = harness.getEl('primary-pane').descendants().find(d => d.id === 'lane-running');
  assert.ok(runningLane);
  assert.match(runningLane.innerText, /auto/);

  // Open decision business task -> lands on 决策拍板 tab in read-only mode
  const decCard = urgentLane.descendants().find(d => d.dataset.decisionId === 'dec-ro-1');
  assert.ok(decCard);
  decCard.click();
  assert.equal(harness.getEl('inspector-drawer').hidden, false);
  assert.equal(harness.getEl('decision-view').hidden, false);
  const drawerButtons = [
    ...harness.getEl('decision-view').descendants(),
    ...harness.getEl('drawer-trust-slot').descendants(),
  ].filter(d => d.tagName === 'button').map(b => b.textContent);
  assert.equal(drawerButtons.some(t => /批准|拒绝|答复|打回|auto|supervised|manual/.test(t)), false);
  assert.match(harness.getEl('drawer-trust-slot').innerText, /supervised/);
  assert.match(harness.getEl('decision-view').innerText, /局域网只读模式/);

  // Focus mode hides primary-pane and control-bar and stays read-only
  harness.getEl('mode-focus-btn').click();
  assert.equal(harness.getEl('primary-pane').hidden, true);
  assert.equal(harness.getEl('control-bar').hidden, true);
  assert.equal(harness.getEl('focus-inbox-pane').hidden, false);
  const focusButtons = harness.getEl('focus-inbox-pane').descendants().filter(d => d.tagName === 'button').map(b => b.textContent);
  assert.equal(focusButtons.some(t => /批准|拒绝|答复|打回/.test(t)), false);
});

test('local writable UI wires X-AgentLoop-Token across all 5 write APIs, validates edits, handles 409 conflicts, deep-links, Focus auto-advance, and SSE control sync', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-inbox-e2e-'));
  const projectDir = join(root, 'workspace');
  const configPath = join(root, 'config.json');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    dashboard: { host: '0.0.0.0', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'proj-alpha',
      name: 'Alpha Project',
      directory: projectDir,
      repositories: [{ name: 'example/repo' }],
    }],
  });
  await writeFile(configPath, JSON.stringify({
    dataDir: config.dataDir,
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{ id: 'proj-alpha', name: 'Alpha Project', directory: projectDir, repositories: [{ name: 'example/repo' }] }],
  }), 'utf8');

  const codex = new CodexFake();
  const feishu = new FeishuFake();
  feishu.sendApproval = async input => ({
    kind: 'native_approval',
    requestId: input.request.id,
    cardId: 'card-nat-1',
    messageId: 'msg-nat-1',
    sequence: 0,
    uuid: 'uuid-nat-1',
  });
  const runtime = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu,
    codex,
  });
  const dashboard = await startDashboard({
    execution: runtime.execution,
    commands: runtime.commandPort(),
    dataDir: config.dataDir,
    host: '0.0.0.0',
    port: 0,
    intakeRules: createIntakeRulesController({
      config,
      configPath,
      hasGitHubToken: false,
    }),
  });
  t.after(async () => {
    await dashboard.close();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  await runtime.projects.ensure();
  const coordId = runtime.store.projects.routing('proj-alpha')!.coordinatorTaskId;
  const biz1 = runtime.store.projects.createBusinessTask('proj-alpha', coordId, {
    kind: 'coordinator-goal',
    coordinatorTaskId: coordId,
    version: 1,
    key: 'goal-1',
    text: 'Ship inbox UI fusion',
    createdAt: Date.now(),
  });
  const biz2 = runtime.store.projects.createBusinessTask('proj-alpha', coordId, {
    kind: 'coordinator-goal',
    coordinatorTaskId: coordId,
    version: 2,
    key: 'goal-2',
    text: 'Follow up question task',
    createdAt: Date.now(),
  });
  const worker = await dispatchWorker(runtime, 'Execute migration check', { requestId: 'w-e2e-1', openGroup: true });
  runtime.store.projects.assignBusinessTask('proj-alpha', biz1.id, worker.id, coordId);
  assert.ok(worker.threadId);
  const turnId = codex.snapshot(worker.threadId).turnId!;
  const nativeReq: PendingRequest = {
    id: 'native-req-e2e',
    threadId: worker.threadId,
    turnId,
    connectionEpoch: 'e2e-epoch',
    kind: 'approval',
    prompt: 'Approve running verification script?',
    method: 'item/commandExecution/requestApproval',
    payload: { command: 'npm run verify' },
    isBlocking: true,
  };
  codex.snapshot(worker.threadId).requests = [nativeReq];
  await runtime.tick();

  // Write a managed artifact inside dataDir/tasks/<workerId>/plan.md
  const artifactDir = join(config.dataDir, 'tasks', worker.id);
  await mkdir(artifactDir, { recursive: true });
  await writeFile(join(artifactDir, 'plan.md'), '### 方案详情\n- 保留 6 类 KPI 状态', 'utf8');
  const artifactRelPath = `tasks/${worker.id}/plan.md`;

  const dec1 = (await runtime.decisions.requestDecision({
    projectId: 'proj-alpha',
    businessTaskId: biz1.id,
    coordinatorId: coordId,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Review UI fusion plan',
    summary: 'Fuse decision inbox without hiding runtime lanes.',
    recommendation: 'Use unified drawer + focus mode.',
    options: [
      { id: 'opt-a', title: 'Option A: Unified Drawer', description: 'Keep overview and live stream' },
      { id: 'opt-b', title: 'Option B: Separate Page' },
    ],
    artifacts: [artifactRelPath],
    requestId: 'req-e2e-dec-1',
  })).decision;

  const dec2 = (await runtime.decisions.requestDecision({
    projectId: 'proj-alpha',
    businessTaskId: biz2.id,
    coordinatorId: coordId,
    kind: 'question',
    title: 'Confirm rollout window',
    summary: 'Should we enable Feishu cards tonight?',
    recommendation: 'Enable tonight after smoke check.',
    options: [{ id: 'opt-tonight', title: 'Enable tonight' }],
    artifacts: [],
    requestId: 'req-e2e-dec-2',
  })).decision;

  const html = await (await fetch(dashboard.url + '/')).text();
  const csrfToken = extractLocalCsrfToken(html);

  const recordedWriteCalls: Array<{ method: string; path: string; token: string | null }> = [];
  let snapshotFetches = 0;

  const harness = createHarness({
    csrfToken,
    hash: `#decision=${encodeURIComponent(dec1.id)}`,
    fetchHandler: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/snapshot') snapshotFetches++;
      if (method !== 'GET') {
        const hdrs = init?.headers ?? {};
        const tokenVal = hdrs['X-AgentLoop-Token'] ?? hdrs['x-agentloop-token'] ?? null;
        recordedWriteCalls.push({ method, path: url, token: tokenVal });
      }
      const res = await fetch(dashboard.url + url, {
        method,
        headers: init?.headers,
        body: init?.body,
      });
      return {
        ok: res.ok,
        status: res.status,
        json: async () => res.json(),
      };
    },
  });

  await delay(50);

  // 1. Local writable indicator & global SSE connected
  assert.equal(harness.getEl('readonly-pill').textContent, '本机可写 · 命令通道');
  assert.equal(harness.getEl('readonly-pill').classList.contains('writable'), true);
  assert.equal(harness.streams[0]?.url, '/api/events');

  // 2. Deep-link #decision=<dec1.id> auto-opened drawer directly on '决策拍板' tab
  assert.equal(harness.getEl('inspector-drawer').hidden, false);
  assert.equal(harness.getEl('decision-view').hidden, false);
  assert.match(harness.getEl('decision-view').innerText, /Review UI fusion plan/);

  // 3. Artifact chip opens read-only preview sheet inside drawer
  const artBtn = harness.getEl('decision-view').descendants().find(d => d.dataset.artifactPath === artifactRelPath);
  assert.ok(artBtn, 'Expected artifact chip for plan.md');
  assert.match(artBtn.textContent, /📄 plan\.md/);
  artBtn.click();
  await waitForCondition(() => harness.getEl('artifact-body').innerText.includes('保留 6 类 KPI 状态'));
  assert.equal(harness.getEl('artifact-sheet').hidden, false);
  assert.match(harness.getEl('artifact-body').innerText, /保留 6 类 KPI 状态/);
  harness.getEl('artifact-close').click();
  assert.equal(harness.getEl('artifact-sheet').hidden, true);

  // 4. Trust dial updates business task trust via PATCH /api/v1/business-tasks/:id/trust
  const autoTrustBtn = harness.getEl('drawer-trust-slot').descendants().find(d => d.dataset.trustLevel === 'auto');
  assert.ok(autoTrustBtn);
  autoTrustBtn.click();
  await delay(40);
  assert.equal(runtime.store.projects.listBusinessTasks('proj-alpha').find(item => item.id === biz1.id)?.trustLevel, 'auto');

  // 5. approve_with_edits requires non-empty note
  const editsBtn = harness.getEl('decision-view').descendants().find(d => d.dataset.decisionAction === 'approve_with_edits');
  assert.ok(editsBtn);
  editsBtn.click();
  assert.match(harness.getEl('toast').textContent, /微调意见/);
  assert.equal(recordedWriteCalls.some(c => c.path.includes('/decisions/')), false);

  // Fill note and submit approve_with_edits
  const noteArea = harness.getEl('decision-view').descendants().find(d => d.tagName === 'textarea');
  assert.ok(noteArea);
  noteArea.value = 'Approved with compact trust pills';
  noteArea.dispatch('input');
  editsBtn.click();
  await delay(50);
  assert.equal(runtime.store.decisions.getById(dec1.id)?.status, 'resolved');
  assert.equal(runtime.store.decisions.getById(dec1.id)?.resolutionNote, 'Approved with compact trust pills');

  // 6. Native approval in Worker drawer guidance slot
  await harness.run(`selectTask(${JSON.stringify(worker.id)})`);
  await delay(40);
  const drawerApproveNative = harness.getEl('drawer-guidance-slot').descendants().find(d => d.dataset.drawerApproveNative);
  assert.ok(drawerApproveNative, 'Expected local approve button in guidance slot');

  // 7. Intake rules preview & save both attach X-AgentLoop-Token (unbounded repo goes through high-risk confirm)
  harness.getEl('intake-rules-btn').click();
  await delay(40);
  const featToggle = harness.getEl('intake-repo-list').descendants().find(d => d.tagName === 'button' && d.textContent.includes('feature'));
  assert.ok(featToggle);
  featToggle.click();
  await delay(50);
  harness.getEl('intake-save-btn').click();
  await delay(20);
  if (!harness.getEl('intake-confirm-overlay').hidden) {
    harness.getEl('intake-confirm-proceed').click();
  }
  await delay(50);
  harness.getEl('intake-modal-close').click();

  // 8. Focus Inbox mode: resolves dec2 and native approval, auto-advances to Inbox Zero
  harness.getEl('mode-focus-btn').click();
  await delay(20);
  assert.equal(harness.getEl('focus-inbox-pane').hidden, false);
  assert.equal(harness.getEl('primary-pane').hidden, true);
  assert.equal(harness.getEl('control-bar').hidden, true);
  assert.match(harness.getEl('focus-inbox-pane').innerText, /Confirm rollout window/);

  // Simulate external Feishu resolution on dec2 to trigger a real 409 conflict from stale UI
  await runtime.decisions.resolveDecision({
    decisionId: dec2.id,
    expectedVersion: dec2.version,
    action: 'answer',
    note: 'Resolved on mobile Feishu first',
    channel: 'feishu_card',
    actorIdentity: 'ou_owner',
    idempotencyKey: 'feishu-preempt-1',
  });

  // Click "按推荐答复" before SSE refresh arrives -> triggers HTTP 409 -> toast + snapshot refresh + auto-advance to nativeReq
  const recAnswerBtn = harness.getEl('focus-inbox-pane').descendants().find(d => d.dataset.decisionAction === 'answer_recommended');
  assert.ok(recAnswerBtn);
  recAnswerBtn.click();
  await delay(60);
  assert.match(harness.getEl('toast').textContent, /已在其他端处理或已更新至新版/);
  assert.match(harness.getEl('focus-inbox-pane').innerText, /Approve running verification script/);

  // Approve remaining native approval in Focus mode -> transitions to Inbox Zero
  const focusApproveNative = harness.getEl('focus-inbox-pane').descendants().find(d => d.tagName === 'button' && d.textContent === '批准执行');
  assert.ok(focusApproveNative);
  focusApproveNative.click();
  await delay(60);
  await runtime.tick();
  await runtime.lanes.drain();
  assert.equal(codex.approvals.length, 1);
  assert.equal(codex.approvals[0]?.decision, 'approve');
  assert.match(harness.getEl('focus-inbox-pane').innerText, /待拍板事项已全部清零/);
  assert.doesNotMatch(harness.getEl('focus-inbox-pane').innerText, /Attention Set/);
  const backBtn = harness.getEl('focus-inbox-pane').descendants().find(d => d.dataset.backToPanorama === 'true');
  assert.ok(backBtn);
  backBtn.click();
  assert.equal(harness.getEl('primary-pane').hidden, false);

  // 9. Hashchange deep-link opens dec2 on '决策拍板' tab
  harness.dispatchHashChange(`#decision=${encodeURIComponent(dec2.id)}`);
  await delay(40);
  assert.equal(harness.getEl('inspector-drawer').hidden, false);
  assert.equal(harness.getEl('decision-view').hidden, false);
  assert.match(harness.getEl('decision-view').innerText, /Resolved on mobile Feishu first/);

  // 10. Global SSE control event triggers snapshot refresh
  const beforeSseFetches = snapshotFetches;
  harness.streams[0]!.emit('control', { kind: 'decision_updated', projectId: 'proj-alpha', decisionId: dec2.id, at: Date.now() });
  await delay(40);
  assert.ok(snapshotFetches > beforeSseFetches, 'Expected global SSE control event to trigger snapshot refresh');

  // Verify ALL 5 write endpoints carried the exact local CSRF token
  const expectedEndpoints = [
    `/api/v1/business-tasks/${encodeURIComponent(biz1.id)}/trust`,
    `/api/v1/decisions/${encodeURIComponent(dec1.id)}/resolve`,
    '/api/intake-rules/preview',
    '/api/intake-rules',
    `/api/v1/approvals/${encodeURIComponent(nativeReq.id)}/resolve`,
  ];
  for (const endpoint of expectedEndpoints) {
    const match = recordedWriteCalls.find(c => c.path === endpoint);
    assert.ok(match, `Expected write call to ${endpoint}`);
    assert.equal(match.token, csrfToken, `Expected X-AgentLoop-Token on ${endpoint}`);
  }
});

test('decision list stays plain 2-line business text and detail drawer enforces Two-Layer Progressive Disclosure for structured and legacy decisions', async () => {
  assert.doesNotThrow(() => new Script(dashboardScript));
  assert.match(dashboardCss, /\.decision-facts-grid/);
  assert.match(dashboardCss, /\.decision-sbar-section/);
  assert.match(dashboardCss, /\.decision-audit-drawer/);

  const structuredRaw: DecisionInterrupt = {
    id: 'dec-struct-1',
    projectId: 'proj-1',
    businessTaskId: 'business:s1' as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'scope',
    title: 'Scope expansion for **retry** policy',
    summary: 'Fallback summary ignored when brief is present.',
    recommendation: 'Adopt **Option B** with `1500ms` backoff per [RFC-12](https://example.com/rfc). Extra rationale in second sentence.',
    escalationReason: 'Auto mode escalated due to external API impact.',
    brief: {
      headline: 'Approve bounded `1500ms` retry with [RFC-12](https://example.com/rfc) guardrails.',
      facts: [
        { label: 'Branch', value: 'feat/retry-v2', mono: true, tone: 'info' },
        { label: 'Blast Radius', value: '3 adapters', tone: 'warn' },
      ],
      changes: [
        { label: 'Runtime', text: 'Cap retry budget to 3 attempts' },
      ],
      verification: [
        { label: 'Unit tests', status: 'pass', detail: '18/18 passed' },
        { label: 'Soak test', status: 'fail', detail: '1 timeout' },
      ],
      risks: [
        { kind: 'side_effect', text: 'Sends retry notifications to Feishu webhook', severity: 'high' },
        { kind: 'open_question', text: 'Confirm idempotency TTL with downstream', severity: 'medium' },
      ],
      recommendedOptionId: 'opt-b',
    },
    options: [
      { id: 'opt-a', title: 'Option A: Unbounded retries' },
      { id: 'opt-b', title: 'Option B: Bounded backoff', description: 'Max 3 attempts' },
    ],
    artifacts: ['tasks/w-1/report.md'],
    requestId: 'req-struct-1',
    version: 2,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1000,
    updatedAt: 3000,
  };

  const legacyOpenRaw: DecisionInterrupt = {
    id: 'dec-legacy-1',
    projectId: 'proj-1',
    businessTaskId: 'business:l1' as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'plan',
    title: 'Legacy markdown decision',
    summary: '**【自动档升级原因】** 涉及外部配置写入\n\n## 背景\n- 修改 `config.json` 并将版本升级到 v1.2.3 后启用新通道。\n更多细节请见[设计稿](https://example.com/design)与补充说明。',
    recommendation: '使用 **稳妥模式** (`safe`) 并保留回滚开关。',
    escalationReason: null,
    brief: null,
    options: [{ id: 'opt-legacy', title: 'Confirm legacy plan' }],
    artifacts: [],
    requestId: 'req-legacy-1',
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
  };

  const makeClosed = (id: string, status: DecisionInterrupt['status'], resolutionAction: DecisionInterrupt['resolutionAction']) => {
    const raw: DecisionInterrupt = {
      ...legacyOpenRaw,
      id,
      businessTaskId: 'business:s1' as DecisionInterrupt['businessTaskId'],
      title: `Closed ${id}`,
      summary: 'Single sentence closed summary.',
      recommendation: '',
      options: [],
      status,
      resolutionAction,
      updatedAt: 1500,
    };
    return { ...raw, presentation: projectDecisionForDashboard(raw) };
  };

  const closedCancelled = makeClosed('dec-closed-cancel', 'cancelled', null);
  const closedSuperseded = makeClosed('dec-closed-super', 'superseded', null);
  const closedRejected = makeClosed('dec-closed-reject', 'resolved', 'reject');
  const closedApproved = makeClosed('dec-closed-approve', 'resolved', 'approve');

  const businessTasks = [
    {
      id: 'business:s1',
      projectId: 'proj-1',
      title: 'Retry policy task',
      source: { kind: 'manual', messageId: 'm1', chatId: 'c1', senderId: 'u1', text: 'Retry policy', createdAt: 900 },
      lifecycle: { kind: 'active', summary: 'Awaiting review', at: 1000, authorTaskId: 'coord-1' },
      version: 1,
      trustLevel: 'supervised',
      trustSource: 'project_default',
      openDecision: structuredRaw,
      recentDecisions: [structuredRaw, closedCancelled, closedSuperseded, closedRejected, closedApproved],
      owner: { taskId: 'coord-1', title: 'Coordinator' },
      project: { id: 'proj-1', name: 'Alpha', directory: '/repo' },
      workers: [],
      counts: { taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 0, delivered: 0, terminated: 0 } },
      rollup: { status: 'attention', subLabel: '范围变更', rank: 5, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 }, note: 'Approve bounded retry' },
      updatedAt: 3000,
    },
    {
      id: 'business:l1',
      projectId: 'proj-1',
      title: 'Legacy markdown task',
      source: { kind: 'manual', messageId: 'm2', chatId: 'c1', senderId: 'u1', text: 'Legacy task', createdAt: 900 },
      lifecycle: { kind: 'active', summary: 'Awaiting review', at: 1000, authorTaskId: 'coord-1' },
      version: 1,
      trustLevel: 'supervised',
      trustSource: 'project_default',
      openDecision: legacyOpenRaw,
      recentDecisions: [legacyOpenRaw],
      owner: { taskId: 'coord-1', title: 'Coordinator' },
      project: { id: 'proj-1', name: 'Alpha', directory: '/repo' },
      workers: [],
      counts: { taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 0, delivered: 0, terminated: 0 } },
      rollup: { status: 'attention', subLabel: '方案拍板', rank: 5, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 }, note: '背景 修改 config.json' },
      updatedAt: 2000,
    },
  ];

  const harness = createHarness({
    csrfToken: null,
    fetchHandler: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            dataDir: '/data',
            now: 4000,
            runtime: null,
            intakeRulesConfigured: false,
            tasks: [],
            projects: [{ id: 'proj-1', name: 'Alpha', directory: '/repo', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
            businessTasks,
            unassociatedWorkers: [],
            openDecisions: [structuredRaw, legacyOpenRaw],
            recentDecisions: [structuredRaw, legacyOpenRaw, closedCancelled, closedSuperseded, closedRejected, closedApproved],
            pendingNativeApprovals: [],
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });
  await delay(20);

  const urgentLane = harness.getEl('primary-pane').descendants().find(d => d.id === 'lane-urgent');
  assert.ok(urgentLane);

  // 1. List cards stay business-focused (no engine-audit badges, no trust/vN clutter) and strip Markdown
  const structListCard = urgentLane.descendants().find(d => d.dataset.decisionId === 'dec-struct-1');
  assert.ok(structListCard);
  assert.match(structListCard.innerText, /范围变更/);
  assert.equal(structListCard.descendants().some(d => Boolean(d.dataset.decisionBadge)), false);
  assert.equal(structListCard.descendants().some(d => d.classList.contains('trust-pill')), false);
  assert.doesNotMatch(structListCard.innerText, /自动档升级|含外部副作用|supervised|\bv2\b/);

  const structLeadEl = structListCard.descendants().find(d => d.classList.contains('urgent-reason'));
  assert.equal(structLeadEl?.textContent, 'Approve bounded 1500ms retry with RFC-12 guardrails.');
  assert.doesNotMatch(structLeadEl?.textContent ?? '', /\*\*|`|\[\[|\]\(|##/);

  const structRecEl = structListCard.descendants().find(d => d.classList.contains('urgent-rec'));
  assert.equal(structRecEl?.textContent, '推荐：Adopt Option B with 1500ms backoff per RFC-12.');
  assert.doesNotMatch(structRecEl?.textContent ?? '', /\*\*|`|\[\[|\]\(|Extra rationale/);

  const legacyListCard = urgentLane.descendants().find(d => d.dataset.decisionId === 'dec-legacy-1');
  assert.ok(legacyListCard);
  assert.equal(legacyListCard.descendants().some(d => Boolean(d.dataset.decisionBadge)), false);
  const legacyLeadEl = legacyListCard.descendants().find(d => d.classList.contains('urgent-reason'));
  assert.equal(legacyLeadEl?.textContent, '背景 修改 config.json 并将版本升级到 v1.2.3 后启用新通道。');
  assert.doesNotMatch(legacyLeadEl?.textContent ?? '', /【自动档升级原因】|\*\*|`|##/);
  const legacyRecEl = legacyListCard.descendants().find(d => d.classList.contains('urgent-rec'));
  assert.equal(legacyRecEl?.textContent, '推荐：使用 稳妥模式 (safe) 并保留回滚开关。');

  // 2. Detail drawer: Layer 1 SBAR + Layer 2 default-collapsed audit drawer
  structListCard.click();
  const decView = harness.getEl('decision-view');
  const structCard = decView.descendants().find(d => d.dataset.decisionCard === 'dec-struct-1');
  assert.ok(structCard);
  const structDesc = structCard.descendants();

  assert.equal(structDesc.some(d => d.classList.contains('decision-lead')), false);
  const ctxIdx = structDesc.findIndex(d => d.dataset.decisionSection === 'business-context');
  const sitIdx = structDesc.findIndex(d => d.dataset.decisionSection === 'situation');
  const optIdx = structDesc.findIndex(d => d.dataset.decisionSection === 'options');
  const recIdx = structDesc.findIndex(d => d.dataset.decisionSection === 'recommendation');
  const auditIdx = structDesc.findIndex(d => d.dataset.decisionSection === 'audit-drawer');
  assert.ok(ctxIdx >= 0 && sitIdx > ctxIdx && optIdx > sitIdx && recIdx > optIdx && auditIdx > recIdx);

  const auditDrawer = structDesc[auditIdx]!;
  assert.equal(auditDrawer.tagName, 'details');
  assert.equal(auditDrawer.open, false);

  // Layer 1 text (outside audit-drawer) contains ZERO raw audit strings
  const auditDescSet = new Set([auditDrawer, ...auditDrawer.descendants()]);
  const layer1Text = structDesc
    .filter(d => !auditDescSet.has(d) && d.childNodes.length === 0)
    .map(d => d.textContent)
    .join('\n');
  assert.doesNotMatch(layer1Text, /Auto mode escalated due to external API impact|Sends retry notifications|feat\/retry-v2|18\/18 passed/);

  // Layer 2 audit drawer holds escalation, side effects, verification, changes, facts, and meta
  const auditText = auditDrawer.innerText;
  assert.match(auditText, /Auto mode escalated due to external API impact/);
  assert.match(auditText, /外部副作用 · 高/);
  assert.match(auditText, /待澄清/);
  assert.match(auditText, /通过[\s\S]*Unit tests[\s\S]*18\/18 passed/);
  assert.match(auditText, /失败[\s\S]*Soak test[\s\S]*1 timeout/);
  assert.match(auditText, /Runtime[\s\S]*Cap retry budget to 3 attempts/);
  assert.ok(auditDrawer.descendants().some(d => d.tagName === 'dl' && d.classList.contains('decision-facts-grid')));
  assert.ok(auditDrawer.descendants().some(d => d.tagName === 'dt' && d.textContent === 'Branch'));
  assert.ok(auditDrawer.descendants().some(d => d.tagName === 'dd' && d.classList.contains('mono') && d.textContent === 'feat/retry-v2'));

  const optA = structDesc.find(d => d.dataset.decisionOption === 'opt-a');
  const optB = structDesc.find(d => d.dataset.decisionOption === 'opt-b');
  assert.equal(optA?.classList.contains('selected'), false);
  assert.equal(optB?.classList.contains('selected'), true);
  assert.match(optB?.innerText ?? '', /推荐/);
  assert.ok(structDesc.some(d => d.dataset.artifactPath === 'tasks/w-1/report.md'));

  // 4. Closed decision status pill tones
  for (const mutedId of ['dec-closed-cancel', 'dec-closed-super', 'dec-closed-reject']) {
    const closedCard = decView.descendants().find(d => d.dataset.decisionCard === mutedId);
    assert.ok(closedCard, `Expected closed card ${mutedId}`);
    const statusPill = closedCard.descendants().find(d => d.classList.contains('micro-pill') && /已取消|已被新版取代|打回重做/.test(d.textContent));
    assert.ok(statusPill?.classList.contains('muted'), `Expected muted pill for ${mutedId}`);
    assert.equal(statusPill?.classList.contains('ok'), false);
  }
  const approvedCard = decView.descendants().find(d => d.dataset.decisionCard === 'dec-closed-approve');
  const approvedPill = approvedCard?.descendants().find(d => d.classList.contains('micro-pill') && /按推荐批准/.test(d.textContent));
  assert.ok(approvedPill?.classList.contains('ok'));

  // 3. Legacy decision detail drawer keeps phenomenon inside Section S without escalation boilerplate and sinks escalation into collapsed Layer 2
  legacyListCard.click();
  const legacyCard = decView.descendants().find(d => d.dataset.decisionCard === 'dec-legacy-1');
  assert.ok(legacyCard);
  const legacyDesc = legacyCard.descendants();
  const legacySit = legacyDesc.find(d => d.dataset.decisionSection === 'situation');
  assert.ok(legacySit);
  assert.doesNotMatch(legacySit.innerText, /自动档升级原因/);
  const legacyAudit = legacyDesc.find(d => d.dataset.decisionSection === 'audit-drawer');
  assert.ok(legacyAudit && legacyAudit.open === false);
  const legacyEsc = legacyAudit.descendants().find(d => d.dataset.auditSubsection === 'escalation');
  assert.match(legacyEsc?.innerText ?? '', /涉及外部配置写入/);
});

test('local review decision card updates approve button and selected hint on option change, blocks approve with note, renders non-recommended approval status, and omits optionId on reject', async () => {
  assert.match(dashboardCss, /\.decision-action-footer/);
  assert.match(dashboardCss, /\.decision-selected-hint/);

  const makeReviewDecision = (id: string, businessTaskId: string, title: string): DecisionInterrupt => ({
    id,
    projectId: 'proj-1',
    businessTaskId: businessTaskId as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'plan',
    title,
    summary: 'Compare transport options.',
    recommendation: 'Option A is recommended.',
    escalationReason: null,
    brief: {
      headline: 'Select transport strategy.',
      recommendedOptionId: 'opt-a',
    },
    options: [
      { id: 'opt-a', title: 'Option A: WebSocket' },
      { id: 'opt-b', title: 'Option B: SSE Fallback' },
    ],
    artifacts: [],
    requestId: `req-${id}`,
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1000,
    updatedAt: 2000,
  });

  const decApprove = makeReviewDecision('dec-plan-b-1', 'business:pb-1', 'Choose transport for stream');
  const decReject = makeReviewDecision('dec-plan-b-2', 'business:pb-2', 'Choose cache policy');
  decReject.options[0] = { id: 'opt-a', title: '选项 1（推荐）：沿用现有缓存' };
  const resolvePayloads: Array<{ url: string; body: Record<string, unknown> }> = [];

  const makeBusinessTask = (id: string, title: string, dec: DecisionInterrupt) => ({
    id,
    projectId: 'proj-1',
    title,
    source: { kind: 'manual', messageId: `m-${id}`, chatId: 'c1', senderId: 'u1', text: title, createdAt: 900 },
    lifecycle: { kind: 'active', summary: 'Awaiting review', at: 1000, authorTaskId: 'coord-1' },
    version: 1,
    trustLevel: 'supervised',
    trustSource: 'project_default',
    openDecision: dec.status === 'open' ? dec : null,
    recentDecisions: [dec],
    owner: { taskId: 'coord-1', title: 'Coordinator' },
    project: { id: 'proj-1', name: 'Alpha', directory: '/repo' },
    workers: [],
    counts: {
      taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
      executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
      formalCompletion: { open: 0, delivered: 0, terminated: 0 },
    },
    rollup: {
      status: dec.status === 'open' ? 'attention' : 'idle',
      subLabel: dec.status === 'open' ? '方案拍板' : '运行等待',
      rank: dec.status === 'open' ? 5 : 2,
      counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 },
      note: '',
    },
    updatedAt: dec.updatedAt,
  });

  const buildSnapshot = () => {
    const all = [decApprove, decReject];
    return {
      dataDir: '/data',
      now: 4000,
      runtime: null,
      intakeRulesConfigured: false,
      tasks: [],
      projects: [{ id: 'proj-1', name: 'Alpha', directory: '/repo', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
      businessTasks: [
        makeBusinessTask('business:pb-1', 'Transport task', decApprove),
        makeBusinessTask('business:pb-2', 'Cache task', decReject),
      ],
      unassociatedWorkers: [],
      openDecisions: all.filter(d => d.status === 'open'),
      recentDecisions: all,
      pendingNativeApprovals: [],
    };
  };

  const harness = createHarness({
    csrfToken: 'a'.repeat(64),
    hash: `#decision=${encodeURIComponent(decApprove.id)}`,
    fetchHandler: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      if (url === '/api/snapshot') {
        return { ok: true, status: 200, json: async () => buildSnapshot() };
      }
      if (url.startsWith('/api/v1/decisions/') && url.endsWith('/resolve')) {
        const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
        resolvePayloads.push({ url, body });
        const target = url.includes(encodeURIComponent(decApprove.id)) ? decApprove : decReject;
        target.status = 'resolved';
        target.version = 2;
        target.resolutionAction = body.action as DecisionInterrupt['resolutionAction'];
        target.resolutionOption = (body.optionId as string | undefined) ?? null;
        target.resolutionNote = (body.note as string | undefined) ?? null;
        target.resolvedChannel = 'local_web';
        target.resolvedActor = 'loopback-owner';
        target.resolvedAt = 4100;
        target.updatedAt = 4100;
        return { ok: true, status: 200, json: async () => ({ outcome: 'resolved', decision: target }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });
  await delay(30);

  const decView = harness.getEl('decision-view');
  const getCard = (id: string) => decView.descendants().find(d => d.dataset.decisionCard === id);

  const card1 = getCard(decApprove.id);
  assert.ok(card1);
  const optA = card1.descendants().find(d => d.dataset.decisionOption === 'opt-a');
  const optB = card1.descendants().find(d => d.dataset.decisionOption === 'opt-b');
  const approveBtn = card1.descendants().find(d => d.dataset.decisionAction === 'approve');
  const selectedHint = card1.descendants().find(d => d.classList.contains('decision-selected-hint'));
  const noteInput = card1.descendants().find(d => d.tagName === 'textarea');
  assert.ok(optA && optB && approveBtn && selectedHint && noteInput);

  // Initial state: recommended option selected -> '按推荐批准' + hint with （推荐）
  assert.equal(approveBtn.textContent, '按推荐批准');
  assert.equal(selectedHint.textContent, '当前选中：Option A: WebSocket（推荐）');

  // Click non-recommended option -> button switches to '批准所选方案' and hint updates
  optB.click();
  assert.equal(approveBtn.textContent, '批准所选方案');
  assert.equal(selectedHint.textContent, '当前选中：Option B: SSE Fallback');

  // Click back to recommended option -> button reverts to '按推荐批准'
  optA.click();
  assert.equal(approveBtn.textContent, '按推荐批准');
  assert.equal(selectedHint.textContent, '当前选中：Option A: WebSocket（推荐）');

  // Select Option B, type non-empty note, click approve -> warning toast, focus note, no submit
  optB.click();
  noteInput.value = '保留兼容路径';
  noteInput.dispatch('input');
  approveBtn.click();
  assert.equal(harness.getEl('toast').textContent, '检测到你已填写意见，请点击「带意见批准」提交');
  assert.equal(noteInput.focused, true);
  assert.equal(resolvePayloads.length, 0);

  // Clear note and click approve -> resolves with opt-b and closed status shows '已处理 · 批准所选方案'
  noteInput.value = '';
  noteInput.dispatch('input');
  approveBtn.click();
  await delay(40);
  assert.equal(resolvePayloads.length, 1);
  assert.equal(resolvePayloads[0]?.body.action, 'approve');
  assert.equal(resolvePayloads[0]?.body.optionId, 'opt-b');
  assert.equal(resolvePayloads[0]?.body.note, undefined);

  const closedCard1 = getCard(decApprove.id);
  assert.ok(closedCard1);
  assert.match(closedCard1.innerText, /已处理 · 批准所选方案/);

  // Open second decision and reject -> does NOT send optionId
  harness.dispatchHashChange(`#decision=${encodeURIComponent(decReject.id)}`);
  await delay(30);
  const card2 = getCard(decReject.id);
  assert.ok(card2);
  const selectedHint2 = card2.descendants().find(d => d.classList.contains('decision-selected-hint'));
  assert.equal(selectedHint2?.textContent, '当前选中：选项 1（推荐）：沿用现有缓存');
  const rejectBtn2 = card2.descendants().find(d => d.dataset.decisionAction === 'reject');
  const noteInput2 = card2.descendants().find(d => d.tagName === 'textarea');
  assert.ok(rejectBtn2 && noteInput2);
  noteInput2.value = '先补充容量评估';
  noteInput2.dispatch('input');
  rejectBtn2.click();
  await delay(40);
  assert.equal(resolvePayloads.length, 2);
  assert.equal(resolvePayloads[1]?.body.action, 'reject');
  assert.equal(resolvePayloads[1]?.body.optionId, undefined);
  assert.equal(resolvePayloads[1]?.body.note, '先补充容量评估');
});

test('SBAR product_rule_conflict card renders Endsley L1->L2->L2->L3, isolates Layer 2 audit drawer, merges artifacts, and enforces Cognitive Forcing across list, drawer, and Focus Inbox', async () => {
  const sbarConflict: DecisionInterrupt = {
    id: 'dec-sbar-conflict',
    projectId: 'proj-ot',
    businessTaskId: 'business:1097' as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'question',
    reviewStage: null,
    title: '固定框线高级规则判定语义确认',
    summary: 'Legacy fallback ignored',
    escalationReason: '命中第 3 级核心产品规则冲突，需人工统一口径',
    recommendation: '建议优先交由产品负责人裁决。',
    brief: {
      category: 'product_rule_conflict',
      situation: {
        observedPhenomenon: '在固定框线模式下，当仅超限点数超标而偏差总和未超标时，当前判定为 PASS 而待定工单期望判 FAIL。',
        scenarioCues: ['固定框线模式', '仅点数超限，偏差总和未超限'],
        businessContext: '影响同一场景下的 PASS/FAIL 结果与客户序列兼容性。',
      },
      contrastiveRootCause: {
        scenario: '同一测试序列：超限点数=5（超限），偏差总和=0.2（未超限）',
        currentBehavior: '要求超限点数与偏差总和同时超限才判 FAIL（AND）。',
        expectedBehavior: '待定工单口径主张任一项超限即判 FAIL（OR）。',
        divergence: '多条件组合逻辑是 AND 还是 OR 存在规格分歧。',
      },
      ibis: {
        issue: '固定框线多指标组合应维持 AND 还是改为 OR',
        positions: [
          {
            id: 'pos-and',
            label: '维持 AND 语义',
            stance: '保持全链路及序列用例既有口径一致',
            supportingEvidence: ['既有回归用例全部通过', '与浮窗拦截口径一致'],
            opposingEvidence: ['与工单引用测试主张不一致'],
          },
          {
            id: 'pos-or',
            label: '切换为 OR 短路',
            stance: '任一高级规则超限即判 FAIL',
            supportingEvidence: ['手工用例断言'],
            opposingEvidence: ['与现行序列用例直接互斥'],
          },
        ],
        unverifiedBoundaries: ['历史导出序列文件的向后兼容语义'],
        evidenceSnapshotAt: '2026-12-18T03:44:00Z',
      },
      audit: {
        escalationTier: '第 3 级核心产品规则冲突',
        codeSymbols: ['RangeLineJudgmentCriterion'],
        commitHashes: ['96befb35e'],
        testNames: ['S330016', 'LimitAndCurveNaNJudgmentRegressionTest'],
        sideEffects: ['切换口径将改变现有产线判定通过率'],
      },
      facts: [{ label: 'Issue', value: 'crysound/OpenTest#1097', mono: true }],
      changes: [{ label: 'Core', text: '保持既有判定实现不变直到定口' }],
      verification: [{ label: '既有回归', status: 'pass', detail: '14/14 passed' }],
      risks: [{ kind: 'open_question', text: '需确认是否保留历史兼容开关', severity: 'medium' }],
      recommendedOptionId: 'opt-and',
    },
    options: [
      {
        id: 'opt-and',
        title: '维持现行 AND 语义（推荐）',
        description: '维持现行 AND 语义',
        businessConsequence: '不破坏现有产线序列判定口径',
        engineeringConsequence: '零源码改动，补充说明后由产品确认关闭工单',
      },
      {
        id: 'opt-or',
        title: '切换为 OR 短路并重写基线',
        businessConsequence: '固定框线判定收紧，历史模板需重审',
        engineeringConsequence: '修改判定核心实现并更新多处回归单测',
      },
    ],
    artifacts: ['tasks/w-1097/investigation.md'],
    requestId: 'req-sbar-1097',
    version: 3,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1000,
    updatedAt: 5000,
  };

  // Legacy #1097-like persisted row WITHOUT precomputed presentation (exercises client fallback!)
  const legacyConflict: DecisionInterrupt = {
    id: 'dec-legacy-conflict',
    projectId: 'proj-ot',
    businessTaskId: 'business:legacy1097' as DecisionInterrupt['businessTaskId'],
    coordinatorId: 'coord-1',
    kind: 'review',
    reviewStage: 'plan',
    title: '#1097 固定框线超限点数与偏差总和判定规则冲突（AND vs OR）拍板',
    summary: '#1097 固定框线高级规则判定命中第 3 级核心产品规则冲突（AND vs OR），需拍板是否转派黄凯定口径',
    escalationReason: '命中第 3 级：RangeLineJudgmentCriterion 与 B040317 OR 主张正面冲突',
    recommendation: '推荐将 #1097 转派给黄凯（KyleHuangFromHZ）先定统一产品契约。',
    brief: {
      headline: '#1097 固定框线高级规则判定命中第 3 级核心产品规则冲突（AND vs OR），需拍板是否转派黄凯定口径',
      facts: [{ label: '现行实现', value: 'RangeLineJudgmentCriterion 提交 96befb35e', tone: 'warn' }],
      risks: [{ kind: 'side_effect', text: '未经确认改码会破坏 AutoTest 基线', severity: 'high' }],
      recommendedOptionId: 'opt-assign',
    },
    options: [
      { id: 'opt-assign', title: '转派黄凯定统一口径（推荐）' },
      { id: 'opt-or-fix', title: '直接按 B040317 改 OR' },
    ],
    artifacts: [],
    requestId: 'req-legacy-conflict',
    version: 1,
    status: 'open',
    supersededById: null,
    resolutionAction: null,
    resolutionOption: null,
    resolutionNote: null,
    resolvedChannel: null,
    resolvedActor: null,
    resolvedRef: null,
    resolvedAt: null,
    createdAt: 1000,
    updatedAt: 4500,
  };

  const resolvePayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
  const allDecs: DecisionInterrupt[] = [sbarConflict, legacyConflict];
  const businessTasks = [
    {
      id: 'business:1097',
      projectId: 'proj-ot',
      title: '固定框线高级规则判定语义确认',
      source: {
        kind: 'issue',
        repository: 'crysound/OpenTest',
        number: 1097,
        title: '原始 Issue 工单背景：用户反馈固定框线在仅超限点数超标时未判 FAIL，请核查产品规则口径。',
        url: 'https://github.com/crysound/OpenTest/issues/1097',
      },
      lifecycle: { kind: 'active', summary: 'Awaiting decision', at: 1000, authorTaskId: 'coord-1' },
      version: 1,
      trustLevel: 'auto',
      trustSource: 'project_default',
      openDecision: sbarConflict,
      recentDecisions: [sbarConflict],
      owner: { taskId: 'coord-1', title: 'Coordinator' },
      project: { id: 'proj-ot', name: 'OpenTest', directory: '/repo/opentest' },
      workers: [],
      counts: { taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 0, delivered: 0, terminated: 0 } },
      rollup: { status: 'attention', subLabel: '业务追问', rank: 5, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 }, note: '' },
      display: {
        refKey: '#1097',
        shortTitle: '固定框线判定语义确认',
        displayTitle: '#1097 固定框线高级规则判定语义确认',
        delivery: {
          links: [
            { url: 'https://github.com/crysound/OpenTest/issues/1097', label: '#1097' },
            { url: 'https://github.com/crysound/OpenTest/issues/1097#issuecomment-8899', label: '#1097 · 最新排查评论' },
          ],
        },
        artifacts: [
          { name: 'investigation.md', rawPath: 'tasks/w-1097/investigation.md', relativePath: 'tasks/w-1097/investigation.md', readable: true },
          { name: 'worker-evidence.md', rawPath: 'tasks/w-1097/worker-evidence.md', relativePath: 'tasks/w-1097/worker-evidence.md', readable: true },
        ],
      },
      updatedAt: 5000,
    },
    {
      id: 'business:legacy1097',
      projectId: 'proj-ot',
      title: '#1097 固定框线超限点数与偏差总和判定规则冲突（AND vs OR）拍板',
      source: { kind: 'manual', messageId: 'm-leg', chatId: 'c1', senderId: 'u1', text: '旧工单上下文', createdAt: 900 },
      lifecycle: { kind: 'active', summary: 'Awaiting review', at: 1000, authorTaskId: 'coord-1' },
      version: 1,
      trustLevel: 'auto',
      trustSource: 'project_default',
      openDecision: legacyConflict,
      recentDecisions: [legacyConflict],
      owner: { taskId: 'coord-1', title: 'Coordinator' },
      project: { id: 'proj-ot', name: 'OpenTest', directory: '/repo/opentest' },
      workers: [],
      counts: { taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 0, delivered: 0, terminated: 0 } },
      rollup: { status: 'attention', subLabel: '方案拍板', rank: 5, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 }, note: '' },
      updatedAt: 4500,
    },
  ];

  const harness = createHarness({
    csrfToken: 'b'.repeat(64),
    fetchHandler: async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            dataDir: '/data',
            now: 6000,
            runtime: null,
            intakeRulesConfigured: false,
            tasks: [],
            projects: [{ id: 'proj-ot', name: 'OpenTest', directory: '/repo/opentest', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
            businessTasks,
            unassociatedWorkers: [],
            openDecisions: allDecs.filter(d => d.status === 'open'),
            recentDecisions: allDecs,
            pendingNativeApprovals: [],
          }),
        };
      }
      if (url.startsWith('/api/v1/decisions/') && url.endsWith('/resolve')) {
        const body = JSON.parse(init?.body ?? '{}') as Record<string, unknown>;
        resolvePayloads.push({ url, body });
        const target = url.includes(sbarConflict.id) ? sbarConflict : legacyConflict;
        target.status = 'resolved';
        target.version += 1;
        target.resolutionAction = body.action as DecisionInterrupt['resolutionAction'];
        target.resolutionOption = (body.optionId as string | undefined) ?? null;
        target.resolutionNote = (body.note as string | undefined) ?? null;
        target.resolvedChannel = 'local_web';
        target.resolvedActor = 'loopback-owner';
        target.resolvedAt = 6100;
        target.updatedAt = 6100;
        return { ok: true, status: 200, json: async () => ({ outcome: 'resolved', decision: target }) };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });
  await delay(30);

  // 1. Urgent list cards for BOTH SBAR and legacy conflict decisions enforce Cognitive Forcing
  const urgentLane = harness.getEl('primary-pane').descendants().find(d => d.id === 'lane-urgent')!;
  for (const id of [sbarConflict.id, legacyConflict.id]) {
    const listCard = urgentLane.descendants().find(d => d.dataset.decisionId === id)!;
    assert.ok(listCard, `Expected list card for ${id}`);
    assert.match(listCard.innerText, /产品规则冲突/);
    assert.equal(listCard.descendants().some(d => Boolean(d.dataset.quickAnswerDecision)), false);
    assert.equal(listCard.descendants().some(d => Boolean(d.dataset.quickApproveDecision)), false);
    assert.equal(listCard.descendants().some(d => d.classList.contains('urgent-rec')), false);
    assert.equal(listCard.descendants().some(d => Boolean(d.dataset.decisionBadge)), false);
    assert.equal(listCard.descendants().some(d => d.classList.contains('trust-pill')), false);
    const inspectBtn = listCard.descendants().find(d => d.dataset.inspectDecision === id);
    assert.equal(inspectBtn?.textContent, '对比分歧并拍板');
  }
  // Redundant parent title suppressed on list card when identical to decision title
  const sbarListCard = urgentLane.descendants().find(d => d.dataset.decisionId === sbarConflict.id)!;
  assert.equal(sbarListCard.descendants().some(d => d.classList.contains('urgent-parent')), false);

  // 2. Open SBAR product_rule_conflict card -> verify L1->L2->L2->L3 order, inline context, merged artifacts, Layer 2 isolation, Cognitive Forcing
  sbarListCard.click();
  const decView = harness.getEl('decision-view');
  const sbarCard = decView.descendants().find(d => d.dataset.decisionCard === sbarConflict.id)!;
  assert.ok(sbarCard);
  const desc = sbarCard.descendants();

  // Header shows category badge & clickable #1097 link, NO v3 / trust-pill
  const headEl = desc.find(d => d.classList.contains('decision-card-head'))!;
  assert.match(headEl.innerText, /产品规则冲突/);
  assert.ok(headEl.descendants().some(d => d.tagName === 'a' && d.href === 'https://github.com/crysound/OpenTest/issues/1097' && d.textContent === '#1097 ↗'));
  assert.doesNotMatch(headEl.innerText, /\bv3\b|auto|supervised|manual/);

  // Exact DOM order on Layer 1: business-context -> situation -> contrastive -> ibis -> options -> recommendation-disclosure -> audit-drawer
  const idxCtx = desc.findIndex(d => d.dataset.decisionSection === 'business-context');
  const idxS = desc.findIndex(d => d.dataset.decisionSection === 'situation');
  const idxB = desc.findIndex(d => d.dataset.decisionSection === 'contrastive');
  const idxA = desc.findIndex(d => d.dataset.decisionSection === 'ibis');
  const idxR = desc.findIndex(d => d.dataset.decisionSection === 'options');
  const idxRec = desc.findIndex(d => d.dataset.decisionSection === 'recommendation-disclosure');
  const idxAudit = desc.findIndex(d => d.dataset.decisionSection === 'audit-drawer');
  assert.ok(idxCtx >= 0 && idxS > idxCtx && idxB > idxS && idxA > idxB && idxR > idxA && idxRec > idxR && idxAudit > idxR);

  // Inline business context strip has external comment link and collapsed original issue background
  const ctxEl = desc[idxCtx]!;
  assert.ok(ctxEl.descendants().some(d => d.tagName === 'a' && d.href.includes('#issuecomment-8899')));
  const srcInline = ctxEl.descendants().find(d => d.dataset.decisionSourceInline === 'true')!;
  assert.equal(srcInline.tagName, 'details');
  assert.equal(srcInline.open, false);
  assert.match(srcInline.innerText, /原始 Issue 工单背景/);

  // S section includes phenomenon & RPD scenario cues
  const sitEl = desc[idxS]!;
  assert.match(sitEl.innerText, /仅超限点数超标而偏差总和未超标/);
  assert.match(sitEl.innerText, /固定框线模式/);

  // B section contrasts current vs expected + divergence
  const bEl = desc[idxB]!;
  assert.match(bEl.innerText, /现行实现[\s\S]*AND/);
  assert.match(bEl.innerText, /预期口径[\s\S]*OR/);
  assert.match(bEl.innerText, /分叉根因[\s\S]*规格分歧/);

  // A section renders IBIS positions (pro + con), snapshot pill, and unverified boundaries
  const aEl = desc[idxA]!;
  assert.match(aEl.descendants().find(d => d.dataset.decisionSnapshot === 'true')?.textContent ?? '', /2026-12-18 03:44 UTC/);
  assert.match(aEl.innerText, /维持 AND 语义/);
  assert.match(aEl.innerText, /切换为 OR 短路/);
  assert.match(aEl.innerText, /支持证据/);
  assert.match(aEl.innerText, /反对 \/ 制约证据/);
  assert.match(aEl.descendants().find(d => d.dataset.decisionSection === 'unverified-boundaries')?.innerText ?? '', /历史导出序列文件的向后兼容语义/);

  // R section has Cognitive Forcing notice, L3 consequences, ZERO pre-selected options, ZERO 推荐 pills
  const rEl = desc[idxR]!;
  assert.ok(rEl.descendants().some(d => d.dataset.cognitiveForcing === 'true'));
  const optAnd = rEl.descendants().find(d => d.dataset.decisionOption === 'opt-and')!;
  const optOr = rEl.descendants().find(d => d.dataset.decisionOption === 'opt-or')!;
  assert.equal(optAnd.classList.contains('selected'), false);
  assert.equal(optAnd.getAttribute('aria-pressed'), 'false');
  assert.equal(optOr.classList.contains('selected'), false);
  assert.equal(optOr.getAttribute('aria-pressed'), 'false');
  assert.doesNotMatch(optAnd.innerText, /推荐/);
  assert.match(optAnd.innerText, /业务后果[\s\S]*不破坏现有产线序列判定口径/);
  assert.match(optAnd.innerText, /工程后果[\s\S]*零源码改动/);
  assert.equal(optAnd.descendants().some(d => d.classList.contains('decision-option-desc')), false);

  // Recommendation disclosure sits AFTER options and is collapsed by default
  const recDisclosure = desc[idxRec]!;
  assert.equal(recDisclosure.tagName, 'details');
  assert.equal(recDisclosure.open, false);
  assert.match(recDisclosure.innerText, /按需展开代理推荐意见/);

  // Merged unique artifacts (1 from decision + 1 unique from biz.display.artifacts = 2 chips total)
  const artChips = desc.filter(d => Boolean(d.dataset.artifactPath));
  assert.equal(artChips.length, 2);
  assert.ok(artChips.some(d => d.dataset.artifactPath === 'tasks/w-1097/investigation.md'));
  assert.ok(artChips.some(d => d.dataset.artifactPath === 'tasks/w-1097/worker-evidence.md'));

  // Layer 2 audit drawer collapsed by default and holds all raw technical/audit strings
  const auditDrawer = desc[idxAudit]!;
  assert.equal(auditDrawer.tagName, 'details');
  assert.equal(auditDrawer.open, false);
  const auditText = auditDrawer.innerText;
  for (const auditNeedle of [
    '第 3 级核心产品规则冲突',
    '命中第 3 级核心产品规则冲突，需人工统一口径',
    'RangeLineJudgmentCriterion',
    '96befb35e',
    'S330016',
    'LimitAndCurveNaNJudgmentRegressionTest',
    '切换口径将改变现有产线判定通过率',
    '14/14 passed',
    '保持既有判定实现不变直到定口',
    'crysound/OpenTest#1097',
  ]) {
    assert.ok(auditText.includes(auditNeedle), `Expected audit drawer to contain "${auditNeedle}"`);
  }
  const auditNodes = new Set([auditDrawer, ...auditDrawer.descendants()]);
  const layer1OnlyText = desc
    .filter(d => !auditNodes.has(d) && d.childNodes.length === 0)
    .map(d => d.textContent)
    .join('\n');
  for (const forbidden of [
    '第 3 级核心产品规则冲突',
    '命中第 3 级核心产品规则冲突，需人工统一口径',
    'RangeLineJudgmentCriterion',
    '96befb35e',
    'S330016',
    'LimitAndCurveNaNJudgmentRegressionTest',
    '切换口径将改变现有产线判定通过率',
    '14/14 passed',
    '保持既有判定实现不变直到定口',
  ]) {
    assert.equal(layer1OnlyText.includes(forbidden), false, `Layer 1 leaked raw audit string: ${forbidden}`);
  }

  // Question action bar under Cognitive Forcing blocks empty submit and has NO answer_recommended
  assert.equal(desc.some(d => d.dataset.decisionAction === 'answer_recommended'), false);
  const selectedHint = desc.find(d => d.classList.contains('decision-selected-hint'))!;
  assert.equal(selectedHint.textContent, '尚未选择方案 · 请先对比现象、根因与双方案代价后主动点选');
  const submitAnswerBtn = desc.find(d => d.dataset.decisionAction === 'answer')!;
  assert.equal(submitAnswerBtn.textContent, '提交拍板答复');
  submitAnswerBtn.click();
  assert.equal(harness.getEl('toast').textContent, '请先主动选择一个方案或填写明确拍板意见');
  assert.equal(resolvePayloads.length, 0);

  // Explicit click selects opt-or (neutral title, no （推荐）) and submits
  optOr.click();
  assert.equal(optOr.classList.contains('selected'), true);
  assert.equal(optOr.getAttribute('aria-pressed'), 'true');
  assert.equal(selectedHint.textContent, '当前选中：切换为 OR 短路并重写基线');
  submitAnswerBtn.click();
  await delay(40);
  assert.equal(resolvePayloads.length, 1);
  assert.equal(resolvePayloads[0]?.body.action, 'answer');
  assert.equal(resolvePayloads[0]?.body.optionId, 'opt-or');

  // 3. Switch to Focus Inbox mode -> legacy conflict review decision also has clean queue + Cognitive Forcing!
  harness.getEl('mode-focus-btn').click();
  await delay(20);
  const focusPane = harness.getEl('focus-inbox-pane');
  const queueBody = harness.getEl('rail-focus-body');
  const queueItem = queueBody.descendants().find(d => d.dataset.focusItemKey === `decision:${legacyConflict.id}`)!;
  assert.ok(queueItem);
  assert.match(queueItem.innerText, /产品规则冲突/);
  assert.doesNotMatch(queueItem.innerText, /自动档升级|含外部副作用|\bv1\b|auto/);

  const legacyCard = focusPane.descendants().find(d => d.dataset.decisionCard === legacyConflict.id)!;
  const legacyDesc = legacyCard.descendants();
  const legOptAssign = legacyDesc.find(d => d.dataset.decisionOption === 'opt-assign')!;
  const legOptOr = legacyDesc.find(d => d.dataset.decisionOption === 'opt-or-fix')!;
  const legApproveBtn = legacyDesc.find(d => d.dataset.decisionAction === 'approve')!;
  const legHint = legacyDesc.find(d => d.classList.contains('decision-selected-hint'))!;
  assert.equal(legOptAssign.classList.contains('selected'), false);
  assert.equal(legOptOr.classList.contains('selected'), false);
  assert.doesNotMatch(legOptAssign.innerText, /推荐/);
  assert.equal(legApproveBtn.textContent, '确认并批准所选方案');
  assert.equal(legHint.textContent, '尚未选择方案 · 请先对比现象、根因与双方案代价后主动点选');

  // Clicking approve without selecting an option is blocked
  legApproveBtn.click();
  assert.equal(harness.getEl('toast').textContent, '请先主动点击上方任一候选方案后再提交');
  assert.equal(resolvePayloads.length, 1);

  // Explicitly select opt-assign -> hint uses neutral title without （推荐）, approve button stays '确认并批准所选方案'
  legOptAssign.click();
  assert.equal(legHint.textContent, '当前选中：转派黄凯定统一口径');
  assert.equal(legApproveBtn.textContent, '确认并批准所选方案');
  legApproveBtn.click();
  await delay(40);
  assert.equal(resolvePayloads.length, 2);
  assert.equal(resolvePayloads[1]?.body.action, 'approve');
  assert.equal(resolvePayloads[1]?.body.optionId, 'opt-assign');
  assert.match(focusPane.innerText, /待拍板事项已全部清零/);
  assert.doesNotMatch(focusPane.innerText, /Attention Set/);
});

test('workspace statechart enforces mutual exclusivity across Focus and Panorama modes, switches master-detail rail, and isolates coordinator header', async () => {
  const coordTask = {
    id: 'coord-iso-1',
    projectId: 'proj-iso',
    role: 'coordinator',
    title: '系统提示词泄漏测试 #999',
    sourceUrl: 'https://github.com/crysound/OpenTest/issues/999',
    status: 'running',
    executionStatus: 'running',
    requests: [],
    recovery: { attempts: 0, lastError: null },
    operational: { status: 'running', subLabel: '运行中', rank: 3, guidance: null },
    display: { refKey: '#999', shortTitle: '系统提示词泄漏测试', fullTitle: '#999 系统提示词泄漏测试' },
    updatedAt: 2000,
  };
  const openDec = {
    id: 'dec-mutex-1',
    projectId: 'proj-iso',
    businessTaskId: 'business:mutex-1',
    coordinatorId: 'coord-iso-1',
    kind: 'question',
    title: '确认互斥切换',
    summary: '确保不出现上下劈屏',
    recommendation: '',
    options: [{ id: 'opt-1', title: '确认' }],
    artifacts: [],
    requestId: 'req-m-1',
    version: 1,
    status: 'open',
    updatedAt: 2500,
  };
  const nativeAppr = {
    id: 'native:w-1:ep1:req-1',
    requestId: 'req-1',
    taskId: 'w-1',
    taskTitle: '执行校验脚本',
    projectId: 'proj-iso',
    businessTaskId: null,
    kind: 'approval',
    prompt: '允许运行校验？',
    method: 'item/commandExecution/requestApproval',
    updatedAt: 2600,
  };
  const bizTask = {
    id: 'business:mutex-1',
    projectId: 'proj-iso',
    title: '互斥验证任务',
    source: { kind: 'manual', text: '互斥验证任务', createdAt: 1000 },
    lifecycle: { kind: 'active', summary: '待拍板', at: 1000, authorTaskId: 'coord-iso-1' },
    version: 1,
    trustLevel: 'supervised',
    trustSource: 'project_default',
    openDecision: openDec,
    recentDecisions: [openDec],
    owner: { taskId: 'coord-iso-1', title: 'Coord' },
    project: { id: 'proj-iso', name: 'OpenTest', directory: '/repo' },
    workers: [],
    counts: {
      taskStatus: { pending: 0, running: 0, idle: 0, paused: 0, failed: 0 },
      executionStatus: { unbound: 0, idle: 0, running: 0, completed: 0, interrupted: 0, failed: 0, unknown: 0 },
      formalCompletion: { open: 0, delivered: 0, terminated: 0 },
    },
    rollup: { status: 'attention', subLabel: '待拍板', rank: 5, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 0 }, note: '' },
    updatedAt: 2500,
  };

  let includeQueue = true;
  const harness = createHarness({
    csrfToken: null,
    fetchHandler: async (url: string) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            dataDir: '/data',
            now: 3000,
            runtime: null,
            intakeRulesConfigured: false,
            tasks: [coordTask],
            projects: [{ id: 'proj-iso', name: 'OpenTest', directory: '/repo', coordinatorTaskId: 'coord-iso-1', members: [], tasks: [coordTask] }],
            businessTasks: includeQueue ? [bizTask] : [],
            unassociatedWorkers: [],
            openDecisions: includeQueue ? [openDec] : [],
            recentDecisions: includeQueue ? [openDec] : [],
            pendingNativeApprovals: includeQueue ? [nativeAppr] : [],
            deliveryQueues: [{ projectId: 'proj-iso', totalPendingCount: 2, readyGroupCount: 1 }],
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ task: coordTask, threadId: 'thr-coord', cursor: 'ep:1', history: { kind: 'available' }, timeline: [], inputs: [], outputs: [], diagnostics: [] }),
      };
    },
  });
  await delay(30);

  // Enter Focus Queue mode: master-detail switches rail body & hides drawer + welcome card
  harness.getEl('mode-focus-btn').click();
  assert.equal(harness.getEl('rail-panorama-body').hidden, true);
  assert.equal(harness.getEl('rail-focus-body').hidden, false);
  assert.equal(harness.getEl('focus-inbox-pane').hidden, false);
  assert.equal(harness.getEl('inspector-drawer').hidden, true);
  assert.equal(harness.getEl('workspace-empty').hidden, true);
  // Native approval row translates raw method into Chinese
  assert.match(harness.getEl('rail-focus-body').innerText, /命令行执行授权/);
  assert.doesNotMatch(harness.getEl('rail-focus-body').innerText, /item\/commandExecution\/requestApproval/);

  // Cross-mode guard: selectEntity while in Focus Mode switches cleanly back to Panorama (never split vertically)
  await harness.run('selectEntity("actor", "coord-iso-1")');
  await delay(20);
  assert.equal(harness.getEl('focus-inbox-pane').hidden, true);
  assert.equal(harness.getEl('rail-panorama-body').hidden, false);
  assert.equal(harness.getEl('rail-focus-body').hidden, true);
  assert.equal(harness.getEl('inspector-drawer').hidden, false);
  assert.equal(harness.getEl('workspace-empty').hidden, true);

  // Coordinator header isolation: never leaks refKey #999 or issue title/source link
  assert.equal(harness.getEl('task-title').textContent, 'OpenTest · 项目协调者');
  assert.doesNotMatch(harness.getEl('task-title').textContent, /#999|系统提示词泄漏测试/);
  assert.equal(harness.getEl('source-link').hidden, true);

  // Focus Zero state shows clean Chinese copy + 3-card pulse summary and auto-collapses rail
  includeQueue = false;
  await harness.run('refresh(true)');
  harness.getEl('mode-focus-btn').click();
  await delay(20);
  assert.equal(harness.getEl('rail').classList.contains('collapsed'), true);
  assert.equal(harness.getEl('focus-inbox-pane').hidden, false);
  assert.equal(harness.getEl('inspector-drawer').hidden, true);
  assert.match(harness.getEl('focus-inbox-pane').innerText, /待拍板事项已全部清零/);
  assert.match(harness.getEl('focus-inbox-pane').innerText, /运行中任务/);
  assert.match(harness.getEl('focus-inbox-pane').innerText, /待合批队列/);
  assert.match(harness.getEl('focus-inbox-pane').innerText, /在线协调者/);
});
