import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { FeishuAdapter, type FeishuDependencies } from '../src/adapters/feishu.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  buildProjectStatusSurfaceModel,
  renderArchivedStatusCardJson,
  renderStatusCardJson,
} from '../src/control/status-surface-model.js';
import {
  ProjectStatusSurfaceReconciler,
  decideStatusSurfaceAction,
} from '../src/control/status-surface-reconciler.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { projectConfigSchema, type PendingRequest, type Source } from '../src/domain.js';
import {
  FeishuRateLimitError,
  StatusCardUnrecoverableError,
  TaskGroupUnavailable,
  TopNoticePermissionError,
} from '../src/ports.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeConfig(dir: string, statusOverrides: Record<string, unknown> = {}) {
  return configSchema.parse({
    dataDir: dir,
    projects: [
      projectConfigSchema.parse({
        id: 'proj-alpha',
        name: 'Alpha Project',
        directory: dir,
        repositories: [{ name: 'example/project' }],
      }),
    ],
    feishu: {
      userOpenId: 'ou_owner',
      statusSurface: statusOverrides,
    },
    execution: testExecution,
  });
}

function seedProject(store: ControlPlaneStore, dir: string, chatId = 'oc_coord_main') {
  store.projects.ensureProjectRow(
    projectConfigSchema.parse({
      id: 'proj-alpha',
      name: 'Alpha Project',
      directory: dir,
      repositories: [{ name: 'example/project' }],
    }),
  );
  const coord = store.actors.createCoordinator({
    id: 'coord-alpha',
    projectId: 'proj-alpha',
    sourceId: 'project:proj-alpha:coordinator',
    prompt: 'Coordinate Alpha Project.',
    contextDirectory: join(dir, 'ctx-coord'),
    skillPath: null,
  });
  store.actors.bindGroup(coord.id, chatId, 1_000);
  return store.actors.task(coord.id);
}

function addWorker(
  store: ControlPlaneStore,
  dir: string,
  coordId: string,
  index: number,
  options: {
    prompt?: string;
    status?: 'pending' | 'running' | 'idle' | 'paused' | 'failed';
    executionStatus?: 'unbound' | 'idle' | 'running' | 'completed' | 'interrupted' | 'failed' | 'unknown';
    reason?: string | null;
    chatId?: string | null;
    issueSource?: Source;
    requests?: PendingRequest[];
    updatedAt?: number;
    lastError?: string | null;
    attempts?: number;
    completed?: boolean;
  } = {},
) {
  let issueId: string | undefined;
  if (options.issueSource) {
    store.projects.issue('proj-alpha', options.issueSource);
    issueId = options.issueSource.id;
  }
  const worker = store.actors.createWorker({
    id: `worker-${index}`,
    projectId: 'proj-alpha',
    sourceId: `worker:proj-alpha:${index}`,
    prompt: options.prompt ?? `Work item ${index}`,
    dispatchedAt: 1_000 + index,
    dispatchRequestId: `req-w-${index}`,
    dispatchedByActorId: coordId,
    issueId,
    contextDirectory: join(dir, `ctx-w-${index}`),
    skillPath: null,
    execution: testExecution.worker,
  });
  if (options.chatId) {
    store.actors.bindGroup(worker.id, options.chatId, 1_000 + index);
  }
  const current = store.actors.task(worker.id);
  current.status = options.status ?? 'idle';
  current.executionStatus = options.executionStatus ?? 'idle';
  current.reason = options.reason ?? null;
  current.requests = options.requests ?? [];
  current.recovery = {
    attempts: options.attempts ?? 0,
    nextAttemptAt: null,
    lastError: options.lastError ?? null,
    interruptedTurnId: null,
    lastUserInputSeq: null,
  };
  current.updatedAt = options.updatedAt ?? (10_000 + index * 100);
  store.actors.saveTask(current);
  if (options.completed) {
    store.actors.recordCompletion({
      operationId: `op-complete-${index}`,
      taskId: worker.id,
      projectId: 'proj-alpha',
      callerId: coordId,
      requestId: `complete-${index}`,
      outcome: 'delivered',
      deliveryReady: true,
      summary: `Completed ${index}`,
      deliveryReferences: [],
      inboxSequence: 0,
      pendingInputIds: [],
      at: (options.updatedAt ?? 10_000) + 10,
    });
  }
  return store.actors.task(worker.id);
}

test('1. Zero LLM token consumption: status surface projection never invokes execution backends', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-zero-token-'));
  const codex = new CodexFake();
  const feishu = new FeishuFake();
  const runtime = new ControlPlaneRuntime(makeConfig(dir), {
    codex,
    feishu,
    github: new GitHubFake(),
  });
  t.after(async () => { await runtime.close(); await rm(dir, { recursive: true, force: true }); });

  const coord = seedProject(runtime.store, dir);
  const w = addWorker(runtime.store, dir, coord.id, 1, {
    status: 'running',
    executionStatus: 'running',
    chatId: 'oc_worker_1',
    issueSource: issue(101, { title: 'Investigate startup latency' }),
  });
  const bt = runtime.store.projects.createBusinessTask('proj-alpha', coord.id, {
    kind: 'issue',
    issueId: 'issue-101',
    repository: 'example/project',
    number: 101,
    url: 'https://github.com/example/project/issues/101',
    title: 'Investigate startup latency',
  });
  runtime.store.projects.assignBusinessTask('proj-alpha', bt.id, w.id, coord.id);

  await runtime.statusSurface.reconcileAll();

  assert.equal(codex.starts.length, 0);
  assert.equal(codex.created.length, 0);
  assert.equal(codex.steers.length, 0);
  assert.equal(codex.inspected.length, 0);
  assert.equal(feishu.statusCardsCreated.length, 1);
  assert.equal(feishu.topNotices.length, 1);
});

test('2. Three-tier classification, sorting, caps, collapsible panel, link precedence, secret sanitization, and byte budget', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-model-'));
  const store = new ControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });

  const coord = seedProject(store, dir);
  // Make coordinator have a scheduled reminder and remain idle -> goes to pending
  store.mailbox.scheduleReminder({
    id: 'rem-coord-1',
    projectId: 'proj-alpha',
    taskId: coord.id,
    requestId: 'req-rem-c1',
    status: 'scheduled',
    dueAt: 500_000,
    text: 'Check worker merge status',
    createdAt: 1_000,
  });

  // Urgent item 1: failed worker (older timestamp) with secret in error
  const wFailed = addWorker(store, dir, coord.id, 1, {
    status: 'failed',
    executionStatus: 'failed',
    lastError: 'Auth failed with ghp_1234567890abcdef1234567890abcdef and sk-proj-abcdef1234567890abcdef',
    updatedAt: 5_000,
    chatId: 'oc_worker_failed',
    issueSource: issue(42, { title: 'Very long issue title exceeding twenty eight characters easily' }),
  });
  const btFailed = store.projects.createBusinessTask('proj-alpha', coord.id, {
    kind: 'issue',
    issueId: 'issue-42',
    repository: 'example/project',
    number: 42,
    url: 'https://github.com/example/project/issues/42',
    title: 'Very long issue title exceeding twenty eight characters easily',
  });
  store.projects.assignBusinessTask('proj-alpha', btFailed.id, wFailed.id, coord.id);

  // Urgent item 2: attention worker with open interrupt card (should sort BEFORE failed)
  const reqApproval: PendingRequest = {
    id: 'req-app-1',
    threadId: 'thread-w2',
    turnId: 'turn-w2',
    connectionEpoch: 'ep-1',
    kind: 'approval',
    prompt: 'Run npm publish with token Bearer abcdef1234567890xyz?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const wAttention = addWorker(store, dir, coord.id, 2, {
    status: 'idle',
    executionStatus: 'idle',
    requests: [reqApproval],
    updatedAt: 9_000,
    chatId: 'oc_worker_attn',
    issueSource: issue(77, { title: 'Release verification' }),
  });
  store.outbox.enqueueApprovalCard({
    actorId: wAttention.id,
    request: reqApproval,
    chatId: 'oc_approval_chat',
    groupGeneration: 0,
    ownerId: 'ou_owner',
  });
  const btAttention = store.projects.createBusinessTask('proj-alpha', coord.id, {
    kind: 'issue',
    issueId: 'issue-77',
    repository: 'example/project',
    number: 77,
    url: 'https://github.com/example/project/issues/77',
    title: 'Release verification',
  });
  store.projects.assignBusinessTask('proj-alpha', btAttention.id, wAttention.id, coord.id);

  // Active item: unassociated open running worker with worker group chatId
  addWorker(store, dir, coord.id, 3, {
    status: 'running',
    executionStatus: 'running',
    chatId: 'oc_unassoc_run',
    updatedAt: 20_000,
  });

  // Pending item: active business task whose worker completed -> 待验收归档
  const wDone = addWorker(store, dir, coord.id, 4, {
    status: 'idle',
    executionStatus: 'completed',
    completed: true,
    updatedAt: 15_000,
    issueSource: issue(88, { title: 'Closeout ready bug' }),
  });
  const btCloseout = store.projects.createBusinessTask('proj-alpha', coord.id, {
    kind: 'issue',
    issueId: 'issue-88',
    repository: 'example/project',
    number: 88,
    url: 'https://github.com/example/project/issues/88',
    title: 'Closeout ready bug',
  });
  store.projects.assignBusinessTask('proj-alpha', btCloseout.id, wDone.id, coord.id);

  // Add 8 more active unassociated workers so total open > 10 and verify caps + overflow
  for (let i = 10; i < 18; i++) {
    addWorker(store, dir, coord.id, i, {
      status: 'running',
      executionStatus: 'running',
      updatedAt: 30_000 + i,
    });
  }

  const reader = new ProjectDashboardReader(store, new LiveExecution(), dir);
  const now = 60_000;
  const model = buildProjectStatusSurfaceModel(reader.overview(), 'proj-alpha', now);
  assert.ok(model);

  assert.equal(model.tier, 'urgent');
  assert.equal(model.urgent.length, 2);
  // attention sorts before failed
  assert.equal(model.urgent[0]?.statusKind, 'attention');
  assert.equal(model.urgent[1]?.statusKind, 'failed');
  // link precedence: open interrupt card -> 去审批 ↗
  assert.equal(model.urgent[0]?.link?.kind, 'approval');
  assert.equal(model.urgent[0]?.link?.label, '去审批 ↗');
  assert.match(model.urgent[0]?.link?.url ?? '', /openChatId=oc_approval_chat/);
  // failed worker has chatId oc_worker_failed -> 任务群 ↗
  assert.equal(model.urgent[1]?.link?.kind, 'task-group');
  assert.equal(model.urgent[1]?.link?.label, '任务群 ↗');
  // Issue title prefixed with #42 and <= 28 chars
  assert.ok(model.urgent[1]!.title.startsWith('#42 '));
  assert.ok(Array.from(model.urgent[1]!.title).length <= 28);
  // Secrets redacted and single-line <= 56 chars
  assert.doesNotMatch(model.urgent[1]!.summary, /ghp_|sk-proj-/);
  assert.doesNotMatch(model.urgent[0]!.summary, /abcdef1234567890xyz/);

  // Pending includes 待验收归档 first, then coordinator reminder
  assert.equal(model.pending[0]?.statusKind, 'pending_closeout');
  assert.equal(model.pending[0]?.link?.kind, 'issue');
  assert.equal(model.pending[1]?.title, '项目协调者 · 定时自我唤醒');

  // Active capped at 4, total displayed capped <= 10, overflow recorded
  assert.equal(model.active.length, 4);
  assert.ok(model.urgent.length + model.active.length + model.pending.length <= 10);
  assert.ok(model.overflowCount > 0);
  assert.equal(model.totalOpenCount, 13);

  // Render card JSON 2.0
  const cardJson = renderStatusCardJson(model, { syncedAt: now, cardExpiresAt: now + 14 * DAY_MS });
  assert.ok(Buffer.byteLength(cardJson, 'utf8') <= 64_000);
  const parsed = JSON.parse(cardJson) as {
    schema: string;
    config: { update_multi: boolean; width_mode: string; summary: { content: string } };
    header: { template: string; text_tag_list: unknown[] };
    body: { elements: Array<{ tag: string; expanded?: boolean; content?: string }> };
  };
  assert.equal(parsed.schema, '2.0');
  assert.equal(parsed.config.update_multi, true);
  assert.equal(parsed.header.template, 'red');
  assert.ok(parsed.header.text_tag_list.length <= 3);
  // Total displayed items > 4 -> Group 3 wrapped in collapsed collapsible_panel
  const panel = parsed.body.elements.find(el => el.tag === 'collapsible_panel');
  assert.ok(panel);
  assert.equal(panel.expanded, false);
  // Footer present
  assert.ok(parsed.body.elements.some(el => el.tag === 'markdown' && /控制面只读投影 \(0 Token\)/.test(el.content ?? '')));

  // Orange header when urgent has only question (no failed/approval/permissions)
  const questionReq: PendingRequest = {
    id: 'req-q1',
    threadId: 't-q1',
    turnId: 'turn-q1',
    connectionEpoch: 'ep-q1',
    kind: 'question',
    prompt: 'Which target branch?',
    method: 'item/tool/requestUserInput',
    payload: {},
    isBlocking: true,
  };
  const dir2 = await mkdtemp(join(tmpdir(), 'agent-loop-ss-orange-'));
  const store2 = new ControlPlaneStore(dir2);
  t.after(async () => { store2.close(); await rm(dir2, { recursive: true, force: true }); });
  const coord2 = seedProject(store2, dir2);
  addWorker(store2, dir2, coord2.id, 1, { requests: [questionReq], status: 'idle', executionStatus: 'idle' });
  const reader2 = new ProjectDashboardReader(store2, new LiveExecution(), dir2);
  const orangeModel = buildProjectStatusSurfaceModel(reader2.overview(), 'proj-alpha', 50_000)!;
  const orangeCard = JSON.parse(renderStatusCardJson(orangeModel, { syncedAt: 50_000, cardExpiresAt: 50_000 + 14 * DAY_MS })) as {
    header: { template: string };
  };
  assert.equal(orangeCard.header.template, 'orange');

  // Byte budget guard trims oversized synthetic models safely under 64_000 bytes
  const oversizedModel = {
    ...model,
    urgent: Array.from({ length: 50 }, (_, idx) => ({
      ...model.urgent[0]!,
      key: `u-${idx}`,
      summary: 'A'.repeat(2_000),
    })),
  };
  const boundedJson = renderStatusCardJson(oversizedModel, { syncedAt: now, cardExpiresAt: now + 14 * DAY_MS });
  assert.ok(Buffer.byteLength(boundedJson, 'utf8') <= 64_000);
});

test('3. Idle convergence: closing all tasks transitions card to calm green idle and emits 0 updates as clock advances', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-idle-'));
  const store = new ControlPlaneStore(dir);
  const feishu = new FeishuFake();
  const config = makeConfig(dir);
  let clock = 100_000;

  const coord = seedProject(store, dir);
  const w = addWorker(store, dir, coord.id, 1, { status: 'running', executionStatus: 'running' });
  const bt = store.projects.createBusinessTask('proj-alpha', coord.id, {
    kind: 'manual',
    messageId: 'm1',
    chatId: 'oc_coord_main',
    senderId: 'ou_owner',
    text: 'Fix build warning',
    createdAt: 1_000,
  });
  store.projects.assignBusinessTask('proj-alpha', bt.id, w.id, coord.id);

  const reconciler = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  t.after(async () => { await reconciler.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  // Initial provision while active
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 1);
  assert.equal(feishu.topNotices.length, 1);
  assert.equal(feishu.statusCardsUpdated.length, 0);

  // Close worker and business task -> converges to idle
  const wNow = store.actors.task(w.id);
  wNow.status = 'idle';
  wNow.executionStatus = 'completed';
  store.actors.saveTask(wNow);
  store.actors.recordCompletion({
    operationId: 'op-c1',
    taskId: w.id,
    projectId: 'proj-alpha',
    callerId: coord.id,
    requestId: 'r-c1',
    outcome: 'delivered',
    summary: 'Done',
    deliveryReferences: [],
    inboxSequence: 0,
    pendingInputIds: [],
    at: clock + 100,
  });
  const currentBt = store.projects.getBusinessTask('proj-alpha', bt.id);
  store.projects.setBusinessTaskLifecycle(
    'proj-alpha',
    bt.id,
    currentBt.version,
    { kind: 'historical', outcome: 'delivered', summary: 'Closed cleanly' },
    coord.id,
  );

  clock += 10_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 1);
  const idleCard = JSON.parse(feishu.statusCardsUpdated[0]!.cardJson) as {
    header: { template: string };
    body: { elements: Array<{ content?: string }> };
  };
  assert.equal(idleCard.header.template, 'green');
  assert.match(idleCard.body.elements[0]?.content ?? '', /当前无在制工作/);

  // Advance clock across hours (still < 12 days) -> 0 Feishu calls!
  const updatesAfterIdle = feishu.statusCardsUpdated.length;
  for (let i = 0; i < 10; i++) {
    clock += 5 * 60 * 1000;
    await reconciler.reconcileProject('proj-alpha');
  }
  assert.equal(feishu.statusCardsUpdated.length, updatesAfterIdle);
  assert.equal(feishu.statusCardsCreated.length, 1);
  assert.equal(feishu.sent.length, 0);
});

test('4. Debounced coalescing, urgent fast-path, and 60s active elapsed refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-debounce-'));
  const store = new ControlPlaneStore(dir);
  const feishu = new FeishuFake();
  const config = makeConfig(dir, {
    debounceMs: 60,
    urgentDebounceMs: 15,
    minUpdateIntervalMs: 5_000,
    activeElapsedRefreshMs: 60_000,
  });
  let clock = 1_000_000;

  const coord = seedProject(store, dir);
  const w = addWorker(store, dir, coord.id, 1, { status: 'running', executionStatus: 'running', updatedAt: 990_000 });

  const reconciler = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  t.after(async () => { await reconciler.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 1);

  // Advance past minUpdateIntervalMs, then burst 5 rapid schedule calls
  clock += 6_000;
  for (let i = 1; i <= 5; i++) {
    const tTask = store.actors.task(w.id);
    tTask.reason = `Step ${i}`;
    tTask.updatedAt = clock;
    store.actors.saveTask(tTask);
    reconciler.schedule('proj-alpha');
  }
  await delay(120);
  await reconciler.lanes.drain();
  assert.equal(feishu.statusCardsUpdated.length, 1, 'rapid burst coalesces into single in-place update');
  assert.equal(feishu.sent.length, 0);

  // Within minUpdateIntervalMs (only +1s), urgent transition (to failed) bypasses minUpdateIntervalMs via fast-path
  clock += 1_000;
  const failing = store.actors.task(w.id);
  failing.status = 'failed';
  failing.executionStatus = 'failed';
  failing.recovery.lastError = 'Boom';
  store.actors.saveTask(failing);
  reconciler.schedule('proj-alpha', { urgent: true });
  await delay(50);
  await reconciler.lanes.drain();
  assert.equal(feishu.statusCardsUpdated.length, 2, 'urgent transition updates immediately on fast-path');

  // Recover back to active running, wait for elapsed refresh threshold (60s)
  clock += 6_000;
  const activeAgain = store.actors.task(w.id);
  activeAgain.status = 'running';
  activeAgain.executionStatus = 'running';
  activeAgain.recovery.lastError = null;
  activeAgain.updatedAt = clock;
  store.actors.saveTask(activeAgain);
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 3);

  // At +30s: no refresh yet
  clock += 30_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 3);

  // At +65s from lastSyncedAt: active elapsed refresh triggers
  clock += 35_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 4);
});

test('5. Strict monotonic sequence persists before remote call across failures and restarts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-seq-'));
  const feishu = new FeishuFake();
  const config = makeConfig(dir, { minUpdateIntervalMs: 1_000 });
  let clock = 2_000_000;

  let store: ControlPlaneStore | null = new ControlPlaneStore(dir);
  let activeReconciler: ProjectStatusSurfaceReconciler | null = null;
  t.after(async () => {
    await activeReconciler?.close();
    store?.close();
    await rm(dir, { recursive: true, force: true });
  });

  const coord = seedProject(store, dir);
  const w = addWorker(store, dir, coord.id, 1, { status: 'running', executionStatus: 'running' });

  const r1 = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  activeReconciler = r1;
  await r1.reconcileProject('proj-alpha');
  assert.equal(store.statusSurfaces.get('proj-alpha')?.sequence, 0);

  // Trigger update that fails on remote call (simulating timeout / crash)
  clock += 2_000;
  const t1 = store.actors.task(w.id);
  t1.reason = 'First change';
  store.actors.saveTask(t1);
  feishu.statusCardUpdateError = new Error('network timeout');
  await r1.reconcileProject('proj-alpha');
  assert.equal(store.statusSurfaces.get('proj-alpha')?.sequence, 1);
  assert.equal(store.statusSurfaces.get('proj-alpha')?.state, 'degraded');
  await r1.close();
  activeReconciler = null;
  store.close();
  store = null;

  // Simulate process restart with new Store and Reconciler
  feishu.statusCardUpdateError = null;
  clock += 10_000;
  store = new ControlPlaneStore(dir);
  const r2 = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  activeReconciler = r2;

  await r2.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 1);
  // Sequence 1 was reserved before the failed call, so retry MUST use sequence 2 (never reusing 1)
  assert.equal(feishu.statusCardsUpdated[0]?.sequence, 2);
  assert.equal(store.statusSurfaces.get('proj-alpha')?.sequence, 2);
  assert.equal(store.statusSurfaces.get('proj-alpha')?.state, 'active');
});

test('6. 12-day proactive rotation, 200740 unrecoverable self-healing, and groupGeneration rebuild', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-rotation-'));
  const store = new ControlPlaneStore(dir);
  const feishu = new FeishuFake();
  const config = makeConfig(dir, { minUpdateIntervalMs: 1_000, rotateAfterDays: 12 });
  let clock = 10_000_000;

  const coord = seedProject(store, dir, 'oc_gen0');
  const w = addWorker(store, dir, coord.id, 1, { status: 'running', executionStatus: 'running' });

  const reconciler = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  t.after(async () => { await reconciler.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated[0]?.cardId, 'ck_status_1');
  assert.equal(feishu.topNotices[0]?.messageId, 'om_status_1');

  // 12-day proactive rotation
  clock += 12 * DAY_MS;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 2);
  assert.equal(feishu.statusCardsCreated[1]?.cardId, 'ck_status_2');
  assert.equal(feishu.topNotices[1]?.messageId, 'om_status_2');
  assert.equal(store.statusSurfaces.get('proj-alpha')?.sequence, 0);
  // Old card ck_status_1 was archived in-place
  assert.equal(feishu.statusCardsUpdated.length, 1);
  assert.equal(feishu.statusCardsUpdated[0]?.cardId, 'ck_status_1');
  const archived = JSON.parse(feishu.statusCardsUpdated[0]!.cardJson) as { header: { template: string } };
  assert.equal(archived.header.template, 'grey');

  // StatusCardUnrecoverableError (200740) self-healing on update
  clock += 2_000;
  const t1 = store.actors.task(w.id);
  t1.reason = 'Trigger update';
  store.actors.saveTask(t1);
  let throwOnce = true;
  const originalUpdate = feishu.updateStatusCard.bind(feishu);
  feishu.updateStatusCard = async input => {
    if (throwOnce) {
      throwOnce = false;
      throw new StatusCardUnrecoverableError(200740, 'card entity expired');
    }
    return originalUpdate(input);
  };
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 3);
  assert.equal(feishu.statusCardsCreated[2]?.cardId, 'ck_status_3');
  assert.equal(feishu.topNotices[2]?.messageId, 'om_status_3');
  assert.equal(store.statusSurfaces.get('proj-alpha')?.state, 'active');

  // Group generation change (retire old group, bind new group)
  store.actors.retireGroup(coord.id, 'oc_gen0');
  store.actors.bindGroup(coord.id, 'oc_gen1', clock);
  clock += 100;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 4);
  assert.equal(feishu.statusCardsCreated[3]?.chatId, 'oc_gen1');
  assert.equal(feishu.topNotices[3]?.chatId, 'oc_gen1');
  assert.equal(store.statusSurfaces.get('proj-alpha')?.groupGeneration, 1);
});

test('7. 429 rate-limit backoff honoring retryAfterMs and TopNoticePermissionError graceful degradation', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-degrade-'));
  const store = new ControlPlaneStore(dir);
  const feishu = new FeishuFake();
  const config = makeConfig(dir, { minUpdateIntervalMs: 1_000 });
  let clock = 5_000_000;

  const coord = seedProject(store, dir);
  const w = addWorker(store, dir, coord.id, 1, { status: 'running', executionStatus: 'running' });

  // TopNoticePermissionError does not block card creation or subsequent updates
  feishu.topNoticeError = new TopNoticePermissionError(99991672, 'missing chat_top_notice scope');
  const reconciler = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  t.after(async () => { await reconciler.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 1);
  assert.equal(store.statusSurfaces.get('proj-alpha')?.pinnedMessageId, 'permission_denied');
  assert.equal(store.statusSurfaces.get('proj-alpha')?.state, 'active');

  // Subsequent reconciles do not spam putChatTopNotice when permission_denied is recorded
  feishu.topNoticeError = null;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.topNotices.length, 0);

  // 429 rate-limit backoff honoring retryAfterMs = 30_000
  clock += 2_000;
  const t1 = store.actors.task(w.id);
  t1.reason = 'Update hitting 429';
  store.actors.saveTask(t1);
  feishu.statusCardUpdateError = new FeishuRateLimitError(99991400, 'rate limit', 30_000);
  await reconciler.reconcileProject('proj-alpha');

  const degraded = store.statusSurfaces.get('proj-alpha');
  assert.equal(degraded?.state, 'degraded');
  assert.equal(degraded?.nextRetryAt, clock + 30_000);

  // Within backoff (+15s): decision is defer, 0 calls made
  feishu.statusCardUpdateError = null;
  clock += 15_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 0);

  // Past backoff (+16s -> total +31s): update succeeds
  clock += 16_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 1);
  assert.equal(store.statusSurfaces.get('proj-alpha')?.state, 'active');

  // Verify pure decision helper directly for disabled / missing chatId
  const noopDecision = decideStatusSurfaceAction({
    record: null,
    chatId: null,
    groupGeneration: 0,
    model: buildProjectStatusSurfaceModel(new ProjectDashboardReader(store).overview(), 'proj-alpha', clock)!,
    now: clock,
    options: {
      enabled: true,
      pinTopNotice: true,
      minUpdateIntervalMs: 5_000,
      activeElapsedRefreshMs: 60_000,
      rotateAfterDays: 12,
    },
  });
  assert.deepEqual(noopDecision, { kind: 'noop' });
});

test('8. FeishuAdapter unit tests for createStatusCard, updateStatusCard (429 & 200740), and putChatTopNotice', async () => {
  const createdCards: Array<{ type: string; data: string }> = [];
  const createdMessages: Array<{ receive_id: string; msg_type: string; content: string; uuid?: string }> = [];
  const updatedCards: Array<{ card_id: string; sequence: number; uuid?: string; cardData: string }> = [];
  const topNotices: Array<{ chat_id: string; notice: Array<{ action_type?: string; message_id?: string }> }> = [];

  let updateImpl: () => Promise<{ code?: number; msg?: string; data?: Record<string, unknown> }> = async () => ({ code: 0, msg: 'ok' });
  let topNoticeImpl: () => Promise<{ code?: number; msg?: string; data?: Record<string, unknown> }> = async () => ({ code: 0, msg: 'ok' });

  const api: NonNullable<FeishuDependencies['api']> = {
    chat: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      get: async () => ({ code: 0, data: {} }),
      create: async () => ({ code: 0, data: { chat_id: 'oc_1' } }),
    },
    chatTopNotice: {
      putTopNotice: async payload => {
        topNotices.push({
          chat_id: payload!.path.chat_id,
          notice: payload!.data.chat_top_notice,
        });
        return topNoticeImpl();
      },
    },
    message: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      create: async payload => {
        createdMessages.push(payload!.data);
        return { code: 0, data: { message_id: 'om_card_msg_1' } };
      },
    },
    messageResource: {
      get: async () => {
        throw new Error('not used');
      },
    },
  };

  const cardkit: NonNullable<FeishuDependencies['cardkit']> = {
    card: {
      create: async payload => {
        createdCards.push(payload!.data);
        return { code: 0, data: { card_id: 'ck_card_1' } };
      },
      idConvert: async () => ({ code: 0, data: { card_id: 'ck_card_1' } }),
      update: async payload => {
        updatedCards.push({
          card_id: payload!.path.card_id,
          sequence: payload!.data.sequence,
          uuid: payload!.data.uuid,
          cardData: payload!.data.card.data,
        });
        return updateImpl();
      },
    },
    cardElement: {
      patch: async () => ({ code: 0, data: {} }),
      delete: async () => ({ code: 0, data: {} }),
    },
  };

  const adapter = new FeishuAdapter(
    { appId: 'app-1', appSecret: 'sec-1', userOpenId: 'ou_owner' },
    { api, cardkit, cardkitNative: true },
  );

  // createStatusCard
  const delivery = await adapter.createStatusCard({
    chatId: 'oc_group_1',
    id: 'proj-alpha:g0:init',
    cardJson: '{"schema":"2.0"}',
  });
  assert.equal(delivery.cardId, 'ck_card_1');
  assert.equal(delivery.messageId, 'om_card_msg_1');
  assert.equal(createdCards.length, 1);
  assert.equal(createdCards[0]?.type, 'card_json');
  assert.equal(createdMessages[0]?.msg_type, 'interactive');
  assert.deepEqual(JSON.parse(createdMessages[0]!.content), { type: 'card', data: { card_id: 'ck_card_1' } });

  // updateStatusCard success even without data field
  await adapter.updateStatusCard({
    cardId: 'ck_card_1',
    sequence: 1,
    uuid: 'u-1',
    cardJson: '{"schema":"2.0","v":1}',
  });
  assert.equal(updatedCards.length, 1);
  assert.equal(updatedCards[0]?.sequence, 1);

  // HTTP 429 with x-ogw-ratelimit-reset header
  updateImpl = async () => {
    const err = new Error('Request failed with status code 429') as Error & { response: unknown };
    err.response = {
      status: 429,
      headers: { 'x-ogw-ratelimit-reset': '17' },
      data: { code: 99991400, msg: 'too many requests' },
    };
    throw err;
  };
  await assert.rejects(
    adapter.updateStatusCard({ cardId: 'ck_card_1', sequence: 2, uuid: 'u-2', cardJson: '{}' }),
    error => error instanceof FeishuRateLimitError && error.retryAfterMs === 17_000,
  );

  // 200740 unrecoverable card error
  updateImpl = async () => ({ code: 200740, msg: 'card expired' });
  await assert.rejects(
    adapter.updateStatusCard({ cardId: 'ck_card_1', sequence: 3, uuid: 'u-3', cardJson: '{}' }),
    error => error instanceof StatusCardUnrecoverableError && error.code === 200740,
  );

  // putChatTopNotice success + action_type "1"
  await adapter.putChatTopNotice({ chatId: 'oc_group_1', messageId: 'om_card_msg_1' });
  assert.deepEqual(topNotices[0], {
    chat_id: 'oc_group_1',
    notice: [{ action_type: '1', message_id: 'om_card_msg_1' }],
  });

  // TopNoticePermissionError (99991672)
  topNoticeImpl = async () => ({ code: 99991672, msg: 'permission denied' });
  await assert.rejects(
    adapter.putChatTopNotice({ chatId: 'oc_group_1', messageId: 'om_card_msg_1' }),
    error => error instanceof TopNoticePermissionError && error.code === 99991672,
  );

  // TaskGroupUnavailable (232009)
  topNoticeImpl = async () => ({ code: 232009, msg: 'group dissolved' });
  await assert.rejects(
    adapter.putChatTopNotice({ chatId: 'oc_group_1', messageId: 'om_card_msg_1' }),
    TaskGroupUnavailable,
  );

  // Lazy api initialization on a native (non-injected) FeishuAdapter must not disable CardKit status cards
  const nativeAdapter = new FeishuAdapter({ appId: 'app-id', appSecret: 'app-secret', userOpenId: 'owner' });
  assert.equal(nativeAdapter.supportsStatusCards, true);
  const apiOnlyAdapter = new FeishuAdapter({ appId: 'app-id', appSecret: 'app-secret', userOpenId: 'owner' }, { api });
  assert.equal(apiOnlyAdapter.supportsStatusCards, false);
  await assert.rejects(
    apiOnlyAdapter.createStatusCard({ chatId: 'oc_group_1', id: 'no-ck', cardJson: '{}' }),
    /CardKit is unavailable/,
  );
});

test('9. Urgent elapsed refresh, second urgent fast-path, sequence limit rotation, debounce preservation, and markdown escaping', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-edges-'));
  const store = new ControlPlaneStore(dir);
  const feishu = new FeishuFake();
  const config = makeConfig(dir, {
    debounceMs: 80,
    urgentDebounceMs: 15,
    minUpdateIntervalMs: 5_000,
    activeElapsedRefreshMs: 60_000,
  });
  let clock = 5_000_000;

  const coord = seedProject(store, dir);
  const w1 = addWorker(store, dir, coord.id, 1, {
    status: 'failed',
    executionStatus: 'failed',
    prompt: '[Bug] <script>*bold*</script>',
    updatedAt: clock - 120_000,
    attempts: 2,
    lastError: 'Error <42> *boom* `cmd`',
  });

  const reconciler = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  t.after(async () => { await reconciler.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 1);
  const initialCard = feishu.statusCardsCreated[0]!.cardJson;
  assert.match(initialCard, /异常 2m/);
  assert.match(initialCard, /&lt;script&gt;/);
  assert.match(initialCard, /&lt;42&gt;/);

  // Within minUpdateIntervalMs (+1s), a second urgent item still bypasses minUpdateIntervalMs on fast-path
  clock += 1_000;
  addWorker(store, dir, coord.id, 2, {
    status: 'paused',
    reason: 'Need second human decision',
    updatedAt: clock,
  });
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 1);

  // Elapsed refresh also fires while in urgent tier (not only active)
  clock += 65_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 2);

  // respectPendingDebounce prevents periodic tick from prematurely cutting an active debounce window
  clock += 6_000;
  const w1Now = store.actors.task(w1.id);
  w1Now.recovery.lastError = 'Updated error text';
  store.actors.saveTask(w1Now);
  reconciler.schedule('proj-alpha');
  await reconciler.reconcileAll({ respectPendingDebounce: true });
  assert.equal(feishu.statusCardsUpdated.length, 2, 'tick respects pending debounce window');
  await delay(120);
  await reconciler.lanes.drain();
  assert.equal(feishu.statusCardsUpdated.length, 3);

  // Sequence approaching int32 threshold triggers proactive rotation
  const rec = store.statusSurfaces.get('proj-alpha')!;
  store.statusSurfaces.upsert({ ...rec, sequence: 2_000_000_000 });
  clock += 10_000;
  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 2);
  assert.equal(store.statusSurfaces.get('proj-alpha')?.sequence, 0);
});

test('10. Open business decision interrupts enter urgent tier and update reconciler digest on creation and resolution', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-ss-decisions-'));
  const store = new ControlPlaneStore(dir);
  const feishu = new FeishuFake();
  const config = makeConfig(dir, { minUpdateIntervalMs: 5_000 });
  let clock = 8_000_000;

  const coord = seedProject(store, dir);
  const bt = store.projects.createBusinessTask('proj-alpha', coord.id, {
    kind: 'manual',
    messageId: 'm-dec',
    chatId: 'oc_coord_main',
    senderId: 'ou_owner',
    text: 'Ship async decision control plane',
    createdAt: clock - 30_000,
  });

  const reconciler = new ProjectStatusSurfaceReconciler({
    config,
    store,
    feishu,
    reader: new ProjectDashboardReader(store, new LiveExecution(), dir),
    now: () => clock,
  });
  t.after(async () => { await reconciler.close(); store.close(); await rm(dir, { recursive: true, force: true }); });

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsCreated.length, 1);
  const initialCard = JSON.parse(feishu.statusCardsCreated[0]!.cardJson) as { header: { template: string } };
  assert.equal(initialCard.header.template, 'wathet');

  // Create an open review decision interrupt -> urgent fast-path updates status card immediately.
  clock += 1_000;
  const { decision } = store.decisions.createDecision({
    projectId: 'proj-alpha',
    businessTaskId: bt.id,
    coordinatorId: coord.id,
    kind: 'review',
    reviewStage: 'plan',
    title: 'Approve unit 04 architecture',
    summary: 'Compact Feishu card with single-line form note.',
    recommendation: 'Approve compact layout.',
    requestId: 'req-ss-dec-1',
    now: clock,
  });

  const urgentModel = buildProjectStatusSurfaceModel(
    new ProjectDashboardReader(store, new LiveExecution(), dir).overview(),
    'proj-alpha',
    clock + 60_000,
    store.decisions.listOpen('proj-alpha'),
  )!;
  assert.equal(urgentModel.tier, 'urgent');
  assert.equal(urgentModel.totalUrgentCount, 1);
  assert.equal(urgentModel.urgent[0]?.key, `business:${bt.id}`);
  assert.equal(urgentModel.urgent[0]?.subLabel, '方案拍板');
  assert.match(urgentModel.urgent[0]?.summary ?? '', /Approve unit 04 architecture/);

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 1);
  const urgentCard = JSON.parse(feishu.statusCardsUpdated[0]!.cardJson) as {
    header: { template: string; text_tag_list: Array<{ text: { content: string } }> };
    body: { elements: Array<{ content?: string }> };
  };
  assert.equal(urgentCard.header.template, 'orange');
  assert.ok(urgentCard.header.text_tag_list.some(tag => tag.text.content === '需介入 1'));
  assert.match(urgentCard.body.elements[0]?.content ?? '', /Approve unit 04 architecture/);
  assert.match(urgentCard.body.elements[0]?.content ?? '', /方案拍板/);

  // Resolve the decision -> digest changes and status card exits urgent tier.
  clock += 1_000;
  store.decisions.resolveDecision({
    decisionId: decision.id,
    expectedVersion: 1,
    action: 'approve',
    channel: 'local_web',
    actorIdentity: 'loopback-owner',
    idempotencyKey: 'idem-ss-1',
    now: clock,
  });

  await reconciler.reconcileProject('proj-alpha');
  assert.equal(feishu.statusCardsUpdated.length, 2);
  const clearedCard = JSON.parse(feishu.statusCardsUpdated[1]!.cardJson) as {
    header: { template: string };
    body: { elements: Array<{ content?: string }> };
  };
  assert.equal(clearedCard.header.template, 'wathet');
  assert.doesNotMatch(JSON.stringify(clearedCard), /Approve unit 04 architecture/);
});
