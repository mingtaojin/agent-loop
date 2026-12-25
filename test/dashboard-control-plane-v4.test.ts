import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext, Script } from 'node:vm';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { buildDashboardStats } from '../src/dashboard/stats.js';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { deriveActorOperational } from '../src/dashboard/view-model.js';
import { businessTaskIdSchema, type Task } from '../src/domain.js';
import type { CommandPort } from '../src/ports.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import { MockNodeList } from './helpers/dom-node-list.js';

class MockEl {
  private _children: MockEl[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  open = false;
  checked = false;
  disabled = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  placeholder = '';
  rows = 1;
  scrollTop = 0;
  scrollHeight = 800;
  clientHeight = 240;
  parentElement: MockEl | null = null;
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
  private flatten(children: MockEl[]): MockEl[] {
    const out: MockEl[] = [];
    for (const child of children) {
      if (child.tagName === 'fragment') {
        for (const grand of child._children) {
          grand.parentElement = this;
          out.push(grand);
        }
        child._children = [];
      } else {
        child.parentElement = this;
        out.push(child);
      }
    }
    return out;
  }
  get childNodes(): MockNodeList<MockEl> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  get innerText(): string { return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text; }
  append(...children: MockEl[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: MockEl[]) { this._text = ''; this._children = this.flatten(children); }
  remove() {
    if (!this.parentElement) return;
    this.parentElement._children = this.parentElement._children.filter(c => c !== this);
    this.parentElement = null;
  }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  getAttribute(name: string) { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener(name: string, fn: (event?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  click() {
    let stopped = false;
    const ev = { target: this, stopPropagation() { stopped = true; }, preventDefault() {} };
    for (const fn of this.listeners.get('click') ?? []) fn(ev);
    return stopped;
  }
  dispatch(name: string, event?: unknown) { for (const fn of this.listeners.get(name) ?? []) fn(event ?? { target: this }); }
  focus() { this.dispatch('focus', { target: this }); }
  contains(target: unknown): boolean {
    if (target === this) return true;
    return this._children.some(c => c.contains(target));
  }
  descendants(): MockEl[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
}

function seedProjectCoordinator(store: ControlPlaneStore, root: string, createdAt: number): Task {
  store.projects.ensureProjectRow({
    id: 'proj-opentest',
    name: 'OpenTest',
    directory: join(root, 'repo'),
    repositories: [{ name: 'crysound/OpenTest' }],
    instructions: '',
  });
  const created = store.actors.createCoordinator({
    id: 'coord-v4',
    projectId: 'proj-opentest',
    sourceId: 'coord-v4:source',
    prompt: 'OpenTest Coordinator',
    contextDirectory: join(root, 'coord'),
    skillPath: null,
    createdAt,
  });
  const saved: Task = {
    ...created,
    status: 'idle',
    executionStatus: 'idle',
    chatId: 'oc_coord',
    threadId: 'thr-coord',
    threadBackend: 'agy',
    threadNode: 'local',
    updatedAt: createdAt + 1000,
  };
  store.actors.saveTask(saved);
  return saved;
}

function seedWorkerActor(
  store: ControlPlaneStore,
  root: string,
  coordinatorId: string,
  id: string,
  title: string,
  createdAt: number,
  patch: Partial<Task> & { predecessorActorId?: string } = {},
): Task {
  const { predecessorActorId, accessMode, dispatchContext, ...restPatch } = patch;
  const created = store.actors.createWorker({
    id,
    projectId: 'proj-opentest',
    sourceId: `${id}:source`,
    prompt: title,
    dispatchedAt: createdAt,
    dispatchRequestId: `req:${id}`,
    dispatchedByActorId: coordinatorId,
    contextDirectory: join(root, id),
    skillPath: null,
    execution: testExecution.worker,
    ...(accessMode ? { accessMode } : {}),
    ...(dispatchContext ? { dispatchContext } : {}),
    ...(predecessorActorId ? { predecessorActorId } : {}),
    createdAt,
  });
  const saved: Task = {
    ...created,
    status: 'running',
    executionStatus: 'running',
    threadId: `thr-${id}`,
    threadBackend: 'agy',
    threadNode: 'win-node-01',
    turnId: `turn-${id}`,
    updatedAt: createdAt + 5_000,
    ...restPatch,
  };
  store.actors.saveTask(saved);
  return saved;
}

test('reader locks deterministic W1..Wn shortCodes, links reassignment causal handoff, redacts toolSpans, and aggregates multi-range stats', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cp-v4-reader-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  const now = Date.now();
  let w1!: Task;
  let w2!: Task;
  let w3!: Task;
  let bizId = businessTaskIdSchema.parse('business:cp-v4-1');

  store.transaction(() => {
    const coord = seedProjectCoordinator(store, root, now - 600_000);
    w1 = seedWorkerActor(store, root, coord.id, 'worker-a', '调研频谱冻结根因', now - 300_000, {
      status: 'idle',
      executionStatus: 'completed',
      reason: 'Remote desktop session locked during Playwright run',
      accessMode: 'read-only',
      updatedAt: now - 120_000,
    });
    w2 = seedWorkerActor(store, root, coord.id, 'worker-b', '修复多通道采样率锁死', now - 200_000, {
      threadNode: 'test-high-01',
      updatedAt: now - 10_000,
    });
    w3 = seedWorkerActor(store, root, coord.id, 'worker-c', '在空闲节点重跑频谱压测', now - 100_000, {
      threadNode: 'test-high-02',
      updatedAt: now - 5_000,
      dispatchContext: {
        assembledAt: now - 100_000,
        accessMode: 'read-write',
        hasStructuredBrief: true,
        brief: {
          goal: '在 test-high-02 完成三档字号无闪烁压测',
          acceptanceCriteria: ['100%/125%/150% 三档截图清晰', '无控制台错误'],
          boundaries: ['禁止修改业务源码'],
        },
        workerPromptPath: '.agent-loop/worker.md',
        issue: null,
        manualSourceIncluded: false,
        forwardedImageCount: 0,
        overrideKeys: [],
        predecessor: {
          taskId: w1.id,
          outcome: 'terminated',
          hasFailureDetails: true,
          deliveryReferenceCount: 1,
        },
        artifactPaths: ['artifacts/spectrum-baseline.png'],
        recordPolicy: { workerRecordLimit: 12, workerPinnedRecordLimit: 4, recordTextLimit: 1200 },
      },
    });
    store.actors.recordCompletion({
      taskId: w1.id,
      callerId: coord.id,
      projectId: 'proj-opentest',
      requestId: 'complete-w1',
      at: now - 120_000,
      outcome: 'terminated',
      summary: 'WebGL hung on locked node',
      deliveryReferences: ['artifacts/w1-crash.log'],
      deliveryReady: false,
      inboxSequence: 0,
      pendingInputIds: [],
    });
    const createdBiz = store.projects.createBusinessTask('proj-opentest', coord.id, {
      kind: 'issue',
      issueId: 'crysound/OpenTest#1842',
      repository: 'crysound/OpenTest',
      number: 1842,
      title: '修复多通道声学采集切换采样率后频谱图冻结',
      url: 'https://github.com/crysound/OpenTest/issues/1842',
    });
    bizId = createdBiz.id;
    // Deliberately assign out of creation order to verify deterministic W1..W3 locking by createdAt
    store.projects.assignBusinessTask('proj-opentest', bizId, w3.id, coord.id);
    store.projects.assignBusinessTask('proj-opentest', bizId, w1.id, coord.id);
    store.projects.assignBusinessTask('proj-opentest', bizId, w2.id, coord.id);
  });

  // Publish tool events including multiline secret output to verify redaction in toolSpans
  feed.publish(w2.id, { threadId: w2.threadId!, turnId: w2.turnId, itemId: 'cmd-1', kind: 'tool_start', label: '命令 · running', text: '$ npm run check\nSECRET_TOKEN=should_not_leak', createdAt: now - 50_000 });
  feed.publish(w2.id, { threadId: w2.threadId!, turnId: w2.turnId, itemId: 'cmd-1', kind: 'tool_end', label: '命令 · completed · exit 0', text: '$ npm run check\nSECRET_TOKEN=should_not_leak', createdAt: now - 42_000 });

  const reader = new ProjectDashboardReader(store, feed.execution, root);
  const overview = reader.overview();
  const biz = overview.businessTasks.find(b => b.id === bizId);
  assert.ok(biz);

  const row1 = biz.workers.find(w => w.id === w1.id)!;
  const row2 = biz.workers.find(w => w.id === w2.id)!;
  const row3 = biz.workers.find(w => w.id === w3.id)!;
  assert.equal(row1.shortCode, 'W1');
  assert.equal(row2.shortCode, 'W2');
  assert.equal(row3.shortCode, 'W3');

  // Reassignment causal chain & derived handoff metadata
  assert.equal(row1.reassignedToTaskId, w3.id);
  assert.equal(row1.reassignedToShortCode, 'W3');
  assert.equal(row3.reassignedFromShortCode, 'W1');
  assert.equal(row3.predecessorHandoff?.shortCode, 'W1');
  assert.equal(row3.predecessorHandoff?.node, 'win-node-01');
  assert.match(row3.predecessorHandoff?.errorSummary ?? '', /Remote desktop session locked/);
  assert.deepEqual(row3.predecessorHandoff?.carriedArtifacts, ['artifacts/w1-crash.log']);

  // Redacted toolSpans on W2
  assert.equal(row2.toolSpans?.length, 1);
  assert.equal(row2.toolSpans?.[0]?.summary, '$ npm run check');
  assert.equal(row2.toolSpans?.[0]?.durationMs, 8_000);
  assert.doesNotMatch(JSON.stringify(overview), /SECRET_TOKEN|should_not_leak/);

  // Multi-dimensional stats aggregation across today / 7d / 30d
  const stats = buildDashboardStats({
    tasks: overview.tasks,
    businessTasks: overview.businessTasks,
    openDecisions: overview.openDecisions,
    recentDecisions: overview.recentDecisions,
    deliveryQueues: [],
    nowMs: now,
  });
  assert.ok(stats.buckets.today);
  assert.ok(stats.buckets['7d']);
  assert.ok(stats.buckets['30d']);
  assert.equal(stats.buckets['7d'].activeCount, 1);
  assert.equal(stats.buckets['7d'].reassignCount, 1);
  assert.ok(stats.buckets['7d'].nodes.some(n => n.node === 'win-node-01'));
});

test('dashboard HTTP server serves stats/profiles/assignees and guards reassign & custom decision APIs with loopback CSRF token', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cp-v4-http-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  const now = Date.now();
  store.transaction(() => { seedProjectCoordinator(store, root, now - 600_000); });

  const calls: Array<{ method: string; args: unknown }> = [];
  const commands: CommandPort = {
    async resolveDecision(input) {
      calls.push({ method: 'resolveDecision', args: input });
      return {
        outcome: 'resolved',
        decision: {
          id: input.decisionId,
          projectId: 'proj-opentest',
          businessTaskId: businessTaskIdSchema.parse('business:cp-v4-1'),
          sourceTaskId: 'worker-1',
          kind: 'review',
          title: '确认修复方案',
          summary: 'SBAR summary',
          recommendation: '',
          options: [],
          artifacts: [],
          status: 'approved_with_edits',
          version: input.expectedVersion + 1,
          createdAt: now - 10_000,
          updatedAt: now,
          resolvedAt: now,
          resolutionOption: null,
          resolutionNote: input.note ?? null,
          resolvedChannel: 'local_web',
          resolvedActor: 'local_user',
          escalationTier: 'standard',
          escalationReason: null,
          dedupeKey: null,
          fingerprint: 'fp',
        } as unknown as Extract<Awaited<ReturnType<CommandPort['resolveDecision']>>, { outcome: 'resolved' }>['decision'],
      };
    },
    async resolveNativeApproval() { throw new Error('unused'); },
    async updateBusinessTaskTrust() { throw new Error('unused'); },
    async reassignWorker(input) {
      calls.push({ method: 'reassignWorker', args: input });
      return {
        ok: true,
        previousTaskId: input.taskId,
        newTaskId: 'worker-successor-w8',
        targetNode: input.targetNode,
        targetBackend: 'agy',
        targetModel: 'gemini-3-pro',
        targetReasoningEffort: 'medium',
        carriedHandoffBundle: input.carryHandoffBundle ?? true,
      };
    },
    async listGitHubAssignees(input) {
      calls.push({ method: 'listGitHubAssignees', args: input });
      return {
        repository: input.repository ?? 'crysound/OpenTest',
        source: 'github',
        syncedAt: now,
        assignees: [
          { login: 'KyleHuangFromHZ', name: '黄凯', role: '产品 / UI' },
          { login: 'alice-dev', name: 'Alice', role: '前端研发' },
        ],
      };
    },
    async reassignDecisionIssue(input) {
      calls.push({ method: 'reassignDecisionIssue', args: input });
      return {
        ok: true,
        decisionId: input.decisionId,
        repository: 'crysound/OpenTest',
        issueNumber: 1842,
        assignee: input.assignee,
        syncedToGitHub: true,
        resolved: true,
      };
    },
  };

  const server = await startDashboard({
    execution: feed.execution,
    dataDir: root,
    port: 0,
    commands,
  });
  t.after(async () => { await server.close(); store.close(); await rm(root, { recursive: true, force: true }); });

  // 1. Extract loopback CSRF token from HTML
  const html = await (await fetch(server.url)).text();
  const tokenMatch = /name="agent-loop-local-token"\s+content="([^"]+)"/.exec(html);
  assert.ok(tokenMatch?.[1], 'loopback HTML must inject CSRF meta token');
  const token = tokenMatch[1];

  // 2. Snapshot contains stats, workerProfiles, workerGovernance
  const snap = await (await fetch(server.url + '/api/snapshot')).json();
  assert.ok(snap.stats?.buckets?.['7d']);
  assert.ok(Array.isArray(snap.workerProfiles));
  assert.ok(snap.workerGovernance && typeof snap.workerGovernance.workerRecordLimit === 'number');

  // 3. Reassign worker rejects missing CSRF token (403) and succeeds with valid token
  const unauthReassign = await fetch(server.url + '/api/v1/actors/w6/reassign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetNode: 'test-high-01' }),
  });
  assert.equal(unauthReassign.status, 403);

  const okReassign = await fetch(server.url + '/api/v1/actors/w6/reassign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AgentLoop-Token': token },
    body: JSON.stringify({ targetNode: 'test-high-01', carryHandoffBundle: true, reason: 'Skip steps 1-3' }),
  });
  assert.equal(okReassign.status, 200);
  const reassignJson = await okReassign.json();
  assert.equal(reassignJson.newTaskId, 'worker-successor-w8');

  // 4. Decision resolve with customPlan only calls resolveDecision with merged custom plan note
  const okCustomOnly = await fetch(server.url + '/api/v1/decisions/dec-1/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AgentLoop-Token': token },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve_with_edits', customPlan: '采用自定义方案C并保留兼容开关' }),
  });
  assert.equal(okCustomOnly.status, 200);
  const resolveCall = calls.find(c => c.method === 'resolveDecision')?.args as { note?: string };
  assert.match(resolveCall?.note ?? '', /采用自定义方案C并保留兼容开关/);

  // 5. Decision resolve with customPlan + reassignTo routes through reassignDecisionIssue
  const okCustomAndAssign = await fetch(server.url + '/api/v1/decisions/dec-1b/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AgentLoop-Token': token },
    body: JSON.stringify({ expectedVersion: 1, action: 'approve_with_edits', customPlan: '先按自定义阈值', reassignTo: 'alice-dev' }),
  });
  assert.equal(okCustomAndAssign.status, 200);
  const combinedAssignCall = calls.find(c => c.method === 'reassignDecisionIssue')?.args as { assignee?: string; customPlan?: string };
  assert.equal(combinedAssignCall?.assignee, 'alice-dev');
  assert.equal(combinedAssignCall?.customPlan, '先按自定义阈值');

  // 6. Dedicated decision reassign endpoint + GitHub assignees listing
  const okTransfer = await fetch(server.url + '/api/v1/decisions/dec-2/reassign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-AgentLoop-Token': token },
    body: JSON.stringify({ expectedVersion: 2, assignee: 'KyleHuangFromHZ', note: '请 UI 最终拍板', resolveDecision: true }),
  });
  assert.equal(okTransfer.status, 200);
  assert.equal((await okTransfer.json()).assignee, 'KyleHuangFromHZ');

  const assigneesRes = await fetch(server.url + '/api/v1/github/assignees?projectId=proj-opentest&repo=crysound/OpenTest&refresh=1');
  assert.equal(assigneesRes.status, 200);
  const assigneesJson = await assigneesRes.json();
  assert.equal(assigneesJson.assignees.length, 2);
  assert.equal(assigneesJson.assignees[0].login, 'KyleHuangFromHZ');
});

test('Control Plane v4 UI obeys strict CSP, renders 3-tier waterfall degradation, startup snapshot, stats modal, and custom decision combobox', async () => {
  // Static security & syntax assertions
  assert.doesNotMatch(dashboardHtml, /\sstyle=|\son[a-z]+=|<style\b/i);
  assert.doesNotMatch(dashboardScript, /\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/);
  assert.match(dashboardCss, /\.cp-waterfall-shell/);
  assert.doesNotThrow(() => new Function(dashboardScript));
  assert.doesNotThrow(() => new Script(dashboardScript));

  // Verify approved structural invariants (no node pool in rail, 3 rules tabs, 4 right inspector tabs)
  assert.match(dashboardHtml, /id="mode-coord-btn"/);
  assert.match(dashboardHtml, /id="delivery-quick-btn"/);
  assert.match(dashboardHtml, /id="stats-trigger-btn"/);
  assert.match(dashboardHtml, /id="master-plan-btn"/);
  assert.match(dashboardHtml, /id="bottleneck-jump-btn"/);
  assert.match(dashboardHtml, /id="rinsp-tab-steps"/);
  assert.match(dashboardHtml, /id="rinsp-startup-snapshot"/);
  assert.match(dashboardHtml, /id="intake-advanced-governance"/);
  assert.equal((dashboardHtml.match(/class="intake-modal-tab\b/g) ?? []).length, 3);
  assert.equal((dashboardHtml.match(/class="rinsp-tab\b/g) ?? []).length, 4);
  assert.doesNotMatch(dashboardHtml, /data-stats-range="task"/);
  assert.equal((dashboardHtml.match(/data-stats-range="/g) ?? []).length, 3);
  assert.doesNotMatch(dashboardHtml, /class="cp-modal-body drawer-scroll"/);
  assert.match(dashboardHtml, /id="composer-status-bar"/);
  assert.match(dashboardHtml, /id="composer-btw-toggle"/);
  assert.doesNotMatch(dashboardHtml, /id="composer-mode-select"/);
  assert.doesNotMatch(dashboardHtml, /中断重导/);
  assert.match(dashboardCss, /\.mode-switch\s*\{\s*display:\s*inline-flex;/);
  // Decision card must not clip the GitHub assignee dropdown menu, and the menu opens upward by default
  assert.match(dashboardCss, /\.decision-card\s*\{[^}]*overflow:\s*visible;/);
  assert.match(dashboardCss, /\.cp-gh-menu\s*\{[^}]*bottom:\s*calc\(100%\s*\+\s*6px\);/);
  assert.match(dashboardCss, /\.cp-gh-menu\[hidden\]\s*\{\s*display:\s*none;\s*\}/);

  const elements = new Map<string, MockEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new MockEl(id.includes('input') ? 'input' : 'div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  for (const id of [
    'app', 'shell', 'shell-scrim', 'rail', 'rail-sash', 'rail-sash-hud', 'rail-toggle-btn',
    'rail-panorama-body', 'rail-focus-body', 'rail-scroll', 'workspace', 'workspace-empty',
    'focus-inbox-pane', 'drawer-backdrop', 'inspector-drawer', 'drawer-main', 'drawer-header',
    'task-title', 'task-badge', 'task-node-badge', 'task-id', 'task-identity', 'source-link',
    'updated-at', 'worker-count-meta', 'drawer-crumbs', 'drawer-tabs', 'drawer-guidance-slot',
    'todo-dock', 'direct-chat-strip', 'decision-view', 'business-overview', 'output', 'history',
    'diagnostics', 'meta-view', 'jump-latest-btn', 'jump-latest-count', 'composer-wrap',
    'composer-box', 'composer-status-bar', 'composer-input', 'composer-target', 'composer-target-chip', 'composer-btw-toggle',
    'composer-identity', 'composer-send-btn', 'composer-readonly-bar', 'composer-ro-trust',
    'effort-picker-slot', 'drawer-trust-slot', 'stream-status', 'last-event', 'right-inspector',
    'right-inspector-sash', 'right-inspector-sash-hud', 'rinsp-tab-steps', 'rinsp-steps-label',
    'rinsp-steps-count', 'rinsp-panel-steps', 'rinsp-steps-head', 'rinsp-steps-body',
    'rinsp-tab-file', 'rinsp-panel-file', 'rinsp-startup-snapshot', 'rinsp-file-empty',
    'artifact-sheet', 'rinsp-tab-side', 'rinsp-side-count', 'rinsp-panel-side', 'side-anchor-bar',
    'side-messages', 'side-composer-wrap', 'rinsp-tab-info', 'rinsp-panel-info', 'drawer-member-slot',
    'mode-coord-btn', 'mode-panorama-btn', 'mode-focus-btn', 'attention-count-badge',
    'delivery-quick-btn', 'delivery-quick-count', 'stats-trigger-btn', 'master-plan-wrap',
    'master-plan-btn', 'master-plan-fill', 'master-plan-text', 'master-plan-popover',
    'bottleneck-jump-btn', 'cp-row-action-menu', 'stats-modal-backdrop', 'stats-modal',
    'stats-runtime-pill', 'stats-modal-body', 'stats-modal-foot-meta', 'stats-modal-close',
    'stats-modal-done', 'reassign-modal-backdrop', 'reassign-modal', 'reassign-source-badge',
    'reassign-modal-title', 'reassign-modal-body', 'reassign-modal-close', 'reassign-modal-cancel',
    'reassign-modal-confirm', 'intake-advanced-governance', 'project-filter', 'search',
    'toggle-archived', 'kpi-filters', 'coordinator-strip-list', 'delivery-queue-strip',
    'primary-pane', 'connection-dot', 'connection-text', 'runtime-dot', 'runtime-status',
    'readonly-pill', 'toast', 'page-error',
  ]) {
    getEl(id);
  }
  getEl('stats-modal-backdrop').hidden = true;
  getEl('reassign-modal-backdrop').hidden = true;
  getEl('cp-row-action-menu').hidden = true;
  getEl('master-plan-popover').hidden = true;

  const now = Date.now();
  const baseWorker = (id: string, shortCode: string, title: string, extra: Record<string, unknown>) => ({
    id,
    shortCode,
    title,
    displayTitle: title,
    role: 'worker',
    projectId: 'proj-1',
    status: 'running',
    executionStatus: 'running',
    formalCompletion: 'open',
    lifecycle: { kind: 'open' },
    completion: { kind: 'open' },
    createdAt: now - 120_000,
    updatedAt: now - 15_000,
    threadNode: 'win-node-01',
    recovery: { attempts: 0, lastError: null, nextAttemptAt: null, interruptedTurnId: null, lastUserInputSeq: null },
    execution: { backend: 'agy', node: 'win-node-01', model: 'gemini-3-pro', reasoningEffort: 'medium', allowedEfforts: ['low', 'medium', 'high'] },
    operational: deriveActorOperational({ role: 'worker', status: 'running', executionStatus: 'running', formalCompletion: 'open', reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null }),
    ...extra,
  });

  const w1 = baseWorker('w1', 'W1', '定位声学采集内存泄露点', {
    status: 'idle',
    executionStatus: 'completed',
    formalCompletion: 'delivered',
    lifecycle: { kind: 'completed', outcome: 'delivered', summary: 'Found buffer leak', at: now - 80_000, deliveryReferences: ['artifacts/diag.md'], deliveryReady: true },
    completion: { kind: 'completed', outcome: 'delivered', summary: 'Found buffer leak', at: now - 80_000, deliveryReferences: ['artifacts/diag.md'], deliveryReady: true },
    accessMode: 'read-only',
    operational: deriveActorOperational({ role: 'worker', status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered', reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null }),
  });
  const w2 = baseWorker('w2', 'W2', '执行三档字号 UI 回归与无闪烁压测', {
    currentPlan: {
      threadId: 't2', turnId: 'u2', updatedAt: now - 90_000, completedCount: 1, totalCount: 2, currentStepIndex: 1, currentStepTitle: '125%/150% 字号压测', isAllCompleted: false,
      stalled: true, stallLevel: 'hard_warn', stallLabel: '严重卡顿', stallDetail: 'Playwright 超过 3m 无输出',
      steps: [
        { title: '同步构建产物至远端节点', status: 'completed' },
        { title: '125%/150% 字号压测', status: 'in_progress' },
      ],
    },
    dispatchContext: {
      assembledAt: now - 110_000,
      accessMode: 'read-write',
      hasStructuredBrief: true,
      brief: { goal: '验证三档字号频谱无闪烁', acceptanceCriteria: ['三档截图均通过'] },
      workerPromptPath: '.agent-loop/worker.md',
      issue: null,
      manualSourceIncluded: false,
      forwardedImageCount: 0,
      overrideKeys: [],
      predecessor: { taskId: 'w1', outcome: 'delivered', hasFailureDetails: false, deliveryReferenceCount: 1 },
      artifactPaths: ['artifacts/diag.md'],
      recordPolicy: { workerRecordLimit: 12, workerPinnedRecordLimit: 4, recordTextLimit: 1200 },
    },
    predecessorHandoff: { taskId: 'w1', shortCode: 'W1', node: 'local', outcome: 'delivered', errorSummary: null, carriedArtifacts: ['artifacts/diag.md'] },
  });
  const w3 = baseWorker('w3', 'W3', '运行静态代码门禁（无计划但有工具）', {
    currentPlan: null,
    toolSpans: [{ id: 'tool-1', name: '命令 · running', summary: '$ npm run lint', status: 'running', startedAt: now - 30_000, endedAt: null, durationMs: null }],
  });
  const w4 = baseWorker('w4', 'W4', '架构权衡纯推理（无计划无工具）', {
    currentPlan: null,
    toolSpans: [],
  });

  const openDecision = {
    id: 'dec-custom-1',
    projectId: 'proj-1',
    businessTaskId: 'biz-1',
    kind: 'review',
    title: '采纳哪种频谱重绘降频方案？',
    summary: '需要产品与前端确认重绘阈值策略',
    status: 'open',
    version: 1,
    createdAt: now - 60_000,
    updatedAt: now - 10_000,
    options: [
      { id: 'opt-a', title: '方案 A：固定 30fps 节流' },
      { id: 'opt-b', title: '方案 B：按帧耗自适应降频' },
    ],
  };

  const snapshot = {
    projects: [{ id: 'proj-1', name: 'OpenTest', directory: 'D:/repo', coordinatorTaskId: 'coord-1', members: [], tasks: [w1, w2, w3, w4] }],
    tasks: [
      { id: 'coord-1', title: 'OpenTest Coordinator', role: 'coordinator', projectId: 'proj-1', status: 'idle', executionStatus: 'idle', lifecycle: { kind: 'open' }, completion: { kind: 'open' }, recovery: { attempts: 0, lastError: null, nextAttemptAt: null, interruptedTurnId: null, lastUserInputSeq: null }, createdAt: now - 200_000, updatedAt: now - 10_000, operational: deriveActorOperational({ role: 'coordinator', status: 'idle', executionStatus: 'idle', formalCompletion: 'open', reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null }) },
      w1, w2, w3, w4,
    ],
    businessTasks: [{
      id: 'biz-1',
      projectId: 'proj-1',
      title: '修复频谱图冻结且内存泄漏',
      source: { kind: 'issue', repository: 'crysound/OpenTest', number: 1842, title: '频谱图冻结', body: '...', url: 'https://github.com/crysound/OpenTest/issues/1842' },
      lifecycle: { kind: 'active', summary: 'Active' },
      version: 1,
      openDecision,
      recentDecisions: [openDecision],
      owner: { taskId: 'coord-1', title: 'OpenTest Coordinator' },
      project: { id: 'proj-1', name: 'OpenTest', directory: 'D:/repo' },
      workers: [w1, w2, w3, w4],
      counts: { taskStatus: { pending: 0, running: 3, idle: 1, paused: 0, failed: 0 }, executionStatus: { unbound: 0, idle: 0, running: 3, completed: 1, interrupted: 0, failed: 0, unknown: 0 }, formalCompletion: { open: 3, delivered: 1, terminated: 0 } },
      rollup: {
        status: 'running',
        subLabel: '推进中',
        note: '',
        counts: { attention: 0, failed: 0, running: 3, idle: 0, completed: 1 },
      },
      updatedAt: now - 5_000,
    }],
    unassociatedWorkers: [],
    openDecisions: [openDecision],
    recentDecisions: [openDecision],
    pendingNativeApprovals: [],
    deliveryQueues: [{ projectId: 'proj-1', projectName: 'OpenTest', totalPendingCount: 2, readyGroupCount: 1, policy: { verification: { mode: 'batch', batchSize: 3, maxWaitMinutes: 30 }, pr: { mode: 'batch' } }, groups: [] }],
    workerProfiles: [{ name: 'test-high-01', backend: 'agy', node: 'test-high-01', model: 'gemini-3-pro' }],
    workerGovernance: { workerRecordLimit: 12, workerPinnedRecordLimit: 4, recordTextLimit: 1200, autoHandoffBundle: true, readOnlyEnforcement: 'default_for_research', workerPromptSource: '.agent-loop/worker.md' },
    stats: buildDashboardStats({
      tasks: [w1, w2, w3, w4] as never,
      businessTasks: [],
      openDecisions: [openDecision] as never,
      recentDecisions: [openDecision] as never,
      deliveryQueues: [],
      nowMs: now,
    }),
    runtime: { status: 'running', pid: 1001, startedAt: now - 300_000, updatedAt: now, activeWorkers: 3 },
  };

  const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const docListeners = new Map<string, ((ev?: unknown) => void)[]>();
  const context = createContext({
    console,
    Date,
    Math,
    JSON,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 0,
    clearTimeout: () => {},
    window: {
      innerWidth: 1440,
      location: { hash: '' },
      setInterval: () => 0,
      clearInterval: () => {},
      addEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} }),
      localStorage: { getItem: () => null, setItem: () => {} },
    },
    document: {
      hidden: false,
      documentElement: new MockEl('html'),
      body: new MockEl('body'),
      getElementById: (id: string) => elements.get(id) ?? null,
      createElement: (tag: string) => new MockEl(tag),
      createDocumentFragment: () => new MockEl('fragment'),
      querySelector: (sel: string) => sel.includes('agent-loop-local-token') ? { getAttribute: () => 'test-csrf-token' } : null,
      querySelectorAll: (sel: string) => {
        const all = [...elements.values(), ...[...elements.values()].flatMap(e => e.descendants())];
        if (sel.includes('data-stats-range')) return all.filter(e => Boolean(e.dataset.statsRange));
        if (sel.includes('data-stats-tab')) return all.filter(e => Boolean(e.dataset.statsTab));
        if (sel.includes('data-cp-worker-id')) return all.filter(e => Boolean(e.dataset.cpWorkerId));
        return [];
      },
      addEventListener: (name: string, fn: (ev?: unknown) => void) => {
        const arr = docListeners.get(name) ?? [];
        arr.push(fn);
        docListeners.set(name, arr);
      },
    },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string, opts?: { method?: string; body?: string }) => {
      if (url === '/api/snapshot') return { ok: true, status: 200, json: async () => snapshot };
      if (url.startsWith('/api/v1/github/assignees')) {
        return { ok: true, status: 200, json: async () => ({ repository: 'crysound/OpenTest', source: 'github', assignees: [{ login: 'KyleHuangFromHZ', name: '黄凯' }, { login: 'bob-ui', name: 'Bob' }] }) };
      }
      if (opts?.method === 'POST') {
        posted.push({ url, body: JSON.parse(opts.body || '{}') });
        return { ok: true, status: 200, json: async () => ({ ok: true, decision: { ...openDecision, status: 'approved_with_edits' } }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));

  // 1. Topbar delivery batch quick pill reflects 1 ready / 2 pending
  assert.equal(getEl('delivery-quick-btn').hidden, false);
  assert.equal(getEl('delivery-quick-count').textContent, '1/2');

  // 2. Open business task in overview tab -> verify 3-tier waterfall + overall progress + bottleneck jump
  runInContext(`selectEntity('business', 'biz-1', { tab: 'overview' });`, context);
  assert.equal(getEl('master-plan-wrap').hidden, false);
  assert.equal(getEl('master-plan-text').textContent, '1/4 (25%)');
  assert.equal(getEl('bottleneck-jump-btn').hidden, false);
  assert.match(getEl('bottleneck-jump-btn').textContent, /W2/);
  assert.equal(getEl('todo-dock').hidden, true);

  const overviewDesc = getEl('business-overview').descendants();
  const w2Row = overviewDesc.find(e => e.dataset.cpWorkerId === 'w2' && e.dataset.cpWorkerMode);
  const w3Row = overviewDesc.find(e => e.dataset.cpWorkerId === 'w3' && e.dataset.cpWorkerMode);
  const w4Row = overviewDesc.find(e => e.dataset.cpWorkerId === 'w4' && e.dataset.cpWorkerMode);
  assert.equal(w2Row?.dataset.cpWorkerMode, 'plan');
  assert.equal(w3Row?.dataset.cpWorkerMode, 'tools');
  assert.equal(w4Row?.dataset.cpWorkerMode, 'turn_only');
  assert.match(getEl('business-overview').innerText, /纯推理回合（无计划）/);

  // 3. Drill into W3 (Tier 2 tools) and W4 (Tier 3 turn_only) adapts right inspector steps tab label dynamically
  runInContext(`cpSelectWaterfallWorker('w3', { openInspector: true, tab: 'steps' });`, context);
  assert.equal(getEl('rinsp-steps-label').textContent, '工具轨迹');
  assert.match(getEl('rinsp-steps-body').innerText, /npm run lint/);

  runInContext(`cpSelectWaterfallWorker('w4', { openInspector: true, tab: 'steps' });`, context);
  assert.equal(getEl('rinsp-steps-label').textContent, '回合概览');

  // 4. Startup Background Snapshot tucked inside File tab, collapsed by default, expands with handoff + brief
  runInContext(`cpSelectWaterfallWorker('w2', { openInspector: true, tab: 'file' });`, context);
  const snapBox = getEl('rinsp-startup-snapshot');
  assert.equal(snapBox.hidden, false);
  assert.match(snapBox.innerText, /启动背景快照/);
  assert.match(snapBox.innerText, /含 W1 交接包/);
  assert.doesNotMatch(snapBox.innerText, /验证三档字号频谱无闪烁/); // collapsed by default
  const toggleBtn = snapBox.descendants().find(e => e.classList.contains('cp-snap-toggle'));
  assert.ok(toggleBtn);
  toggleBtn.click();
  assert.match(snapBox.innerText, /验证三档字号频谱无闪烁/);
  assert.match(snapBox.innerText, /artifacts\/diag\.md/);

  // 5. Open Stats Modal and render overview + reliability + hitl tabs cleanly
  getEl('stats-trigger-btn').click();
  assert.equal(getEl('stats-modal-backdrop').hidden, false);
  assert.match(getEl('stats-modal-body').innerText, /吞吐与交付趋势/);
  runInContext(`cpStatsTab = 'reliability'; cpRenderStatsModal();`, context);
  assert.match(getEl('stats-modal-body').innerText, /执行节点可靠度排行/);
  runInContext(`cpStatsTab = 'hitl'; cpRenderStatsModal();`, context);
  assert.match(getEl('stats-modal-body').innerText, /决策渠道与处置方式占比/);

  // 6. Decision tab exposes custom plan input + editable GitHub assignee combobox
  runInContext(`selectEntity('business', 'biz-1', { tab: 'decision' });`, context);
  const decDesc = getEl('decision-view').descendants();
  const customPlanInput = decDesc.find(e => e.classList.contains('cp-custom-plan-input'));
  const ghInput = decDesc.find(e => e.classList.contains('cp-gh-combo-input'));
  const customSubmitBtn = decDesc.find(e => e.dataset.decisionAction === 'custom_plan');
  assert.ok(customPlanInput && ghInput && customSubmitBtn);

  ghInput.focus();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.match(getEl('decision-view').innerText, /@KyleHuangFromHZ/);
  const ghMenu = decDesc.find(e => e.classList.contains('cp-gh-menu'));
  const ghToggle = decDesc.find(e => e.classList.contains('cp-gh-combo-toggle'));
  assert.ok(ghMenu && ghToggle);
  assert.equal(ghMenu.hidden, false);
  assert.equal(ghToggle.getAttribute('aria-expanded'), 'true');
  ghToggle.click();
  assert.equal(ghMenu.hidden, true);
  assert.equal(ghToggle.getAttribute('aria-expanded'), 'false');
  ghToggle.click();
  assert.equal(ghMenu.hidden, false);

  customPlanInput.value = '自定义方案：桌面 60fps、远端 RDP 自动降 20fps';
  customPlanInput.dispatch('input', { target: customPlanInput });
  ghInput.value = 'bob-ui';
  ghInput.dispatch('input', { target: ghInput });
  customSubmitBtn.click();
  await new Promise<void>(resolve => setImmediate(resolve));

  const customPost = posted.find(p => p.url.includes('/api/v1/decisions/dec-custom-1/resolve'));
  assert.ok(customPost);
  assert.equal(customPost.body.customPlan, '自定义方案：桌面 60fps、远端 RDP 自动降 20fps');
  assert.equal(customPost.body.reassignTo, 'bob-ui');

  // 7. Mid-turn steer composer UX: status strip adapts across running steer / pending approval / /btw, and row menu removes interrupt-redirect
  runInContext(`selectEntity('business', 'biz-1', { tab: 'overview' }); cpSelectWaterfallWorker('w2', { openInspector: false });`, context);
  assert.equal(getEl('composer-status-bar').hidden, false);
  assert.match(getEl('composer-status-bar').textContent, /热插话就绪/);
  assert.ok(getEl('composer-status-bar').classList.contains('is-steer'));

  // Toggle /btw read-only side mode and toggle back
  getEl('composer-btw-toggle').click();
  assert.ok(getEl('composer-btw-toggle').classList.contains('is-active'));
  assert.match(getEl('composer-status-bar').textContent, /只读旁支追问/);
  getEl('composer-btw-toggle').click();
  assert.ok(!getEl('composer-btw-toggle').classList.contains('is-active'));

  // Simulate blocking native approval on W2 -> status bar switches to amber queued-for-approval warning
  runInContext(`snapshot.tasks.find(t => t.id === 'w2').requests = [{ kind: 'approval', prompt: 'npm test', isBlocking: true }]; snapshot.businessTasks[0].workers.find(w => w.id === 'w2').requests = [{ kind: 'approval', prompt: 'npm test', isBlocking: true }]; composerRenderKey = null; renderComposer(resolveDrawerTarget());`, context);
  assert.ok(getEl('composer-status-bar').classList.contains('is-approval'));
  assert.match(getEl('composer-status-bar').textContent, /等待原生审批/);

  // Row action menu exposes mid-turn steer + /btw and removes interrupt-redirect
  runInContext(`cpOpenRowActionMenu(snapshot.businessTasks[0].workers.find(w => w.id === 'w2'), document.getElementById('composer-box'));`, context);
  assert.match(getEl('cp-row-action-menu').innerText, /轮中热插话/);
  assert.doesNotMatch(getEl('cp-row-action-menu').innerText, /中断当前工具并重导/);

  // Reassign modal lists configured remote nodes from snapshot.workerProfiles and matches local 7d reliability ('本地')
  runInContext(`
    snapshot.workerProfiles = [
      { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high' },
      { backend: 'agy', node: 'mac-ydk', model: 'gemini-4-neon', reasoningEffort: 'high' },
    ];
    snapshot.stats.buckets['7d'].nodes = [
      { node: '本地', runs: 10, successRatePct: 90, avgDurationMs: 60000, stallCount: 1, healthy: true },
      { node: 'mac-ydk', runs: 8, successRatePct: 100, avgDurationMs: 50000, stallCount: 0, healthy: true },
    ];
    cpOpenReassignModal(snapshot.businessTasks[0].workers.find(w => w.id === 'w2'));
  `, context);
  const reassignText = getEl('reassign-modal-body').innerText;
  assert.match(reassignText, /本机 \(local\)/);
  assert.match(reassignText, /mac-ydk/);
  assert.match(reassignText, /近 7 天可靠率 90%/);
  assert.match(reassignText, /近 7 天可靠率 100%/);
});
