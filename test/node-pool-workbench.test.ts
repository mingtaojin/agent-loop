import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { configSchema, type Config } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  deriveActorOperational,
  deriveActorSupervisory,
  deriveDecisionSummary,
} from '../src/dashboard/view-model.js';
import type { ProjectConfig, WorkerSlotPoolSnapshot, WorkerSlotStatusSource } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ExecutionFixture } from './execution-fixture.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

class DomEl {
  private _children: DomEl[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  disabled = false;
  checked = true;
  open = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  placeholder = '';
  rows = 2;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, ((ev?: unknown) => void)[]>();
  classList = {
    add: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(n); this.className = [...s].join(' '); },
    remove: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(n); this.className = [...s].join(' '); },
    toggle: (n: string, f?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = f !== undefined ? f : !s.has(n);
      if (next) s.add(n); else s.delete(n);
      this.className = [...s].join(' ');
    },
    contains: (n: string) => this.className.split(/\s+/).filter(Boolean).includes(n),
  };
  constructor(readonly tagName = '') {}
  private flatten(children: DomEl[]): DomEl[] {
    const out: DomEl[] = [];
    for (const c of children) {
      if (c.tagName === 'fragment') { out.push(...c._children); c._children = []; }
      else out.push(c);
    }
    return out;
  }
  get childNodes(): MockNodeList<DomEl> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  append(...children: DomEl[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: DomEl[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  focus() {}
  remove() { this.hidden = true; }
  click() { for (const fn of this.listeners.get('click') ?? []) fn({ stopPropagation() {} }); }
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
}

async function flush() {
  for (let i = 0; i < 6; i++) await new Promise<void>(r => setImmediate(r));
}

test('dashboard snapshot, task detail, and business detail expose unbound placement metadata without faking local, then reflect bound node on start', async t => {
  const root = await mkdtemp(join(tmpdir(), 'node-pool-wb-read-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  const projects: ProjectConfig[] = [
    {
      id: 'opentest',
      name: 'OpenTest',
      directory: join(root, 'opentest'),
      repositories: [],
      instructions: '',
      nodePool: ['neo', 'local'],
    },
    {
      id: 'agent-loop',
      name: 'Agent Loop',
      directory: join(root, 'agent-loop'),
      repositories: [],
      instructions: '',
      nodePool: ['local'],
    },
  ];

  let slotRev = 1;
  let currentSlots: WorkerSlotPoolSnapshot = {
    nodes: [
      {
        node: 'neo',
        limit: 2,
        runningTaskIds: ['w-run-1', 'w-run-2'],
        runningByProject: { opentest: 1, 'agent-loop': 1 },
        reservedTaskIds: [],
        suspendedTaskIds: ['w-susp-1'],
        queued: [
          {
            taskId: 'w-bound-q',
            node: 'neo',
            candidateNodes: ['neo'],
            priority: 'user_followup',
            queuedAt: 5_000,
            nodeStatuses: [{ node: 'neo', activeCount: 2, limit: 2 }],
          },
        ],
      },
      {
        node: 'local',
        limit: 1,
        runningTaskIds: ['w-local-run'],
        runningByProject: { 'agent-loop': 1 },
        reservedTaskIds: [],
        suspendedTaskIds: [],
        queued: [],
      },
    ],
    sharedQueue: [
      {
        taskId: 'w-unbound-default',
        node: null,
        candidateNodes: ['neo', 'local'],
        priority: 'high',
        queuedAt: 6_000,
        nodeStatuses: [
          { node: 'neo', activeCount: 2, limit: 2 },
          { node: 'local', activeCount: 1, limit: 1 },
        ],
      },
      {
        taskId: 'w-unbound-narrow',
        node: null,
        candidateNodes: ['neo'],
        priority: 'low',
        queuedAt: 7_000,
        nodeStatuses: [{ node: 'neo', activeCount: 2, limit: 2 }],
      },
    ],
  };

  const workerSlots: WorkerSlotStatusSource = {
    revision: () => slotRev,
    queuedFor: taskId => {
      for (const node of currentSlots.nodes) {
        const hit = node.queued.find(entry => entry.taskId === taskId);
        if (hit) return hit;
      }
      return currentSlots.sharedQueue.find(entry => entry.taskId === taskId) ?? null;
    },
    snapshot: () => currentSlots,
  };

  const dashboard = await startDashboard({
    execution: feed.execution,
    workerSlots,
    projects,
    coordinatorExecution: testExecution.coordinator,
    dataDir: root,
    port: 0,
    host: '127.0.0.1',
  });
  t.after(async () => {
    await dashboard.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  for (const project of projects) {
    store.projects.ensureProjectRow(project);
  }
  const coord = store.actors.createCoordinator({
    id: 'coord-ot',
    projectId: 'opentest',
    sourceId: 'coord-ot:src',
    prompt: 'Coordinate OpenTest',
    contextDirectory: root,
    skillPath: null,
    createdAt: 100,
  });

  const unboundDefault = store.actors.createWorker({
    id: 'w-unbound-default',
    projectId: 'opentest',
    sourceId: 'w-unbound-default:src',
    displayTitle: '回归测试分片 A',
    prompt: 'Run slice A',
    dispatchedAt: 6_000,
    dispatchRequestId: 'req-u-1',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'unbound', candidateNodes: null },
    queuePriority: 'high',
    queuedAt: 6_000,
    createdAt: 6_000,
  });

  const unboundNarrow = store.actors.createWorker({
    id: 'w-unbound-narrow',
    projectId: 'opentest',
    sourceId: 'w-unbound-narrow:src',
    displayTitle: '仅 Neo 串口验证',
    prompt: 'Run on neo only',
    dispatchedAt: 7_000,
    dispatchRequestId: 'req-u-2',
    dispatchedByActorId: coord.id,
    contextDirectory: root,
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-carbon', reasoningEffort: 'medium' },
    placement: { kind: 'unbound', candidateNodes: ['neo'] },
    queuePriority: 'low',
    queuedAt: 7_000,
    createdAt: 7_000,
  });

  const { businessTask: biz } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: '跨节点回归验证',
    source: { kind: 'manual', createdAt: 5_500 },
    now: 5_500,
  });
  store.projects.assignBusinessTask('opentest', biz.id, unboundDefault.id, coord.id);

  // 1. /api/snapshot?view=workbench exposes unbound workers cleanly and physical-node workerSlots
  const snapRes = await fetch(`${dashboard.url}/api/snapshot?view=workbench`);
  assert.equal(snapRes.status, 200);
  const snap = await snapRes.json() as {
    tasks: Array<{ id: string; execution: Record<string, unknown> | null; operational: { subLabel: string }; supervisory: { subLabel: string; detail: string | null } }>;
    supervisory: {
      items: Array<{ id: string; node: string | null; placementStatus?: string; candidateNodes?: string[]; queuePriority?: string }>;
      workerSlots: WorkerSlotPoolSnapshot;
    };
  };

  const defaultCard = snap.tasks.find(item => item.id === unboundDefault.id)!;
  assert.ok(defaultCard);
  assert.equal(defaultCard.execution?.node, null);
  assert.equal(defaultCard.execution?.placementStatus, 'unbound');
  assert.deepEqual(defaultCard.execution?.candidateNodes, ['neo', 'local']);
  assert.equal(defaultCard.execution?.queuePriority, 'high');
  assert.match(defaultCard.operational.subLabel, /排队等槽位/);
  assert.equal(defaultCard.supervisory.subLabel, '排队等槽位');
  assert.match(defaultCard.supervisory.detail ?? '', /高优/);
  assert.match(defaultCard.supervisory.detail ?? '', /neo/);

  const narrowCard = snap.tasks.find(item => item.id === unboundNarrow.id)!;
  assert.ok(narrowCard);
  assert.equal(narrowCard.execution?.node, null);
  assert.equal(narrowCard.execution?.placementStatus, 'unbound');
  assert.deepEqual(narrowCard.execution?.candidateNodes, ['neo']);
  assert.equal(narrowCard.execution?.queuePriority, 'low');

  const bizItem = snap.supervisory.items.find(item => item.id === `biz:${biz.id}`)!;
  assert.equal(bizItem.node, null);
  assert.equal(bizItem.placementStatus, 'unbound');
  assert.deepEqual(bizItem.candidateNodes, ['neo', 'local']);
  assert.equal(bizItem.queuePriority, 'high');

  const standaloneItem = snap.supervisory.items.find(item => item.id === `worker:${unboundNarrow.id}`)!;
  assert.equal(standaloneItem.node, null);
  assert.equal(standaloneItem.placementStatus, 'unbound');
  assert.deepEqual(standaloneItem.candidateNodes, ['neo']);
  assert.equal(standaloneItem.queuePriority, 'low');

  assert.equal(snap.supervisory.workerSlots.nodes.length, 2);
  assert.deepEqual(snap.supervisory.workerSlots.nodes[0]?.runningByProject, { opentest: 1, 'agent-loop': 1 });
  assert.deepEqual(snap.supervisory.workerSlots.nodes[0]?.suspendedTaskIds, ['w-susp-1']);
  assert.equal(snap.supervisory.workerSlots.nodes[0]?.queued.length, 1);
  assert.deepEqual(snap.supervisory.workerSlots.sharedQueue.map(q => q.taskId), ['w-unbound-default', 'w-unbound-narrow']);

  // 2. /api/tasks/:id and /api/business-tasks/:id match the same unbound contract
  const taskDetail = await (await fetch(`${dashboard.url}/api/tasks/${encodeURIComponent(unboundDefault.id)}`)).json() as {
    task: { execution: Record<string, unknown> | null };
  };
  assert.equal(taskDetail.task.execution?.node, null);
  assert.equal(taskDetail.task.execution?.placementStatus, 'unbound');
  assert.deepEqual(taskDetail.task.execution?.candidateNodes, ['neo', 'local']);
  assert.equal(taskDetail.task.execution?.queuePriority, 'high');

  const bizDetail = await (await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as {
    workers: Array<{ id: string; execution: Record<string, unknown> | null }>;
  };
  assert.equal(bizDetail.workers[0]?.execution?.node, null);
  assert.equal(bizDetail.workers[0]?.execution?.placementStatus, 'unbound');
  assert.deepEqual(bizDetail.workers[0]?.execution?.candidateNodes, ['neo', 'local']);

  // 3. Once the worker binds to neo and starts running, all APIs transition to bound 'neo'
  store.actors.bindWorkerNode(unboundDefault.id, 'neo', 9_000);
  store.actors.saveTask({
    ...store.actors.task(unboundDefault.id),
    status: 'running',
    executionStatus: 'running',
    threadId: 'thr-neo-1',
    threadBackend: 'agy',
    threadNode: 'neo',
    updatedAt: 9_000,
  });
  currentSlots = {
    ...currentSlots,
    sharedQueue: currentSlots.sharedQueue.filter(q => q.taskId !== unboundDefault.id),
  };
  slotRev++;

  const afterSnap = await (await fetch(`${dashboard.url}/api/snapshot?view=workbench`)).json() as {
    tasks: Array<{ id: string; execution: Record<string, unknown> | null }>;
    supervisory: { items: Array<{ id: string; node: string | null; placementStatus?: string; candidateNodes?: string[] }> };
  };
  const boundCard = afterSnap.tasks.find(item => item.id === unboundDefault.id)!;
  assert.equal(boundCard.execution?.node, 'neo');
  assert.equal(boundCard.execution?.placementStatus, 'bound');
  assert.equal(boundCard.execution?.candidateNodes, undefined);

  const boundBizItem = afterSnap.supervisory.items.find(item => item.id === `biz:${biz.id}`)!;
  assert.equal(boundBizItem.node, 'neo');
  assert.equal(boundBizItem.placementStatus, 'bound');
  assert.equal(boundBizItem.candidateNodes, undefined);

  const afterTaskDetail = await (await fetch(`${dashboard.url}/api/tasks/${encodeURIComponent(unboundDefault.id)}`)).json() as {
    task: { execution: Record<string, unknown> | null };
  };
  assert.equal(afterTaskDetail.task.execution?.node, 'neo');
  assert.equal(afterTaskDetail.task.execution?.placementStatus, 'bound');
});

test('workbench updateReasoningEffort on an unbound worker preserves node: null and candidateNodes without mislabeling as local', async t => {
  const root = await mkdtemp(join(tmpdir(), 'node-pool-wb-effort-'));
  const config: Config = configSchema.parse({
    dataDir: root,
    projects: [
      {
        id: 'proj-pool',
        name: 'Pool Project',
        directory: root,
        repositories: [],
        instructions: '',
        nodePool: ['neo', 'local'],
      },
    ],
    execution: {
      coordinator: testExecution.coordinator,
      worker: [
        { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
      ],
      maxConcurrentWorkers: { local: 1, neo: 1 },
      nodes: {
        neo: { transport: 'ssh', sshTarget: 'dev@neo.local' },
      },
      backends: {
        agy: { mcpPublicHost: '192.168.1.10' },
      },
    },
    feishu: { userOpenId: 'owner' },
  });

  const loop = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu: new FeishuFake(), codex: new CodexFake() });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.workbench,
    workerSlots: loop.workerSlots,
    projects: config.projects,
    coordinatorExecution: config.execution.coordinator,
    dataDir: root,
    port: 0,
    host: '127.0.0.1',
  });
  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  const coordId = loop.store.projects.routing('proj-pool')!.coordinatorTaskId;
  const worker = loop.store.actors.createWorker({
    id: 'w-unbound-effort',
    projectId: 'proj-pool',
    sourceId: 'w-unbound-effort:src',
    displayTitle: '待分配调档测试',
    prompt: 'Wait for slot',
    dispatchedAt: 1_000,
    dispatchRequestId: 'req-ue-1',
    dispatchedByActorId: coordId,
    contextDirectory: root,
    skillPath: null,
    capability: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' },
    placement: { kind: 'unbound', candidateNodes: null },
    queuePriority: 'high',
    queuedAt: 1_000,
    createdAt: 1_000,
  });

  const res = await fetch(`${dashboard.url}/api/tasks/${encodeURIComponent(worker.id)}/reasoning-effort`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reasoningEffort: 'medium', idempotencyKey: 'effort-unbound-1' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json() as {
    ok: boolean;
    role: string;
    appliesOn: string;
    execution: Record<string, unknown>;
  };
  assert.equal(body.ok, true);
  assert.equal(body.role, 'worker');
  assert.equal(body.appliesOn, 'next_interaction');
  assert.equal(body.execution.node, null);
  assert.equal(body.execution.placementStatus, 'unbound');
  assert.deepEqual(body.execution.candidateNodes, ['neo', 'local']);
  assert.equal(body.execution.queuePriority, 'high');
  assert.equal(body.execution.reasoningEffort, 'medium');
});

test('view-model renders concise slot queue labels and details with candidate nodes and priority tags', () => {
  const highQueue = {
    taskId: 'w-high',
    node: null,
    candidateNodes: ['neo', 'local'],
    priority: 'high' as const,
    queuedAt: 2_000,
    nodeStatuses: [
      { node: 'neo', activeCount: 4, limit: 4 },
      { node: 'local', activeCount: 3, limit: 3 },
    ],
  };
  const opHigh = deriveActorOperational({
    role: 'worker',
    status: 'pending',
    executionStatus: 'unbound',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: null,
    slotQueued: highQueue,
  });
  assert.equal(opHigh.status, 'idle');
  assert.equal(opHigh.subLabel, '排队等槽位 · 高优');

  const supHigh = deriveActorSupervisory({
    status: 'pending',
    executionStatus: 'unbound',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: highQueue,
    updatedAt: 2_500,
  });
  assert.equal(supHigh.subStatus, 'slot_queued');
  assert.equal(supHigh.subLabel, '排队等槽位');
  assert.match(supHigh.detail ?? '', /高优/);
  assert.match(supHigh.detail ?? '', /neo 4\/4 → local 3\/3/);

  const summaryHigh = deriveDecisionSummary({ supervisory: supHigh });
  assert.equal(summaryHigh.sourceLabel, '并发槽位调度');
  assert.match(summaryHigh.text, /高优/);

  const supLow = deriveActorSupervisory({
    status: 'pending',
    executionStatus: 'unbound',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: {
      taskId: 'w-low',
      node: null,
      candidateNodes: ['neo', 'local'],
      priority: 'low',
      queuedAt: 3_000,
      nodeStatuses: [],
    },
    updatedAt: 3_500,
  });
  assert.equal(supLow.subLabel, '排队等槽位');
  assert.match(supLow.detail ?? '', /低优/);
  assert.match(supLow.detail ?? '', /neo → local/);

  const supFollowup = deriveActorSupervisory({
    status: 'idle',
    executionStatus: 'idle',
    formalCompletion: 'active',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    slotQueued: {
      taskId: 'w-fu',
      node: 'neo',
      candidateNodes: ['neo'],
      priority: 'user_followup',
      queuedAt: 4_000,
      nodeStatuses: [{ node: 'neo', activeCount: 2, limit: 2 }],
    },
    updatedAt: 4_500,
  });
  assert.match(supFollowup.detail ?? '', /追问优先/);
  assert.match(supFollowup.detail ?? '', /neo/);
});

test('workbench UI renders physical-node slots, overshoot, cross-project breakdown, shared wait pool, and honest unbound placement across all views', async () => {
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id.includes('input') || id.includes('text') ? 'textarea' : 'div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  const docBody = new DomEl('body');

  let workerBoundNode: string | null = null;
  let sharedQueueEmpty = false;

  const currentWorkerExecution = () => workerBoundNode === null
    ? {
        backend: 'agy',
        node: null,
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
        placementStatus: 'unbound',
        candidateNodes: ['neo', 'local'],
        queuePriority: 'high',
      }
    : {
        backend: 'agy',
        node: workerBoundNode,
        model: 'gemini-4-neon',
        reasoningEffort: 'high',
        allowedEfforts: ['low', 'medium', 'high', 'xhigh'],
        placementStatus: 'bound',
        queuePriority: 'high',
      };

  const buildBizDetail = () => {
    const exec = currentWorkerExecution();
    return {
      businessTask: {
        id: 'biz-pool',
        projectId: 'opentest',
        title: '多物理机回归分片',
        goal: '验证候选节点池调度',
        version: 1,
        source: { kind: 'manual', createdAt: 100_000 },
        declaredStatus: 'open',
        derivedSubStatus: 'in_progress',
        closureOutcome: null,
        statusNote: '',
        summary: '',
        deliverables: [],
        issueIds: [],
        dependencies: [],
        dependents: [],
        statusUpdatedAt: 100_000,
        statusAuthorTaskId: 'coord-ot',
        owner: { taskId: 'coord-ot', title: 'OpenTest 协调者' },
        project: { id: 'opentest', name: 'OpenTest', directory: '/opentest' },
        supervisory: workerBoundNode === null
          ? { status: 'in_progress', subStatus: 'slot_queued', subLabel: '排队等槽位', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: 115_000, detail: '高优 · 候选：neo 2/2 → local 1/1' }
          : { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
        decisionSummary: workerBoundNode === null
          ? { text: '高优 · 候选：neo 2/2 → local 1/1', sourceKind: 'waiting_condition', sourceLabel: '并发槽位调度', updatedAt: 115_000 }
          : { text: '正在 neo 上运行回归分片', sourceKind: 'task_summary', sourceLabel: '任务摘要', updatedAt: 130_000 },
        updatedAt: 130_000,
      },
      coordinator: { id: 'coord-ot', role: 'coordinator', title: 'OpenTest 协调者', status: 'idle', executionStatus: 'idle' },
      workers: [
        {
          id: 'w-shared-1',
          role: 'worker',
          title: '音频回归分片 A',
          displayTitle: '音频回归分片 A',
          status: workerBoundNode === null ? 'pending' : 'running',
          executionStatus: workerBoundNode === null ? 'unbound' : 'running',
          threadId: workerBoundNode === null ? null : 'thr-neo-9',
          threadBackend: workerBoundNode === null ? null : 'agy',
          threadNode: workerBoundNode,
          turnId: workerBoundNode === null ? null : 'turn-9',
          execution: exec,
          updatedAt: 130_000,
          supervisory: workerBoundNode === null
            ? { status: 'queued_waiting', subStatus: 'slot_queued', subLabel: '排队等槽位', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: 115_000, detail: '高优 · 候选：neo 2/2 → local 1/1' }
            : { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
          completion: { kind: 'active' },
        },
      ],
      decisions: [],
      milestones: [],
      directChats: {},
      deliveryAudit: { filteredNoGroupCount: 0, retiredBindingCount: 0, uncertainBarrierCount: 0, failedCount: 0, releasedBarrierCount: 0, items: [] },
      cursor: 'ep:1',
      timeline: [],
    };
  };

  const buildSnapshot = () => {
    const exec = currentWorkerExecution();
    return {
      now: 130_000,
      interactive: true,
      dataDir: '/data',
      runtime: { pid: 42, status: 'running', lastSeenAt: 129_500, intervalMs: 2_000 },
      projects: [
        { id: 'opentest', name: 'OpenTest', directory: '/opentest', coordinatorTaskId: 'coord-ot', members: [], tasks: [] },
        { id: 'agent-loop', name: 'Agent Loop', directory: '/agent-loop', coordinatorTaskId: 'coord-al', members: [], tasks: [] },
      ],
      tasks: [
        { id: 'w-shared-1', role: 'worker', title: '音频回归分片 A', displayTitle: '音频回归分片 A', execution: exec },
      ],
      businessTasks: [],
      unassociatedWorkers: [],
      decisions: [],
      supervisory: {
        counts: { needs_decision: 0, blocked: 0, in_progress: 1, queued_waiting: 0, archived: 0 },
        items: [
          {
            id: 'biz:biz-pool',
            kind: 'business_task',
            projectId: 'opentest',
            projectName: 'OpenTest',
            businessTaskId: 'biz-pool',
            actorId: 'w-shared-1',
            coordinatorTaskId: 'coord-ot',
            title: '多物理机回归分片',
            sourceLabel: '手动建档',
            sourceUrl: null,
            version: 1,
            supervisory: workerBoundNode === null
              ? { status: 'in_progress', subStatus: 'slot_queued', subLabel: '排队等槽位', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: 115_000, detail: '高优 · 候选：neo 2/2 → local 1/1' }
              : { status: 'in_progress', subStatus: 'running', subLabel: '推进中', rank: 3, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
            decisionSummary: workerBoundNode === null
              ? { text: '高优 · 候选：neo 2/2 → local 1/1', sourceKind: 'waiting_condition', sourceLabel: '并发槽位调度', updatedAt: 115_000 }
              : { text: '正在 neo 上运行回归分片', sourceKind: 'task_summary', sourceLabel: '任务摘要', updatedAt: 130_000 },
            node: workerBoundNode,
            backend: 'agy',
            model: 'gemini-4-neon',
            placementStatus: workerBoundNode === null ? 'unbound' : 'bound',
            ...(workerBoundNode === null ? { candidateNodes: ['neo', 'local'] } : {}),
            queuePriority: 'high',
            planProgress: null,
            workersCount: 1,
            activeWorkerCount: workerBoundNode === null ? 0 : 1,
            openDecisionCount: 0,
            updatedAt: 130_000,
            inlineAction: null,
          },
        ],
        coordinators: [
          {
            projectId: 'opentest', projectName: 'OpenTest', coordinatorTaskId: 'coord-ot', title: 'OpenTest 协调者',
            chatId: 'oc_ot', feishuBound: true, sessionGeneration: 2, sessionTurnCount: 5,
            supervisory: { status: 'queued_waiting', subStatus: 'waiting_input', subLabel: '运行等待', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
            decisionSummary: { text: '运行正常', sourceKind: 'fallback', sourceLabel: '状态摘要', updatedAt: 129_000 },
            openDecisionCount: 0, pendingApprovalCount: 0, updatedAt: 129_000,
          },
          {
            projectId: 'agent-loop', projectName: 'Agent Loop', coordinatorTaskId: 'coord-al', title: 'Agent Loop 协调者',
            chatId: null, feishuBound: false, sessionGeneration: 1, sessionTurnCount: 3,
            supervisory: { status: 'queued_waiting', subStatus: 'waiting_input', subLabel: '运行等待', rank: 2, tone: 'calm', requiresTriage: false, agingSinceAt: null, detail: null },
            decisionSummary: { text: '运行正常', sourceKind: 'fallback', sourceLabel: '状态摘要', updatedAt: 129_000 },
            openDecisionCount: 0, pendingApprovalCount: 0, updatedAt: 129_000,
          },
        ],
        workerSlots: {
          nodes: [
            {
              node: 'neo',
              limit: 2,
              runningTaskIds: ['w-ot-1', 'w-ot-2', 'w-al-1'],
              runningByProject: { opentest: 2, 'agent-loop': 1 },
              reservedTaskIds: [],
              suspendedTaskIds: ['w-susp-1'],
              queued: [
                {
                  taskId: 'w-bound-1',
                  node: 'neo',
                  candidateNodes: ['neo'],
                  priority: 'normal',
                  queuedAt: 120_000,
                  nodeStatuses: [{ node: 'neo', activeCount: 3, limit: 2 }],
                },
              ],
            },
            {
              node: 'local',
              limit: null,
              runningTaskIds: ['w-al-local'],
              runningByProject: { 'agent-loop': 1 },
              reservedTaskIds: [],
              suspendedTaskIds: [],
              queued: [],
            },
          ],
          sharedQueue: sharedQueueEmpty
            ? []
            : [
                {
                  taskId: 'w-shared-1',
                  node: null,
                  candidateNodes: ['neo', 'local'],
                  priority: 'high',
                  queuedAt: 115_000,
                  nodeStatuses: [{ node: 'neo', activeCount: 3, limit: 2 }],
                },
                {
                  taskId: 'worker-unmapped-abcdef123456',
                  node: null,
                  candidateNodes: ['local', 'neo'],
                  priority: 'user_followup',
                  queuedAt: 10_000,
                  nodeStatuses: [],
                },
              ],
        },
        recentReceipts: [],
      },
    };
  };

  const context = createContext({
    localStorage: { getItem: () => null, setItem() {} },
    document: {
      documentElement: new DomEl('html'),
      body: docBody,
      getElementById: getEl,
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440, innerHeight: 900 },
    EventSource: class { close() {} addEventListener() {} },
    fetch: async (url: string) => {
      if (url.startsWith('/api/business-tasks/biz-pool')) {
        return { ok: true, status: 200, headers: new Map(), json: async () => buildBizDetail() };
      }
      return { ok: true, status: 200, headers: new Map(), json: async () => buildSnapshot() };
    },
    URLSearchParams, Date, Math, JSON, Set, Map, Array, Object, String, Number, Boolean, RegExp, Promise,
  });

  runInContext(dashboardScript, context);
  await flush();

  // 1. Task list row shows honest 待分配 (neo/local) and never fakes local or null
  const listRow = getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-pool')!;
  const rowBadge = listRow.descendants().find(el => el.classList.contains('node-badge'))!;
  assert.ok(rowBadge);
  assert.equal(rowBadge.textContent, '待分配 (neo/local)');
  assert.equal(rowBadge.dataset.placementStatus, 'unbound');
  assert.match(rowBadge.title, /neo → local/);
  assert.match(rowBadge.title, /高优/);
  assert.notEqual(rowBadge.textContent, '本机');
  assert.notEqual(rowBadge.textContent, 'local');
  assert.doesNotMatch(rowBadge.textContent, /\bnull\b/i);

  // 2. Board card shows compact 待分配 without local/null
  getEl('view-board-btn').click();
  const boardBadge = getEl('board-host').descendants().find(el => el.classList.contains('node-badge'))!;
  assert.ok(boardBadge);
  assert.equal(boardBadge.textContent, '待分配');
  assert.equal(boardBadge.dataset.placementStatus, 'unbound');
  getEl('view-list-btn').click();

  // 3. Drawer header, worker list bar, effort popover, composer bar, and diagnostics tab all show 待分配
  listRow.descendants().find(el => el.classList.contains('m-row'))!.click();
  await flush();

  const headBadge = getEl('dr-head').descendants().find(el => el.classList.contains('node-badge'))!;
  assert.ok(headBadge);
  assert.equal(headBadge.textContent, '待分配 (neo/local)');

  const workerBar = getEl('dr-body').descendants().find(el => el.dataset.workerId === 'w-shared-1')!;
  const workerBarBadge = workerBar.descendants().find(el => el.classList.contains('node-badge'))!;
  assert.equal(workerBarBadge.textContent, '待分配 (neo/local)');

  // Open effort popover on unbound worker and verify it shows 待分配 rather than null or 本机
  const effortChip = workerBar.descendants().find(el => el.classList.contains('model-chip'))!;
  effortChip.click();
  const popover = docBody.descendants().find(el => el.id === 'effort-popover')!;
  assert.ok(popover);
  assert.match(popover.textContent, /待分配 \(neo\/local\)/);
  assert.doesNotMatch(popover.textContent, /\bnull\b|本机/);

  const footBadge = getEl('dr-foot').descendants().find(el => el.classList.contains('node-badge'))!;
  assert.ok(footBadge);
  assert.equal(footBadge.textContent, '待分配');
  assert.equal(footBadge.dataset.placementStatus, 'unbound');

  // Diagnostics tab shows agy @ 待分配 (neo/local) and candidate pool, never @ local or @ null
  getEl('dr-head').descendants().find(el => el.id === 'drawer-tab-diagnostics')!.click();
  const diagText = getEl('dr-body').textContent;
  assert.match(diagText, /agy @ 待分配 \(neo\/local\)/);
  assert.match(diagText, /neo → local · 高优/);
  assert.doesNotMatch(diagText, /agy @ local|agy @ null/);
  getEl('dr-head').descendants().find(el => el.id === 'drawer-tab-overview')!.click();

  // 4. Coordinators & Physical-Node Slots modal renders occupancy, overshoot, cross-project breakdown, suspended, bound queue, and shared wait pool
  getEl('open-coord-btn').click();
  const modalBody = getEl('coord-modal-body');
  const modalText = modalBody.textContent;
  assert.match(modalText, /物理机并发槽位 \(2\)/);
  assert.match(modalText, /3\/2 槽位/);
  assert.match(modalText, /审批恢复回弹/);
  assert.match(modalText, /OpenTest ×2 · Agent Loop ×1/);
  assert.match(modalText, /等审批已释槽 1/);
  assert.match(modalText, /本机排队 1/);
  assert.match(modalText, /1 运行中（不限额）/);
  assert.match(modalText, /跨节点共享等待池 \(2\)/);
  assert.match(modalText, /音频回归分片 A/);
  assert.match(modalText, /高优/);
  assert.match(modalText, /追问优先/);
  assert.match(modalText, /候选：neo → local/);
  assert.match(modalText, /等待 15s/);
  assert.match(modalText, /等待 2m/);
  const overshootBar = modalBody.descendants().find(el => el.classList.contains('overshoot'));
  assert.ok(overshootBar, 'overshoot physical node must style bar fill with overshoot class');

  // Empty shared wait pool renders compact muted note
  sharedQueueEmpty = true;
  workerBoundNode = 'neo';
  await (context as unknown as { refreshSnapshot: (force: boolean) => Promise<void> }).refreshSnapshot(true);
  await flush();
  assert.match(getEl('coord-modal-body').textContent, /当前无待分配节点的共享排队任务/);
  getEl('coord-close-btn').click();

  // 5. After worker binds to neo, list row, drawer header, worker bar, composer, and diagnostics reflect neo
  await (context as unknown as { reloadDrawerDetail: () => Promise<void> }).reloadDrawerDetail();
  await flush();
  const boundRowBadge = getEl('board-host').descendants().find(el => el.dataset.itemId === 'biz:biz-pool')!
    .descendants().find(el => el.classList.contains('node-badge'))!;
  assert.equal(boundRowBadge.textContent, 'neo');
  assert.equal(boundRowBadge.dataset.placementStatus, 'bound');

  const boundHeadBadge = getEl('dr-head').descendants().find(el => el.classList.contains('node-badge'))!;
  assert.equal(boundHeadBadge.textContent, 'neo');
  const boundFootBadge = getEl('dr-foot').descendants().find(el => el.classList.contains('node-badge'))!;
  assert.equal(boundFootBadge.textContent, 'neo');

  getEl('dr-head').descendants().find(el => el.id === 'drawer-tab-diagnostics')!.click();
  assert.match(getEl('dr-body').textContent, /agy @ neo/);
});

test('config/example.json parses with canonical physical-node maxConcurrentWorkers and project nodePool', async () => {
  const raw = JSON.parse(await readFile(resolve('config/example.json'), 'utf8')) as unknown;
  const parsed = configSchema.parse(raw);
  assert.deepEqual(parsed.projects[0]?.nodePool, ['local']);
  assert.deepEqual(parsed.execution.maxConcurrentWorkers, { local: 3 });
});
