import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startDashboard } from '../src/dashboard/server.js';
import { ProjectDashboardReader, type ProjectDashboard, type ProjectTaskCard } from '../src/dashboard/reader.js';
import { buildTaskDisplayModel } from '../src/dashboard/presentation.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import type { Task } from '../src/domain.js';

function seedCoordinator(store: ControlPlaneStore, projectId: string, name: string, directory: string, id: string, title: string, patch: Partial<Task> = {}): Task {
  const now = Date.now();
  store.projects.ensureProjectRow({ id: projectId, name, directory, repositories: [], instructions: '' });
  const created = store.actors.createCoordinator({
    id, projectId, sourceId: `${id}:source`, prompt: title, contextDirectory: '/tmp/' + id, skillPath: null, createdAt: now,
  });
  const next: Task = {
    ...created,
    status: 'running',
    executionStatus: 'running',
    chatId: 'chat:' + id,
    threadId: 'thread:' + id,
    threadBackend: 'codex',
    turnId: 'turn:' + id,
    ...patch,
  };
  store.actors.saveTask(next);
  return next;
}

function seedWorker(store: ControlPlaneStore, projectId: string, coordinatorId: string, id: string, title: string, patch: Partial<Task> = {}): Task {
  const now = Date.now();
  const created = store.actors.createWorker({
    id,
    projectId,
    sourceId: `${id}:source`,
    prompt: title,
    dispatchedAt: now,
    dispatchRequestId: `req:${id}`,
    dispatchedByActorId: coordinatorId,
    contextDirectory: '/tmp/' + id,
    skillPath: null,
    execution: testExecution.worker,
    createdAt: now,
  });
  const next: Task = {
    ...created,
    status: 'running',
    executionStatus: 'running',
    chatId: 'chat:' + id,
    threadId: 'thread:' + id,
    threadBackend: 'codex',
    turnId: 'turn:' + id,
    ...patch,
  };
  store.actors.saveTask(next);
  return next;
}

test('overview retains every explicit coordinator, open task state and formal completion outcome', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-overview-lifecycle-'));
  const store = new ControlPlaneStore(root), source = new ExecutionFixture();
  let dashboard: Awaited<ReturnType<typeof startDashboard>> | undefined;
  t.after(async () => { await dashboard?.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  const coordinator = seedCoordinator(store, 'project-a', 'Project A', join(root, 'project-a'), 'coordinator', 'Coordinator A', { status: 'idle', executionStatus: 'idle' });
  const empty = seedCoordinator(store, 'project-b', 'Project B', join(root, 'project-b'), 'empty-coordinator', 'Coordinator B', { status: 'paused', executionStatus: 'unknown' });
  const states = [
    { id: 'pending', status: 'pending', executionStatus: 'unbound' },
    { id: 'running', status: 'running', executionStatus: 'running' },
    { id: 'idle', status: 'idle', executionStatus: 'idle' },
    { id: 'paused', status: 'paused', executionStatus: 'interrupted' },
    { id: 'failed', status: 'failed', executionStatus: 'failed' },
    { id: 'turn-complete', status: 'idle', executionStatus: 'completed' },
    { id: 'unknown', status: 'idle', executionStatus: 'unknown' },
  ] satisfies Pick<Task, 'id' | 'status' | 'executionStatus'>[];
  for (const state of states) {
    seedWorker(store, 'project-a', coordinator.id, state.id, state.id, state);
  }
  for (const outcome of ['delivered', 'terminated'] as const) {
    const value = seedWorker(store, 'project-a', coordinator.id, outcome, outcome);
    store.actors.recordCompletion({
      taskId: value.id,
      callerId: coordinator.id,
      projectId: 'project-a',
      requestId: 'complete-' + outcome,
      outcome,
      summary: outcome + ' fact',
      deliveryReferences: [outcome + ' reference'],
      inboxSequence: 0,
      pendingInputIds: [],
      at: 20,
      operationId: 'completion-' + outcome,
    });
  }
  dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0, host: '127.0.0.1' });
  const snapshot: { tasks: ProjectTaskCard[]; projects: ProjectDashboard[] } = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.deepEqual(snapshot.projects.map(project => project.coordinatorTaskId).sort(), [coordinator.id, empty.id].sort());
  assert.deepEqual(snapshot.projects.find(project => project.id === 'project-b')?.tasks.map(value => value.id), [empty.id]);
  const project = snapshot.projects.find(project => project.id === 'project-a'); assert.ok(project);
  for (const state of states) {
    const card: ProjectTaskCard | undefined = project.tasks.find(value => value.id === state.id); assert.ok(card);
    assert.equal(card.status, state.status); assert.equal(card.executionStatus, state.executionStatus);
    assert.deepEqual(card.lifecycle, { kind: 'open' });
    assert.deepEqual(snapshot.tasks.find(value => value.id === card.id), card);
  }
  for (const outcome of ['delivered', 'terminated'] as const) {
    const card: ProjectTaskCard | undefined = project.tasks.find(value => value.id === outcome); assert.ok(card?.lifecycle.kind === 'completed');
    assert.equal(card.lifecycle.outcome, outcome); assert.equal(card.lifecycle.at, 20);
    const detail = await (await fetch(dashboard.url + '/api/tasks/' + outcome)).json();
    assert.deepEqual(detail.task.lifecycle, card.lifecycle);
  }
  assert.deepEqual(source.reads.sort(), ['thread:delivered', 'thread:terminated'].sort());
});

test('work summaries use published current Thread events, reasons and no record without inventing times', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dashboard-work-summary-'));
  const store = new ControlPlaneStore(root), source = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const coordinator = seedCoordinator(store, 'project-a', 'Project A', root, 'coordinator', 'Coordinator');
  const workers = ['live', 'stale-thread', 'reason', 'empty', 'historical'].map(id => seedWorker(store, 'project-a', coordinator.id, id, id));
  const historical = workers.find(worker => worker.id === 'historical'); assert.ok(historical?.threadId);
  source.publish(historical.id, { threadId: historical.threadId, turnId: 'old-turn', itemId: 'history', kind: 'agent_message', label: 'Agent', text: 'Canonical history only', createdAt: 10 });
  source.restart();
  const live = store.actors.task('live'); live.status = 'paused'; live.reason = 'Operator pause'; live.updatedAt = 9000; store.actors.saveTask(live);
  const reason = store.actors.task('reason'); reason.reason = 'Needs input'; reason.updatedAt = 8000; store.actors.saveTask(reason);
  source.publish('live', { threadId: live.threadId!, turnId: live.turnId, itemId: 'live', kind: 'tool_end', label: '命令 · completed', text: '$ npm test\nPRIVATE_OUTPUT', createdAt: 21 });
  source.publish('stale-thread', { threadId: 'previous-thread', turnId: 'previous-turn', itemId: 'old', kind: 'agent_message', label: 'Agent', text: 'Obsolete Thread event', createdAt: 99 });
  const reader = new ProjectDashboardReader(store, source.execution);
  const card = (id: string) => { const result = reader.overview().tasks.find(value => value.id === id); assert.ok(result); return result; };
  assert.deepEqual(source.reads, []);
  const liveCard = card('live'); assert.equal(liveCard.workSummary.kind, 'event');
  if (liveCard.workSummary.kind === 'event') {
    assert.equal(liveCard.workSummary.event.createdAt, 21);
    assert.equal(liveCard.workSummary.event.text, '$ npm test');
  }
  assert.equal(liveCard.status, 'paused'); assert.equal(liveCard.waitingReason, 'Operator pause');
  assert.equal(card('stale-thread').latestActivity, null);
  assert.deepEqual(card('stale-thread').workSummary, { kind: 'no-record' });
  assert.deepEqual(card('reason').workSummary, { kind: 'waiting', text: 'Needs input', createdAt: null });
  assert.deepEqual(card('empty').workSummary, { kind: 'no-record' });
  assert.deepEqual(card('historical').workSummary, { kind: 'no-record' });
  const detail = await reader.taskDetail(historical.id); assert.ok(detail);
  assert.match(JSON.stringify(detail.timeline), /Canonical history only/);
  assert.deepEqual(card('historical').workSummary, { kind: 'no-record' });
  assert.equal(card('historical').latestActivity, null);
  const rebound = store.actors.task('live'); rebound.threadId = 'replacement'; store.actors.saveTask(rebound);
  assert.deepEqual(card('live').workSummary, { kind: 'waiting', text: 'Operator pause', createdAt: null });
  source.execution.reset();
  assert.deepEqual(card('live').workSummary, { kind: 'waiting', text: 'Operator pause', createdAt: null });
  assert.deepEqual(source.reads, [historical.threadId]);
});

test('project dashboard uses ledger membership and redacted task events', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-coordinator-'));
  const store = new ControlPlaneStore(root); const source = new ExecutionFixture();
  let worker!: Task;
  store.transaction(() => {
    const coordinator = seedCoordinator(store, 'project-a', 'Project A', join(root, 'a'), 'coordinator', 'Coordinate release');
    worker = seedWorker(store, 'project-a', coordinator.id, 'worker', 'Implement dashboard');
    seedWorker(store, 'project-a', coordinator.id, 'second-worker', 'Verify dashboard');
    const otherCoord = seedCoordinator(store, 'project-b', 'Project B', join(root, 'b'), 'coord-b', 'Other coordinator');
    seedWorker(store, 'project-b', otherCoord.id, 'foreign', 'Other project');
    source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'agent', kind: 'agent_message', label: 'Agent', text: 'Visible progress', createdAt: Date.now() });
    source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'tool', kind: 'tool_end', label: '命令 · completed · exit 0', text: '$ npm test', createdAt: Date.now() });
    source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'legacy-tool', kind: 'tool_end', label: '命令 · completed · exit 0', text: '$ npm test\nSECRET_OUTPUT', createdAt: Date.now() });
    source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'tool', kind: 'tool_output', label: '工具输出', text: 'SECRET_OUTPUT', createdAt: Date.now() });
    for (let index = 0; index < 501; index++) source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'legacy-tool-' + index, kind: 'tool_output', label: '工具输出', text: 'OLD_OUTPUT_' + index, createdAt: Date.now() });
    source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'after-gap', kind: 'agent_message', label: '最终回答', text: 'VISIBLE_AFTER_GAP', createdAt: Date.now() });
    store.mailbox.receive(worker.id, { id: 'long-input', chatId: worker.chatId!, senderId: 'owner', text: 'x'.repeat(40_000), attachments: [], createdAt: Date.now(), chatType: 'group' }, 'user');
  });
  const dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0 });
  t.after(async () => { await dashboard.close(); store.close(); await rm(root, { recursive: true, force: true }); });

  const projects = await (await fetch(dashboard.url + '/api/projects')).json();
  const projectA = projects.find((item: { id: string }) => item.id === 'project-a');
  assert.ok(projectA);
  assert.deepEqual(projectA.tasks.map((item: { id: string; role: string }) => [item.id, item.role]).sort(), [
    ['coordinator', 'coordinator'], ['worker', 'worker'], ['second-worker', 'worker'],
  ].sort());
  assert.equal(projectA.tasks.some((item: { id: string }) => item.id === 'foreign'), false);
  const workerCard = projectA.tasks.find((item: { id: string }) => item.id === worker.id);
  assert.match(workerCard.latestActivity.text, /VISIBLE_AFTER_GAP/);

  const detail = await (await fetch(dashboard.url + '/api/tasks/' + worker.id)).json();
  assert.equal(detail.projectId, 'project-a');
  assert.equal(detail.inputs.find((input: { id: string }) => input.id === 'long-input').text.length, 32_770);
  assert.equal(detail.timeline.some((event: { kind: string }) => event.kind === 'tool_output'), false);
  assert.equal(detail.timeline.some((event: { type: string }) => event.type === 'INPUT'), true);
  assert.equal(detail.timeline.some((event: { type: string }) => event.type === 'NARRATIVE'), true);
  assert.equal(detail.timeline.some((event: { type: string }) => event.type === 'TOOL_CALL'), true);
  assert.equal(detail.timeline.some((event: { type: string }) => event.type === 'OUTPUT'), true);
  assert.equal(detail.timeline.some((event: { type: string }) => event.type === 'WAITING'), false);
  assert.doesNotMatch(JSON.stringify(detail.timeline), /tool_output|SECRET_OUTPUT/);
  assert.doesNotMatch(JSON.stringify(detail), /SECRET_OUTPUT/);
  assert.match(JSON.stringify(detail), /VISIBLE_AFTER_GAP/);

  const controller = new AbortController();
  const cursor = source.execution.cursor;
  source.publish(worker.id, { threadId: worker.threadId!, turnId: worker.turnId, itemId: 'new', kind: 'agent_message', label: 'Agent', text: 'VISIBLE_AFTER_GAP', createdAt: Date.now() });
  const stream = await fetch(dashboard.url + '/api/events?taskId=' + worker.id + '&after=' + encodeURIComponent(cursor), { signal: controller.signal });
  const streamReader = stream.body!.getReader(); let streamText = '';
  for (let attempt = 0; attempt < 5 && !streamText.includes('VISIBLE_AFTER_GAP'); attempt++) {
    const chunk = await streamReader.read(); streamText += new TextDecoder().decode(chunk.value);
  }
  controller.abort();
  assert.doesNotMatch(streamText, /tool_output|SECRET_OUTPUT/);
  assert.match(streamText, /VISIBLE_AFTER_GAP/);
});

test('coordinator timeline includes explicit_group verbatim outputs attached to matching turn and omits dropped/system/mirror outbox rows', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-group-out-'));
  const store = new ControlPlaneStore(root);
  const source = new ExecutionFixture();
  const notified: string[] = [];
  store.onActorMessage(actorId => notified.push(actorId));
  let coord!: Task;
  let sentOutId = '';
  let uncertainOutId = '';
  let droppedOutId = '';
  store.transaction(() => {
    coord = seedCoordinator(store, 'project-g', 'Project G', join(root, 'g'), 'coord-g', 'Coordinate');
    const saved = { ...coord, threadId: 'thread-g', threadBackend: 'codex' as const, turnId: 'turn-g-1', chatId: 'oc_g', status: 'idle' as const, executionStatus: 'completed' as const };
    store.actors.saveTask(saved);
    coord = saved;
    const base = Date.now();
    source.publish(coord.id, { threadId: 'thread-g', turnId: 'turn-g-1', itemId: 'p1', kind: 'agent_message', label: 'Agent', text: '正在处理', createdAt: base - 500 });
    sentOutId = store.outbox.enqueueGroupMessage(coord.id, '群里看到的原文', { project_id: 'project-g', request_id: 'g-1', chat_id: 'oc_g', generation: 0 });
    uncertainOutId = store.outbox.enqueueGroupMessage(coord.id, '状态待确认的群消息', { project_id: 'project-g', request_id: 'g-2', chat_id: 'oc_g', generation: 0 });
    droppedOutId = store.outbox.enqueueGroupMessage(coord.id, '已丢弃旧群消息', { project_id: 'project-g', request_id: 'g-3', chat_id: 'oc_g', generation: 0 });
    store.outbox.enqueue(coord.id, '系统通知不入实时流', 'sys-1');
    store.outbox.enqueueUserMirror(coord.id, '【来自本机看板】用户输入镜像', 'web:1', { chat_id: 'oc_g', generation: 0 });
    store.outbox.markOutput(uncertainOutId, 'uncertain', 'timeout');
    store.outbox.markOutput(droppedOutId, 'dropped', 'stale');
    source.publish(coord.id, { threadId: 'thread-g', turnId: 'turn-g-1', itemId: 'f1', kind: 'agent_message', label: '最终回答', text: '内部收尾总结', createdAt: base + 500 });
  });
  const dashboard = await startDashboard({ execution: source.execution, dataDir: root, port: 0 });
  t.after(async () => { await dashboard.close(); store.close(); await rm(root, { recursive: true, force: true }); });

  const beforeSent = await (await fetch(dashboard.url + '/api/tasks/' + coord.id)).json();
  const pendingEntry = beforeSent.timeline.find((e: { id: string }) => e.id === 'group-out:' + sentOutId);
  assert.ok(pendingEntry, 'Expected explicit_group entry while pending');
  assert.equal(pendingEntry.label, '飞书群发送中');
  assert.equal(pendingEntry.turnId, 'turn-g-1');
  assert.equal(pendingEntry.text, '群里看到的原文');
  assert.ok(beforeSent.timeline.some((e: { id: string; label: string }) => e.id === 'group-out:' + uncertainOutId && e.label === '飞书群状态待确认'));
  assert.ok(!beforeSent.timeline.some((e: { id: string }) => e.id === 'group-out:' + droppedOutId));
  assert.doesNotMatch(JSON.stringify(beforeSent.timeline), /系统通知不入实时流|用户输入镜像/);

  // Transitioning explicit_group to sent emits one actor-message notification; repeat is a no-op
  const notifyBefore = notified.length;
  store.outbox.markOutput(sentOutId, 'sent');
  store.outbox.markOutput(sentOutId, 'sent');
  assert.equal(notified.length, notifyBefore + 1);

  const afterSent = await (await fetch(dashboard.url + '/api/tasks/' + coord.id)).json();
  const sentEntry = afterSent.timeline.find((e: { id: string }) => e.id === 'group-out:' + sentOutId);
  assert.equal(sentEntry.label, '已发飞书群');
  assert.equal(sentEntry.turnId, 'turn-g-1');
  const ids = afterSent.timeline.map((e: { text: string }) => e.text);
  assert.ok(ids.indexOf('正在处理') < ids.indexOf('群里看到的原文'));
  assert.ok(ids.indexOf('群里看到的原文') < ids.indexOf('内部收尾总结'));
});

test('coordinator display keeps fixed project identity without leaking system prompt or hijacking ticket refs while workers keep extracting them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-coord-identity-'));
  const store = new ControlPlaneStore(root);
  const source = new ExecutionFixture();
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  const systemPrompt = 'Coordinate project OpenTest. Read project status and follow your coordinator instructions for https://github.com/crysound/OpenTest/issues/785 [B13] B130085.';
  const coordinator = seedCoordinator(store, 'opentest', 'OpenTest', join(root, 'ot'), 'coord-ot', systemPrompt, {
    status: 'running',
    executionStatus: 'running',
  });
  const idleCoord = seedCoordinator(store, 'empty-proj', 'EmptyProj', join(root, 'ep'), 'coord-empty', systemPrompt, {
    status: 'idle',
    executionStatus: 'idle',
    threadId: 'thread:coord-empty',
  });
  const worker = seedWorker(
    store,
    'opentest',
    coordinator.id,
    'worker-785',
    '负责 GitHub Issue crysound/OpenTest#785（https://github.com/crysound/OpenTest/issues/785，《[B13] 电压通道单位菜单重复》）',
    { status: 'idle', executionStatus: 'completed' },
  );
  const artifactPath = join(root, 'tasks', worker.id, 'issue-785-delivery.md');
  store.actors.recordCompletion({
    taskId: worker.id,
    callerId: coordinator.id,
    projectId: 'opentest',
    requestId: 'complete-785',
    outcome: 'delivered',
    summary: '已推送 OpenTest feature/v2.5.0 commit 51bad8b1c180896af091918458290c3c3a8f7b44，回执见 https://github.com/crysound/OpenTest/issues/785。',
    deliveryReferences: [
      'OpenTest feature/v2.5.0 commit 51bad8b1c180896af091918458290c3c3a8f7b44',
      artifactPath,
    ],
    inboxSequence: 0,
    pendingInputIds: [],
    at: 200,
    operationId: 'op-785',
  });
  const biz = store.projects.createBusinessTask('opentest', coordinator.id, {
    kind: 'manual',
    messageId: 'om_785',
    chatId: 'oc_ot',
    senderId: 'u1',
    createdAt: 100,
    text: 'https://github.com/crysound/OpenTest/issues/785 跟进修复',
  });
  store.projects.assignBusinessTask('opentest', biz.id, worker.id, coordinator.id);

  source.publish(coordinator.id, {
    threadId: coordinator.threadId!,
    turnId: coordinator.turnId,
    itemId: 'coord-status',
    kind: 'agent_message',
    label: 'Agent',
    text: '正在跟进 https://github.com/crysound/OpenTest/issues/785 和 #977，已核对 51bad8b1c180896af091918458290c3c3a8f7b44 与 B130085。',
    createdAt: 210,
  });

  const reader = new ProjectDashboardReader(store, source.execution, root);
  const overview = reader.overview();

  const coordCard = overview.tasks.find(item => item.id === coordinator.id);
  assert.ok(coordCard?.display);
  assert.equal(coordCard.title, 'OpenTest · 项目协调者');
  assert.equal(coordCard.sourceUrl, null);
  assert.equal(coordCard.repository, null);
  assert.equal(coordCard.issueId, null);
  assert.equal(coordCard.display.displayTitle, 'OpenTest · 项目协调者');
  assert.equal(coordCard.display.shortTitle, 'OpenTest · 项目协调者');
  assert.equal(coordCard.display.roleLabel, '项目协调者');
  assert.equal(coordCard.display.refKey, null);
  assert.equal(coordCard.display.moduleTag, null);
  assert.deepEqual(coordCard.display.caseTags, []);
  assert.equal(coordCard.display.issueRef, null);
  assert.deepEqual(coordCard.display.commits, []);
  assert.deepEqual(coordCard.display.artifacts, []);
  assert.deepEqual(coordCard.display.listChips, []);
  assert.equal(
    coordCard.display.oneLineSummary,
    '正在跟进 https://github.com/crysound/OpenTest/issues/785 和 #977，已核对 51bad8b1c180896af091918458290c3c3a8f7b44 与 B130085。',
  );
  assert.doesNotMatch(coordCard.display.oneLineSummary, /Coordinate project|coordinator instructions/i);

  const bizCard = overview.businessTasks.find(item => item.id === biz.id);
  assert.ok(bizCard);
  assert.equal(bizCard.owner.title, 'OpenTest · 项目协调者');

  const idleCard = overview.tasks.find(item => item.id === idleCoord.id);
  assert.ok(idleCard?.display);
  assert.equal(idleCard.title, 'EmptyProj · 项目协调者');
  assert.equal(idleCard.display.displayTitle, 'EmptyProj · 项目协调者');
  assert.equal(idleCard.display.refKey, null);
  assert.equal(idleCard.display.issueRef, null);
  assert.deepEqual(idleCard.display.blocks, []);
  assert.ok(idleCard.display.oneLineSummary.length > 0);
  assert.doesNotMatch(idleCard.display.oneLineSummary, /Coordinate project|coordinator instructions/i);

  const unnamedDisplay = buildTaskDisplayModel({
    task: idleCoord,
    role: 'coordinator',
    operational: { ...idleCard.operational, subLabel: '   ', guidance: null },
    formalCompletion: 'open',
    completionSummary: null,
    deliveryReferences: [],
    latestEventText: null,
    latestEventLabel: null,
    waitingReason: null,
    nextReminderText: null,
    issueLookup: new Map(),
  });
  assert.equal(unnamedDisplay.shortTitle, '项目协调者');
  assert.equal(unnamedDisplay.displayTitle, '项目协调者');
  assert.equal(unnamedDisplay.oneLineSummary, '常驻值守');

  const workerCard = overview.tasks.find(item => item.id === worker.id);
  assert.ok(workerCard?.display);
  assert.equal(workerCard.display.refKey, '#785');
  assert.equal(workerCard.display.issueRef?.number, 785);
  assert.equal(workerCard.display.displayTitle, '#785 电压通道单位菜单重复');
  assert.equal(workerCard.display.commits[0]?.shortSha, '51bad8b');
  assert.equal(workerCard.display.artifacts[0]?.name, 'issue-785-delivery.md');

  // Project rename invalidates cached coordinator card title and business owner title.
  const renameDb = new DatabaseSync(join(root, 'tasks.sqlite'));
  try {
    renameDb.prepare('UPDATE projects SET name = ?, updated_at = (SELECT max(updated_at) + 1 FROM projects) WHERE id = ?').run('OpenTest Pro', 'opentest');
  } finally {
    renameDb.close();
  }
  const renamedOverview = reader.overview();
  const renamedCoord = renamedOverview.tasks.find(item => item.id === coordinator.id);
  assert.equal(renamedCoord?.title, 'OpenTest Pro · 项目协调者');
  assert.equal(renamedCoord?.display?.displayTitle, 'OpenTest Pro · 项目协调者');
  assert.equal(renamedOverview.businessTasks.find(item => item.id === biz.id)?.owner.title, 'OpenTest Pro · 项目协调者');
});
