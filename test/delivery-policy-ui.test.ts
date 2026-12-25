import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { Script, createContext, runInContext } from 'node:vm';
import { loadConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { createIntakeRulesController } from '../src/dashboard/intake-rules.js';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { startDashboard } from '../src/dashboard/server.js';
import { DEFAULT_DELIVERY_POLICY, type DeliveryPolicy } from '../src/domain.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { testExecution } from './test-config.js';

class MockDomElement {
  private _children: MockDomElement[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  checked = false;
  hidden = false;
  disabled = false;
  open = false;
  type = '';
  min = '';
  max = '';
  step = '';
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
        out.push(...child._children);
        child._children = [];
      } else {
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
    this.dispatch('click', { stopPropagation() {}, preventDefault() {} });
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
  querySelectorAll(selector: string): MockDomElement[] {
    const attrMatch = /^\[data-([a-z-]+)\]$/.exec(selector);
    if (!attrMatch) return [];
    const key = attrMatch[1]!.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
    return this.descendants().filter(el => key in el.dataset);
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

function extractLocalCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag in HTML');
  return match[1];
}

function createHarness(options: {
  csrfToken?: string | null;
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
  getEl('intake-confirm-overlay').hidden = true;
  getEl('intake-unsaved-overlay').hidden = true;
  getEl('intake-stale-bar').hidden = true;
  getEl('delivery-queue-strip').hidden = true;
  getEl('intake-editor-delivery').hidden = true;
  getEl('intake-preview-delivery').hidden = true;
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
      location: { hash: '', search: '' },
      addEventListener() {},
      removeEventListener() {},
      setInterval() { return 1; },
      setTimeout(fn: () => void) { fn(); return 1; },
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

  const resolveEl = (id: string): MockDomElement => findByIdInTree(id) ?? getEl(id);

  runInContext(dashboardScript, context);
  return { getEl: resolveEl, streams };
}

test('rendered dashboard HTML includes delivery policy tabs & queue strip while passing strict CSP', async t => {
  assert.doesNotThrow(() => new Function(dashboardScript));
  assert.doesNotThrow(() => new Script(dashboardScript));
  assert.doesNotMatch(dashboardScript, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/);
  assert.doesNotMatch(dashboardHtml, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(dashboardHtml, /<style\b/i);

  const root = await mkdtemp(join(tmpdir(), 'agent-delivery-html-'));
  const dashboard = await startDashboard({ dataDir: join(root, 'data'), port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await dashboard.close();
    await rm(root, { recursive: true, force: true });
  });

  const res = await fetch(dashboard.url + '/');
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /style-src 'self'/);

  const html = await res.text();
  assert.match(html, /id="delivery-queue-strip"/);
  assert.match(html, /id="intake-tab-intake"/);
  assert.match(html, /id="intake-tab-delivery"/);
  assert.match(html, /id="intake-editor-delivery"/);
  assert.match(html, /id="intake-delivery-editor"/);
  assert.match(html, /id="intake-preview-delivery"/);
  assert.match(html, /id="intake-delivery-preview-body"/);
  assert.match(html, /id="delivery-restore-defaults-btn"/);
  assert.match(dashboardCss, /\.delivery-queue-strip/);
  assert.match(dashboardCss, /\.intake-modal-tabbar/);
  assert.match(dashboardCss, /\.delivery-policy-card/);
});

test('delivery policy modal tab edits fields, validates bounds & duplicates, simulates queue impact, resets, and saves delivery-only payload', async () => {
  const savedDelivery: DeliveryPolicy = structuredClone(DEFAULT_DELIVERY_POLICY);
  const putPayloads: unknown[] = [];

  const baseRepo = {
    name: 'crysound/OpenTest',
    criteria: {
      states: ['open'],
      assigneesAny: ['dev'],
      taskTypes: ['bug'],
      labelsAll: [],
      labelsAny: [],
      labelsNone: ['needs-qa'],
      nativeTypes: { Bug: 'bug' },
      typeLabels: { bug: 'bug' },
    },
  };

  const pendingQueue = {
    projectId: 'opentest',
    projectName: 'OpenTest',
    coordinatorTaskId: 'coord-1',
    policy: savedDelivery,
    totalPendingCount: 2,
    readyGroupCount: 0,
    groups: [{
      projectId: 'opentest',
      coordinatorTaskId: 'coord-1',
      repository: 'crysound/OpenTest',
      maxOpenPrs: null,
      triggerStatus: 'accumulating',
      triggerReason: '积攒中（2/3 项，已等待 4/10 分钟）',
      batchSize: 3,
      maxWaitMinutes: 10,
      maxIssuesPerPr: 5,
      oldestWaitMinutes: 4,
      items: [
        {
          businessTaskId: 'business:101',
          projectId: 'opentest',
          repository: 'crysound/OpenTest',
          issueNumber: 101,
          title: 'Fix audio buffer',
          trustLevel: 'auto',
          waitingSince: 1_000,
          waitingMinutes: 4,
          isUrgentException: false,
          matchedUrgentLabels: [],
          latestWorkerId: 'w-1',
          latestWorkerSummary: 'Done',
          completionSummary: 'Done',
          deliveryReferences: [],
        },
        {
          businessTaskId: 'business:102',
          projectId: 'opentest',
          repository: 'crysound/OpenTest',
          issueNumber: 102,
          title: 'Fix layout clip',
          trustLevel: 'auto',
          waitingSince: 1_200,
          waitingMinutes: 2,
          isUrgentException: false,
          matchedUrgentLabels: [],
          latestWorkerId: 'w-2',
          latestWorkerSummary: 'Done',
          completionSummary: 'Done',
          deliveryReferences: [],
        },
      ],
    }],
  };

  const harness = createHarness({
    csrfToken: 'a'.repeat(64),
    fetchHandler: async (url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            intakeRulesConfigured: true,
            tasks: [],
            projects: [{ id: 'opentest', name: 'OpenTest', directory: '/repo', coordinatorTaskId: 'coord-1', members: [], tasks: [] }],
            businessTasks: [],
            unassociatedWorkers: [],
            openDecisions: [],
            recentDecisions: [],
            pendingNativeApprovals: [],
            deliveryQueues: [pendingQueue],
            now: 5_000,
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
              name: 'OpenTest',
              repositories: [baseRepo],
              delivery: savedDelivery,
              stats: { totalObserved: 4, trackedCount: 2, filteredCount: 2, pullRequestsSkipped: 0 },
              suggestions: { assignees: ['dev'], labels: ['bug'], nativeTypes: ['Bug'], repositories: ['crysound/OpenTest'] },
              preview: {
                projectId: 'opentest',
                totalObserved: 4,
                pullRequestsSkipped: 0,
                alreadyTracked: 2,
                totalMatchingCount: 2,
                wouldNewlyMatchCount: 0,
                wouldNewlyMatchSamples: [],
                filteredCount: 2,
                filteredReasons: {},
                warnings: [],
              },
            }],
          }),
        };
      }
      if (url === '/api/intake-rules' && init?.method === 'PUT') {
        const parsed = JSON.parse(init.body ?? '{}');
        putPayloads.push(parsed);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            triggeredCollection: false,
            notifiedCoordinator: true,
            note: '验证与批量合入策略已写入本地配置并热生效，已即时同步至项目协调者。',
            project: {
              id: 'opentest',
              name: 'OpenTest',
              repositories: [baseRepo],
              delivery: parsed.delivery,
              stats: { totalObserved: 4, trackedCount: 2, filteredCount: 2, pullRequestsSkipped: 0 },
              suggestions: { assignees: ['dev'], labels: ['bug'], nativeTypes: ['Bug'], repositories: ['crysound/OpenTest'] },
              preview: {
                projectId: 'opentest',
                totalObserved: 4,
                pullRequestsSkipped: 0,
                alreadyTracked: 2,
                totalMatchingCount: 2,
                wouldNewlyMatchCount: 0,
                wouldNewlyMatchSamples: [],
                filteredCount: 2,
                filteredReasons: {},
                warnings: [],
              },
            },
          }),
        };
      }
      throw new Error('Unexpected fetch: ' + url);
    },
  });

  await delay(20);
  const { getEl } = harness;

  // Open modal and switch to delivery tab
  getEl('intake-rules-btn').click();
  await delay(20);
  assert.equal(getEl('intake-editor-intake').hidden, false);
  assert.equal(getEl('intake-editor-delivery').hidden, true);

  getEl('intake-tab-delivery').click();
  assert.equal(getEl('intake-editor-intake').hidden, true);
  assert.equal(getEl('intake-editor-delivery').hidden, false);
  assert.equal(getEl('intake-preview-delivery').hidden, false);
  assert.equal(getEl('intake-tab-delivery').getAttribute('aria-selected'), 'true');
  assert.equal(getEl('intake-save-btn').disabled, true);

  // Edit batchSize = 2 -> dirty + live simulation shows 2 items immediately meet trigger!
  const batchInput = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryField === 'batchSize')!;
  assert.ok(batchInput);
  batchInput.value = '2';
  batchInput.dispatch('input');
  assert.equal(getEl('intake-dirty-pill').hidden, false);
  assert.equal(getEl('intake-tab-dot-delivery').hidden, false);
  assert.equal(getEl('intake-save-btn').disabled, false);
  assert.match(getEl('intake-delivery-preview-body').innerText, /3 单 → 2 单/);
  assert.match(getEl('intake-delivery-preview-body').innerText, /立即触发合批（已满 2\/2 单）/);

  // Test invalid batchSize blocks save
  batchInput.value = '1';
  batchInput.dispatch('input');
  assert.equal(getEl('intake-save-btn').disabled, true);
  assert.match(getEl('intake-delivery-preview-body').innerText, /2～10/);
  batchInput.value = '2';
  batchInput.dispatch('input');
  assert.equal(getEl('intake-save-btn').disabled, false);

  // Test PR mode, repo quota validation (invalid format + duplicate), and urgent label dedup
  const hybridBtn = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryPrMode === 'hybrid_on_quota')!;
  assert.ok(hybridBtn);
  hybridBtn.click();

  getEl('delivery-add-quota-btn').click();
  const repoInput0 = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryRepoIdx === '0')!;
  repoInput0.value = 'not-a-repo';
  repoInput0.dispatch('input');
  assert.equal(getEl('intake-save-btn').disabled, true);
  assert.match(getEl('intake-delivery-preview-body').innerText, /owner\/repo/);

  repoInput0.value = 'crysound/OpenTest';
  repoInput0.dispatch('input');
  assert.equal(getEl('intake-save-btn').disabled, false);

  // Duplicate repo quota must block save
  getEl('delivery-add-quota-btn').click();
  const repoInput1 = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryRepoIdx === '1')!;
  repoInput1.value = 'CrySound/opentest';
  repoInput1.dispatch('input');
  assert.equal(getEl('intake-save-btn').disabled, true);
  assert.match(getEl('intake-delivery-preview-body').innerText, /重复/);

  const rmQuota1 = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryRemoveQuota === '1')!;
  rmQuota1.click();
  assert.equal(getEl('intake-save-btn').disabled, false);

  // Add urgent label (duplicate 'p0' ignored, new 'blocker' added)
  const urgentInput = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryFocus === 'urgentInput')!;
  const addUrgentBtn = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryAddUrgent === '1')!;
  urgentInput.value = 'p0';
  addUrgentBtn.click();
  assert.match(getEl('toast').textContent, /已存在/);
  urgentInput.value = 'blocker';
  addUrgentBtn.click();

  // Reset restores saved state cleanly
  getEl('intake-reset-btn').click();
  assert.equal(getEl('intake-save-btn').disabled, true);
  assert.equal(getEl('intake-dirty-pill').hidden, true);

  // Make final clean edit and save directly (no high-risk modal since intake repos did not change!)
  const batchAfterReset = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryField === 'batchSize')!;
  batchAfterReset.value = '2';
  batchAfterReset.dispatch('input');
  const maxWaitInput = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryField === 'maxWaitMinutes')!;
  maxWaitInput.value = '15';
  maxWaitInput.dispatch('input');
  const remoteBtn = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryTarget === 'remote_only')!;
  remoteBtn.click();

  getEl('intake-save-btn').click();
  await delay(20);

  assert.equal(getEl('intake-confirm-overlay').hidden, true, 'Delivery-only save must skip intake high-risk confirm');
  assert.equal(putPayloads.length, 1);
  const sent = putPayloads[0] as { projectId: string; repositories?: unknown; delivery: DeliveryPolicy };
  assert.equal(sent.projectId, 'opentest');
  assert.equal(sent.repositories, undefined);
  assert.equal(sent.delivery.verification.batchSize, 2);
  assert.equal(sent.delivery.verification.maxWaitMinutes, 15);
  assert.equal(sent.delivery.verification.targetPreference, 'remote_only');
  assert.equal(getEl('intake-save-btn').disabled, true);
  assert.match(getEl('intake-modal-banner').textContent, /即时同步至项目协调者/);

  // Dirty close guard triggers on delivery-only changes too
  const linesInput = getEl('intake-delivery-editor').descendants().find(d => d.dataset.deliveryField === 'maxLinesPerPr')!;
  linesInput.value = '900';
  linesInput.dispatch('input');
  getEl('intake-modal-close').click();
  assert.equal(getEl('intake-unsaved-overlay').hidden, false);
  getEl('intake-unsaved-discard').click();
  assert.equal(getEl('intake-modal-backdrop').hidden, true);
});

test('delivery queue strip renders empty bar, batch/split actions against real server, SSE policy_updated refresh, and read-only lock', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-delivery-ui-e2e-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  await writeFile(configPath, JSON.stringify({
    dataDir: './data',
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'opentest',
      name: 'OpenTest',
      directory: './workspace',
      repositories: [{ name: 'crysound/OpenTest', criteria: { states: ['open'], assigneesAny: ['dev'], taskTypes: ['bug'] } }],
      delivery: {
        verification: { mode: 'batch', batchSize: 3, maxWaitMinutes: 10, urgentLabels: ['P0'] },
        pr: { mode: 'batch', repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }] },
      },
    }],
  }, null, 2));

  const config = await loadConfig(configPath);
  const github = new GitHubFake();
  github.sources = [
    issue(601, { repository: 'crysound/OpenTest', assignees: ['dev'], labels: ['bug', 'P0'], nativeType: 'Bug', title: 'Urgent crash' }),
    issue(602, { repository: 'crysound/OpenTest', assignees: ['dev'], labels: ['bug'], nativeType: 'Bug', title: 'Normal UI tweak' }),
  ];
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.commandPort(),
    getProjectConfigs: () => config.projects,
    dataDir: config.dataDir,
    host: '127.0.0.1',
    port: 0,
    intakeRules: createIntakeRulesController({
      config,
      configPath,
      hasGitHubToken: true,
      onSaved: async event => {
        if (event.deliveryChanged) {
          const notifiedCoordinator = await loop.notifyDeliveryPolicyUpdated(event.projectId, event.delivery);
          return { notifiedCoordinator };
        }
        return undefined;
      },
    }),
  });
  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.routing('opentest')!.coordinatorTaskId;
  const html = await (await fetch(dashboard.url + '/')).text();
  const csrfToken = extractLocalCsrfToken(html);

  let snapshotCalls = 0;
  const liveProxyFetch = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
    if (url === '/api/snapshot') snapshotCalls++;
    const res = await fetch(dashboard.url + url, {
      method: init?.method ?? 'GET',
      headers: init?.headers,
      body: init?.body,
    });
    return { ok: res.ok, status: res.status, json: async () => res.json() };
  };

  // 1. Empty state (totalPendingCount === 0): compact bar + "调整规则" opens delivery tab directly
  const emptyHarness = createHarness({ csrfToken, fetchHandler: liveProxyFetch });
  await delay(40);
  const stripEmpty = emptyHarness.getEl('delivery-queue-strip');
  assert.equal(stripEmpty.hidden, false);
  assert.match(stripEmpty.innerText, /批验 · 批量PR · 满3单\/10m/);
  assert.match(stripEmpty.innerText, /待合批 0/);
  const adjustBtn = stripEmpty.descendants().find(d => d.dataset.deliveryOpenPolicy === 'opentest');
  assert.ok(adjustBtn);
  adjustBtn.click();
  await delay(30);
  assert.equal(emptyHarness.getEl('intake-modal-backdrop').hidden, false);
  assert.equal(emptyHarness.getEl('intake-editor-delivery').hidden, false);
  emptyHarness.getEl('intake-modal-close').click();

  // Seed two completed business tasks awaiting verification/PR delivery
  const biz601 = loop.store.projects.createBusinessTask('opentest', coordId, {
    kind: 'issue',
    issueId: 'issue-601',
    repository: 'crysound/OpenTest',
    number: 601,
    url: 'https://github.com/crysound/OpenTest/issues/601',
    title: 'Urgent crash',
  }, { trustLevel: 'auto' });
  const biz602 = loop.store.projects.createBusinessTask('opentest', coordId, {
    kind: 'issue',
    issueId: 'issue-602',
    repository: 'crysound/OpenTest',
    number: 602,
    url: 'https://github.com/crysound/OpenTest/issues/602',
    title: 'Normal UI tweak',
  }, { trustLevel: 'auto' });
  for (const [idx, biz] of [biz601, biz602].entries()) {
    const worker = loop.store.actors.createWorker({
      id: `worker-ui-${idx + 1}`,
      projectId: 'opentest',
      sourceId: `dispatch:ui-${idx + 1}`,
      prompt: `Fix ${biz.title}`,
      dispatchedAt: Date.now(),
      dispatchRequestId: `req-ui-${idx + 1}`,
      dispatchedByActorId: coordId,
      contextDirectory: join(config.dataDir, 'tasks', `worker-ui-${idx + 1}`),
      skillPath: null,
      execution: testExecution.worker,
      businessTaskId: biz.id,
      issueId: biz.source.kind === 'issue' ? biz.source.issueId : undefined,
      createdAt: Date.now(),
    });
    loop.store.projects.assignBusinessTask('opentest', biz.id, worker.id, coordId);
    loop.store.actors.saveTask({ ...worker, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });
    await loop.projectAction(coordId, {
      action: 'complete_task',
      requestId: `complete-ui-${idx + 1}`,
      taskId: worker.id,
      outcome: 'delivered',
      deliveryReady: true,
      summary: `Done ${biz.title}`,
      deliveryReferences: [`OpenTest main commit abcdef${idx}`],
    });
  }

  // 2. Active queue rendering + collapse + task selection + trigger_batch + split_single + SSE policy_updated
  const activeHarness = createHarness({ csrfToken, fetchHandler: liveProxyFetch });
  await delay(50);
  const strip = activeHarness.getEl('delivery-queue-strip');
  assert.equal(strip.hidden, false);
  assert.match(strip.innerText, /待合批验收 \/ PR 队列/);
  assert.match(strip.innerText, /OpenTest/);
  assert.match(strip.innerText, /PR上限 2/);
  assert.match(strip.innerText, /攒批中 1\/3/);
  assert.match(strip.innerText, /#601/);
  assert.match(strip.innerText, /紧急例外: P0/);
  assert.match(strip.innerText, /#602/);

  // Clicking #602 selects business task in workspace drawer
  const link602 = strip.descendants().find(d => d.tagName === 'button' && d.dataset.selectBusiness === biz602.id);
  assert.ok(link602);
  link602.click();
  await delay(20);
  assert.equal(activeHarness.getEl('inspector-drawer').hidden, false);

  // Collapse and expand toggle
  const collapseBtn = strip.descendants().find(d => d.classList.contains('delivery-collapse-btn'));
  assert.ok(collapseBtn);
  assert.equal(collapseBtn.getAttribute('aria-expanded'), 'true');
  collapseBtn.click();
  const collapsedBtn = strip.descendants().find(d => d.classList.contains('delivery-collapse-btn'))!;
  const collapsedBody = strip.descendants().find(d => d.classList.contains('delivery-queue-body'))!;
  assert.equal(collapsedBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(collapsedBody.hidden, true);
  collapsedBtn.click();
  const expandedBtn = strip.descendants().find(d => d.classList.contains('delivery-collapse-btn'))!;
  const expandedBody = strip.descendants().find(d => d.classList.contains('delivery-queue-body'))!;
  assert.equal(expandedBtn.getAttribute('aria-expanded'), 'true');
  assert.equal(expandedBody.hidden, false);

  // Trigger split_single action on #601 first (leaves #602 queued)
  const mailboxBefore = loop.store.mailbox.inputs(coordId).length;
  const splitBtn = strip.descendants().find(d => d.dataset.deliverySplit === biz601.id);
  assert.ok(splitBtn && !splitBtn.disabled);
  splitBtn.click();
  await delay(50);
  const mailboxAfterSplit = loop.store.mailbox.inputs(coordId);
  assert.equal(mailboxAfterSplit.length, mailboxBefore + 1);
  assert.match(mailboxAfterSplit[mailboxAfterSplit.length - 1]!.message.text, /单条拆分/);

  // Re-queue #601 so batch trigger bundles both #601 and #602, then refresh via SSE event
  const v601 = loop.store.projects.getBusinessTask('opentest', biz601.id).version;
  await loop.projectAction(coordId, {
    action: 'set_business_task_lifecycle',
    requestId: 'requeue-ui-601',
    businessTaskId: biz601.id,
    expectedVersion: v601,
    lifecycle: { kind: 'active', deliveryState: 'queued', summary: 'Returned to batch queue' },
  });
  activeHarness.streams[0]!.emit('control', { kind: 'policy_updated', projectId: 'opentest' });
  await delay(50);

  // Trigger batch action hits real backend, enqueues coordinator directive, and clears pending queue
  const batchBtn = strip.descendants().find(d => d.dataset.deliveryBatch === 'opentest:crysound/OpenTest');
  assert.ok(batchBtn && !batchBtn.disabled);
  batchBtn.click();
  await delay(50);
  assert.match(activeHarness.getEl('toast').textContent, /批量验收|合入/);
  const mailboxAfterBatch = loop.store.mailbox.inputs(coordId);
  assert.equal(mailboxAfterBatch.length, mailboxBefore + 2);
  assert.match(mailboxAfterBatch[mailboxAfterBatch.length - 1]!.message.text, /#601/);
  assert.match(mailboxAfterBatch[mailboxAfterBatch.length - 1]!.message.text, /#602/);
  assert.match(strip.innerText, /待合批 0/);

  // Re-queue #601 and #602 for read-only & double-click guard UI assertions
  for (const [idx, biz] of [biz601, biz602].entries()) {
    const v = loop.store.projects.getBusinessTask('opentest', biz.id).version;
    await loop.projectAction(coordId, {
      action: 'set_business_task_lifecycle',
      requestId: `requeue-ui-ro-${idx + 1}`,
      businessTaskId: biz.id,
      expectedVersion: v,
      lifecycle: { kind: 'active', deliveryState: 'queued', summary: 'Re-queued for UI check' },
    });
  }

  // SSE policy_updated triggers snapshot refresh
  const callsBeforeSse = snapshotCalls;
  assert.ok(activeHarness.streams[0]);
  activeHarness.streams[0].emit('control', { kind: 'policy_updated', projectId: 'opentest' });
  await delay(40);
  assert.ok(snapshotCalls > callsBeforeSse, 'Expected policy_updated SSE event to refresh snapshot');

  // 3. Read-only client disables batch & split buttons with local-only tooltip
  const roHarness = createHarness({ csrfToken: null, fetchHandler: liveProxyFetch });
  await delay(50);
  const roStrip = roHarness.getEl('delivery-queue-strip');
  const roBatchBtn = roStrip.descendants().find(d => d.dataset.deliveryBatch === 'opentest:crysound/OpenTest');
  const roSplitBtn = roStrip.descendants().find(d => d.dataset.deliverySplit === biz601.id);
  assert.ok(roBatchBtn && roBatchBtn.disabled);
  assert.match(roBatchBtn.title, /127\.0\.0\.1|局域网只读/);
  assert.ok(roSplitBtn && roSplitBtn.disabled);
  assert.match(roSplitBtn.title, /127\.0\.0\.1|局域网只读/);

  // 4. Project filter hides non-matching project queue and double-click guard blocks concurrent batch POSTs
  let slowPostCount = 0;
  let resolveSlowPost!: () => void;
  const slowPostPromise = new Promise<void>(resolve => {
    resolveSlowPost = resolve;
  });
  const guardHarness = createHarness({
    csrfToken,
    fetchHandler: async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      if (url === '/api/v1/projects/opentest/delivery-actions' && init?.method === 'POST') {
        slowPostCount++;
        await slowPostPromise;
        return {
          ok: true,
          status: 202,
          json: async () => ({ ok: true, accepted: true, summary: '已向协调者发送批量指令' }),
        };
      }
      return liveProxyFetch(url, init);
    },
  });
  await delay(50);
  const guardStrip = guardHarness.getEl('delivery-queue-strip');
  assert.equal(guardStrip.hidden, false);

  // Filter to non-matching project -> strip hides cleanly; clear filter -> reappears
  const projFilter = guardHarness.getEl('project-filter');
  projFilter.value = 'other-project';
  projFilter.dispatch('change');
  assert.equal(guardStrip.hidden, true);
  projFilter.value = '';
  projFilter.dispatch('change');
  assert.equal(guardStrip.hidden, false);

  const gBatchBtn = guardStrip.descendants().find(d => d.dataset.deliveryBatch === 'opentest:crysound/OpenTest')!;
  gBatchBtn.click();
  // Button immediately flips to loading & disabled while in-flight
  const busyBtn = guardStrip.descendants().find(d => d.dataset.deliveryBatch === 'opentest:crysound/OpenTest')!;
  assert.equal(busyBtn.disabled, true);
  assert.equal(busyBtn.textContent, '发车中…');
  busyBtn.click();
  assert.equal(slowPostCount, 1, 'Double click while in-flight must not send duplicate POST');
  resolveSlowPost();
  await delay(40);
  const restoredBtn = guardStrip.descendants().find(d => d.dataset.deliveryBatch === 'opentest:crysound/OpenTest')!;
  assert.equal(restoredBtn.disabled, false);
  assert.equal(restoredBtn.textContent, '立即合批发车');
});

test('delivery policy modal edits PR author quota scope & draft filter, and queue strip renders author quota, blockers, and cross-repo badges', async () => {
  let savedPayload: unknown = null;
  const mockDelivery = structuredClone(DEFAULT_DELIVERY_POLICY);
  mockDelivery.pr.openPrScope = 'authors';
  mockDelivery.pr.openPrAuthors = ['yangdekun2026'];
  mockDelivery.pr.excludeDraftPrs = true;
  mockDelivery.pr.repoOpenPrLimits = [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }];

  const harness = createHarness({
    csrfToken: 'local-csrf',
    fetchHandler: async (url, init) => {
      if (url === '/api/snapshot') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            now: Date.now(),
            intakeRulesConfigured: true,
            remoteNodesConfigured: false,
            tasks: [],
            projects: [{ id: 'opentest', name: 'OpenTest', directory: '/repo', coordinatorTaskId: 'coord-1', repositories: ['crysound/OpenTest'] }],
            businessTasks: [],
            unassociatedWorkers: [],
            openDecisions: [],
            recentDecisions: [],
            pendingNativeApprovals: [],
            deliveryQueues: [{
              projectId: 'opentest',
              projectName: 'OpenTest',
              coordinatorTaskId: 'coord-1',
              policy: mockDelivery,
              totalPendingCount: 2,
              readyGroupCount: 1,
              groups: [{
                projectId: 'opentest',
                coordinatorTaskId: 'coord-1',
                repository: 'crysound/OpenTest',
                maxOpenPrs: 2,
                quotaRule: {
                  repository: 'crysound/OpenTest',
                  maxOpenPrs: 2,
                  scope: 'authors',
                  authors: ['yangdekun2026'],
                  excludeDraftPrs: true,
                },
                triggerStatus: 'ready_by_count',
                triggerReason: '已达批量阈值（2/2 项）',
                batchSize: 2,
                maxWaitMinutes: 20,
                maxIssuesPerPr: 3,
                oldestWaitMinutes: 45,
                inFlightBatches: [{
                  businessTaskId: 'business:in-flight',
                  title: '主仓前序批验',
                  runningWorkerCount: 1,
                  nodes: ['local'],
                  phase: 'in_flight',
                }],
                dispatchBlockers: [
                  { kind: 'in_flight_batch', label: '前序合批在途', detail: '同仓库已有在途合批任务 [local]：主仓前序批验' },
                  { kind: 'slots_saturated', label: '节点槽位已满', detail: '当前执行槽位已满：agy@local 2/2（排队 2）' },
                ],
                items: [
                  {
                    businessTaskId: 'business:1871',
                    projectId: 'opentest',
                    repository: 'crysound/OpenTest',
                    issueRepository: 'crysound/OpenTest',
                    targetRepositories: ['crysound/OpenTest', 'crysound/OpenTest-Plugins-Internal'],
                    isCrossRepo: true,
                    companionRepositories: ['crysound/OpenTest-Plugins-Internal'],
                    issueNumber: 1871,
                    title: 'Cross-repo bug #1871',
                    trustLevel: 'auto',
                    waitingSince: Date.now() - 45 * 60_000,
                    waitingMinutes: 45,
                    isUrgentException: false,
                    matchedUrgentLabels: [],
                    latestWorkerId: 'w-1871',
                    latestWorkerSummary: 'completed',
                    completionSummary: 'done',
                    deliveryReferences: [],
                  },
                ],
              }],
            }],
          }),
        };
      }
      if (url === '/api/intake-rules' && (!init?.method || init.method === 'GET')) {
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
              name: 'OpenTest',
              repositories: [{ name: 'crysound/OpenTest', criteria: {} }],
              delivery: structuredClone(DEFAULT_DELIVERY_POLICY),
              suggestions: { repositories: ['crysound/OpenTest'] },
            }],
          }),
        };
      }
      if (url === '/api/intake-rules' && init?.method === 'PUT') {
        savedPayload = JSON.parse(init.body || '{}');
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            notifiedCoordinator: true,
            project: {
              id: 'opentest',
              name: 'OpenTest',
              repositories: [{ name: 'crysound/OpenTest', criteria: {} }],
              delivery: (savedPayload as { delivery: DeliveryPolicy }).delivery,
            },
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  await delay(50);

  // 1. Queue strip displays author-scoped quota badge, dispatch blockers, and cross-repo badge
  const strip = harness.getEl('delivery-queue-strip');
  assert.match(strip.textContent, /本人PR上限 2/);
  assert.match(strip.textContent, /前序合批在途/);
  assert.match(strip.textContent, /节点槽位已满/);
  assert.match(strip.textContent, /跨仓/);

  // 2. Open delivery policy modal, switch to "仅指定作者", verify empty author validation error, add author, and save
  const policyBtn = strip.descendants().find(d => d.dataset.deliveryOpenPolicy === 'opentest');
  assert.ok(policyBtn);
  policyBtn.click();
  await delay(50);

  const editor = harness.getEl('intake-delivery-editor');
  const authorsScopeBtn = editor.descendants().find(
    d => d.dataset.deliveryOpenPrScope === 'authors',
  );
  assert.ok(authorsScopeBtn, 'Expected PR scope segmented button for authors');
  authorsScopeBtn.click();

  // Empty authors list shows validation error in preview
  const preview = harness.getEl('intake-delivery-preview-body');
  assert.match(preview.textContent, /请至少添加 1 个 GitHub 作者账号/);

  const authorInput = editor.descendants().find(d => d.dataset.deliveryFocus === 'openPrAuthorInput')!;
  const addAuthorBtn = editor.descendants().find(d => d.dataset.deliveryAddOpenAuthor === '1')!;
  authorInput.value = 'yangdekun2026';
  addAuthorBtn.click();

  assert.match(preview.textContent, /仅统计作者 \[yangdekun2026\]/);
  assert.match(preview.textContent, /排除草稿 PR/);

  const saveBtn = harness.getEl('intake-save-btn');
  saveBtn.click();
  await delay(40);
  assert.ok(savedPayload, 'Expected delivery policy save payload');
  const savedDelivery = (savedPayload as { delivery: DeliveryPolicy }).delivery;
  assert.equal(savedDelivery.pr.openPrScope, 'authors');
  assert.deepEqual(savedDelivery.pr.openPrAuthors, ['yangdekun2026']);
  assert.equal(savedDelivery.pr.excludeDraftPrs, true);
});
