import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { configSchema, type Config } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  deriveActorOperational,
  deriveActorSupervisory,
  deriveDecisionSummary,
} from '../src/dashboard/view-model.js';
import type { ProjectConfig, WorkerSlotPoolSnapshot, WorkerSlotStatusSource } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ExecutionFixture } from './execution-fixture.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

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

test('config/example.json parses with canonical physical-node maxConcurrentWorkers and project nodePool', async () => {
  const raw = JSON.parse(await readFile(resolve('config/example.json'), 'utf8')) as unknown;
  const parsed = configSchema.parse(raw);
  assert.deepEqual(parsed.projects[0]?.nodePool, ['local']);
  assert.deepEqual(parsed.execution.maxConcurrentWorkers, { local: 3 });
});
