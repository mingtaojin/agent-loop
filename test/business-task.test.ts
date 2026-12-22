import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { businessSourceSchema, businessTaskSchema, type BusinessSourceSelector, type BusinessTask } from '../src/domain.js';
import { parseFeishuEvent, parseFeishuHistory } from '../src/adapters/feishu.js';
import { projectActionSchema, type ProjectAction } from '../src/tools.js';
import type { Attachment } from '../src/domain.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { DashboardOverview } from '../src/dashboard/reader.js';
import { ExecutionFixture } from './execution-fixture.js';

const lifecycleResult = z.object({ businessTask: businessTaskSchema });
const dispatched = z.object({ taskId: z.string(), businessTaskId: businessTaskSchema.shape.id });
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'business-task-')));
  const otherDir = join(root, 'other');
  await mkdir(otherDir, { recursive: true });
  const config = configSchema.parse({ execution: testExecution, dataDir: root, feishu: { userOpenId: 'owner' }, projects: [
    { id: 'app', name: 'Application', directory: root, repositories: [{ name: 'example/app', criteria: { labelsAny: ['coordinate'], taskTypes: null } }] },
    { id: 'other', name: 'Other', directory: otherDir, repositories: [] },
  ] });
  const codex = new CodexFake(), feishu = new FeishuFake(), github = new GitHubFake();
  const ports = { codex, feishu, github };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  await loop.projects.ensure();
  const coordinator = (project = 'app') => {
    const state = loop.store.projects.project(project); assert.ok(state); return state.coordinatorTaskId;
  };
  const action = (value: ProjectAction, caller = coordinator()) => loop.projectAction(caller, projectActionSchema.parse(value));
  const rawAction = (value: unknown, caller = coordinator()) => loop.projects.action(caller, value);
  const original = (id = 'owner-goal', text = 'Build the original dashboard goal') => {
    const message = { id, text, chatId: 'project-chat', senderId: 'owner', chatType: 'group' as const, attachments: [], createdAt: 100 };
    loop.store.mailbox.receive(coordinator(), message, 'user'); return message;
  };
  const businessTask = (businessTaskId: BusinessTask['id'], project = 'app') => loop.store.projects.getBusinessTask(project, businessTaskId);
  const dispatchSource = async (requestId = 'register', source: BusinessSourceSelector = { kind: 'input', inputId: 'owner-goal' }, extra: Partial<Extract<ProjectAction, { action: 'dispatch' }>> = {}) =>
    dispatched.parse(await action({ action: 'dispatch', requestId, source, role: 'worker', prompt: `Work ${requestId}`, execution: testExecution.worker, ...extra }));
  const dispatch = async (businessTaskId: BusinessTask['id'], requestId: string, extra: Partial<Extract<ProjectAction, { action: 'dispatch' }>> = {}) =>
    dispatched.parse(await action({ action: 'dispatch', requestId, businessTaskId, role: 'worker', prompt: `Work ${requestId}`, execution: testExecution.worker, ...extra }));
  const cleanups: Array<() => Promise<void> | void> = [];
  t.after(async () => {
    for (const fn of [...cleanups].reverse()) {
      await fn();
    }
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, config, codex, feishu, github, coordinator, action, rawAction, original, businessTask, dispatchSource, dispatch,
    onCleanup(fn: () => Promise<void> | void) { cleanups.push(fn); },
    get loop() { return loop; },
    async restart() { await loop.close(); loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root)); await loop.projects.ensure(); } };
}

function feishuOriginal(chatId: string, id: string, kind: string, content: unknown) {
  const body = JSON.stringify(content);
  const message = parseFeishuEvent({ sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
    message: { message_id: id, chat_id: chatId, chat_type: 'group', create_time: '100', message_type: kind, content: body } }, 'owner');
  assert.ok(message);
  assert.deepEqual(parseFeishuHistory({ sender: { sender_type: 'user', id_type: 'open_id', id: 'owner' },
    message_id: id, chat_id: chatId, create_time: '100', msg_type: kind, body: { content: body } }, 'owner'), message);
  return message;
}

for (const kind of ['image', 'file', 'text'] as const) {
  test(`Feishu ${kind} original registers through input dispatch and retains its first snapshot across restart`, async t => {
    const f = await fixture(t); await f.loop.tick();
    const chatId = f.loop.store.actors.task(f.coordinator()).chatId; assert.ok(chatId);
    const content = kind === 'image' ? { image_key: 'image-key' } : kind === 'file'
      ? { file_key: 'file-key', file_name: '需求说明.pdf' } : { text: ' \tOriginal text control\n ' };
    const message = feishuOriginal(chatId, `original-${kind}`, kind, content);
    for (const attachment of message.attachments) f.feishu.resources.set(attachment.key, new Uint8Array([1, 2, 3]));
    await f.loop.receive(message);
    const input = f.loop.store.mailbox.input(f.coordinator(), message.id); assert.ok(input);
    assert.equal(input.provenance.kind, 'user');
    if (input.provenance.kind === 'user') assert.deepEqual(input.provenance.message, message);
    const request: ProjectAction = { action: 'dispatch', requestId: 'first', source: { kind: 'input', inputId: message.id }, role: 'worker', prompt: 'Work first', execution: testExecution.worker };
    const firstReceipt = dispatched.parse(await f.action(request));
    const business = f.businessTask(firstReceipt.businessTaskId);
    const expectedSource = { kind: 'manual', messageId: message.id, chatId, senderId: 'owner', text: message.text,
      attachments: message.attachments, createdAt: 100 };
    assert.deepEqual(business.source, expectedSource);
    assert.equal(business.title, kind === 'image' ? '图片请求 · 1 张图片' : kind === 'file' ? '文件请求 · 需求说明.pdf' : 'Original text control');
    assert.deepEqual(await f.action(request), firstReceipt);
    const secondReceipt = dispatched.parse(await f.action({ ...request, requestId: 'second' }));
    assert.equal(secondReceipt.businessTaskId, business.id);
    assert.notEqual(secondReceipt.taskId, firstReceipt.taskId);
    const beforeRestart = f.loop.store.projects.listBusinessTasks('app');
    await f.restart();
    assert.deepEqual(await f.action(request), firstReceipt);
    assert.deepEqual(await f.action({ ...request, requestId: 'second' }), secondReceipt);
    assert.deepEqual(f.businessTask(business.id).source, expectedSource);
    assert.deepEqual(f.loop.store.projects.listBusinessTasks('app'), beforeRestart);
    const distinct = { ...message, id: `${message.id}-distinct` };
    await f.loop.receive(distinct);
    assert.notEqual((await f.dispatchSource('distinct', { kind: 'input', inputId: distinct.id })).businessTaskId, business.id);
  });
}

test('rich-post attachment facts and whitespace survive registration and HTTP readback', async t => {
  const f = await fixture(t); await f.loop.tick();
  const chatId = f.loop.store.actors.task(f.coordinator()).chatId; assert.ok(chatId);
  const message = feishuOriginal(chatId, 'mixed-post', 'post', { content: [
    [{ tag: 'text', text: ' \t' }, { tag: 'img', image_key: 'image-a' }, { tag: 'file', file_key: 'file-a', file_name: '  ' }],
    [{ tag: 'file', file_key: 'file-b', file_name: ' 原始文件.txt ' }, { tag: 'img', image_key: 'image-b' }, { tag: 'text', text: '  ' }],
  ] });
  assert.equal(message.text, ' \t\n  ');
  assert.deepEqual(message.attachments, [{ kind: 'image', key: 'image-a', name: 'image' }, { kind: 'file', key: 'file-a', name: '  ' },
    { kind: 'file', key: 'file-b', name: ' 原始文件.txt ' }, { kind: 'image', key: 'image-b', name: 'image' }]);
  for (const attachment of message.attachments) f.feishu.resources.set(attachment.key, new Uint8Array([1]));
  await f.loop.receive(message);
  const worker = await f.dispatchSource('mixed-worker', { kind: 'input', inputId: message.id });
  const business = f.businessTask(worker.businessTaskId);
  assert.equal(business.title, '附件请求 · 2 张图片 · 2 个文件');
  assert.equal(business.source.kind, 'manual');
  assert.deepEqual(business.source, { kind: 'manual', messageId: message.id, chatId, senderId: 'owner', text: message.text,
    attachments: message.attachments, createdAt: 100 });
  const workerView = JSON.stringify(await f.action({ action: 'status', section: 'business_tasks' }, worker.taskId));
  for (const hidden of ['image-a', 'file-b', '原始文件.txt']) assert.ok(!workerView.includes(hidden));
  const withText = feishuOriginal(chatId, 'mixed-post-text', 'post', { content: [[
    { tag: 'text', text: ' \tOriginal mixed body\n ' }, { tag: 'file', file_key: 'file-b', file_name: ' 原始文件.txt ' },
  ]] });
  await f.loop.receive(withText);
  const textWorker = await f.dispatchSource('mixed-text', { kind: 'input', inputId: withText.id });
  const textBusiness = f.businessTask(textWorker.businessTaskId);
  assert.equal(textBusiness.title, 'Original mixed body');
  assert.deepEqual(textBusiness.source, { kind: 'manual', messageId: withText.id, chatId, senderId: 'owner', text: ' \tOriginal mixed body\n ',
    attachments: [{ kind: 'file', key: 'file-b', name: ' 原始文件.txt ' }], createdAt: 100 });
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, host: '127.0.0.1' }); f.onCleanup(() => dashboard.close());
  const snapshot: DashboardOverview = await (await fetch(dashboard.url + '/api/snapshot')).json();
  const card = snapshot.businessTasks.find(card => card.id === business.id); assert.ok(card);
  assert.equal(card.title, business.title); assert.deepEqual(card.source, business.source);
  const textCard = snapshot.businessTasks.find(card => card.id === textBusiness.id); assert.ok(textCard);
  assert.equal(textCard.title, textBusiness.title); assert.deepEqual(textCard.source, textBusiness.source);
});

test('manual source content validation preserves raw bytes and the prior trimmed length bound', async t => {
  const f = await fixture(t);
  for (const body of ['', ' \t\n ']) {
    const message = f.original('blank-' + body.length, body);
    await assert.rejects(f.dispatchSource('blank-register-' + body.length, { kind: 'input', inputId: message.id }));
    assert.deepEqual(f.loop.store.projects.listBusinessTasks('app'), []);
    assert.equal(f.loop.store.projects.project('app')?.members.length, 1);
  }
  const raw = ' '.repeat(250) + 'x'.repeat(131_072) + '\n ';
  const message = f.original('padded', raw);
  const padded = await f.dispatchSource('padded-register', { kind: 'input', inputId: message.id });
  const business = f.businessTask(padded.businessTaskId);
  assert.equal(business.source.kind, 'manual');
  if (business.source.kind === 'manual') assert.equal(business.source.text, raw);
  assert.equal(business.title, 'x'.repeat(200));
  f.original('oversized', 'x'.repeat(131_073));
  const membersBeforeOversized = f.loop.store.projects.project('app')?.members.length;
  await assert.rejects(f.dispatchSource('oversized-register', { kind: 'input', inputId: 'oversized' }));
  assert.equal(f.loop.store.projects.listBusinessTasks('app').length, 1);
  assert.equal(f.loop.store.projects.project('app')?.members.length, membersBeforeOversized);
  const attachment = { kind: 'file', key: 'unnamed', name: ' \t ' } satisfies Attachment;
  const file = { ...message, id: 'unnamed-file', text: '', attachments: [attachment] };
  f.loop.store.mailbox.receive(f.coordinator(), file, 'user');
  const unnamed = await f.dispatchSource('unnamed-register', { kind: 'input', inputId: file.id });
  assert.equal(f.businessTask(unnamed.businessTaskId).title, '文件请求 · 1 个文件');
  const named = { ...file, id: 'long-name', attachments: [{ ...attachment, name: '原'.repeat(300) }] };
  f.loop.store.mailbox.receive(f.coordinator(), named, 'user');
  const longNamed = await f.dispatchSource('long-name-register', { kind: 'input', inputId: named.id });
  assert.equal(f.businessTask(longNamed.businessTaskId).title.length, 200);
  for (const source of [
    { kind: 'received-goal', coordinatorTaskId: 'coordinator', inputId: 'input', fromTaskId: 'worker', text: ' ', createdAt: 100 },
    { kind: 'coordinator-goal', coordinatorTaskId: 'coordinator', version: 1, key: 'goal', text: '', createdAt: 100 },
    { kind: 'issue', issueId: 'issue', repository: 'example/app', number: 1, url: '', title: '' },
  ]) assert.equal(businessSourceSchema.safeParse(source).success, false);
});

test('one original request owns independent Workers and an explicit versioned business lifecycle', async t => {
  const f = await fixture(t); f.original();
  const one = await f.dispatchSource('one');
  const business = f.businessTask(one.businessTaskId);
  assert.equal(business.source.kind, 'manual');
  const two = await f.dispatch(business.id, 'two');
  assert.notEqual(one.taskId, two.taskId);
  assert.deepEqual(await f.dispatchSource('one'), one);
  assert.deepEqual(await f.dispatch(business.id, 'two'), two);
  assert.equal(f.businessTask(business.id).version, 3);
  const source = f.businessTask(business.id).source;
  f.original('later-goal', 'A separate original request');
  const other = await f.dispatchSource('register-other', { kind: 'input', inputId: 'later-goal' });
  assert.notEqual(other.businessTaskId, business.id);
  const memberCountBeforeConflict = f.loop.store.projects.project('app')?.members.length;
  const taskCountBeforeConflict = f.loop.store.actors.tasks().length;
  await assert.rejects(f.dispatch(business.id, 'conflict', { source: { kind: 'input', inputId: 'later-goal' } }), /conflicts with supplied source/);
  assert.equal(f.loop.store.projects.project('app')?.members.length, memberCountBeforeConflict);
  assert.equal(f.loop.store.actors.tasks().length, taskCountBeforeConflict);
  const archived = lifecycleResult.parse(await f.action({ action: 'set_business_task_lifecycle', requestId: 'archive', businessTaskId: business.id,
    expectedVersion: 3, lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'User accepted this business goal' } })).businessTask;
  assert.equal(archived.lifecycle.kind, 'historical');
  assert.equal(f.loop.store.actors.readCompletion(one.taskId).lifecycle.kind, 'open');
  assert.deepEqual(await f.dispatchSource('one'), one);
  await assert.rejects(f.dispatch(business.id, 'after-archive-id'), /historical/);
  await assert.rejects(f.dispatchSource('after-archive-source'), /historical/);
  assert.equal(f.loop.store.projects.project('app')?.members.length, memberCountBeforeConflict);
  assert.equal(f.loop.store.actors.tasks().length, taskCountBeforeConflict);
  await assert.rejects(f.action({ action: 'set_business_task_lifecycle', requestId: 'stale', businessTaskId: business.id,
    expectedVersion: 3, lifecycle: { kind: 'active', summary: 'Reopen' } }), /version conflict/);
  await f.action({ action: 'set_business_task_lifecycle', requestId: 'reopen', businessTaskId: business.id,
    expectedVersion: 4, lifecycle: { kind: 'active', summary: 'User requested another iteration' } });
  const three = await f.dispatch(business.id, 'three', { source: { kind: 'input', inputId: 'owner-goal' } });
  await f.restart();
  const restored = f.businessTask(business.id);
  assert.deepEqual(restored.source, source); assert.deepEqual(restored.workerTaskIds, [one.taskId, two.taskId, three.taskId]);
  assert.deepEqual(restored.history.map(event => event.version), [1, 2, 3, 4, 5, 6]);
  await assert.rejects(f.dispatchSource('one', { kind: 'input', inputId: 'owner-goal' }, { prompt: 'different' }), /different content/);
});

test('source selectors preserve canonical original identity and reject synthetic, discarded and foreign inputs', async t => {
  const f = await fixture(t); const message = f.original();
  const first = await f.dispatchSource('register', { kind: 'input', inputId: message.id });
  const businessCountBeforeRejects = f.loop.store.projects.listBusinessTasks('app').length;
  const membersBeforeRejects = f.loop.store.projects.project('app')?.members.length;
  await assert.rejects(f.action({ action: 'dispatch', requestId: 'foreign', source: { kind: 'input', inputId: message.id },
    role: 'worker', prompt: 'Foreign work', execution: testExecution.worker }, f.coordinator('other')), /available original/);
  assert.deepEqual(f.loop.store.projects.listBusinessTasks('other'), []);
  assert.equal(f.loop.store.projects.project('other')?.members.length, 1);
  f.original('dropped'); f.loop.store.mailbox.markInput('dropped', 'dropped');
  await assert.rejects(f.dispatchSource('dropped-register', { kind: 'input', inputId: 'dropped' }), /available original/);
  for (const [id, provenance] of [
    ['reminder', { kind: 'reminder', projectId: 'app', taskId: f.coordinator(), reminderId: 'wake', dueAt: 1 }],
    ['recovery', { kind: 'recovery', previousTurnId: 'old' }],
    ['wrapper', { kind: 'agent', projectId: 'app', taskId: first.taskId, eventId: 'evt', category: 'update' }],
  ] as const) {
    f.loop.store.mailbox.receive(f.coordinator(), { ...message, id }, 'source', provenance);
    await assert.rejects(f.dispatchSource('reject:' + id, { kind: 'input', inputId: id }), /not an original/);
  }
  assert.equal(f.loop.store.projects.listBusinessTasks('app').length, businessCountBeforeRejects);
  assert.equal(f.loop.store.projects.project('app')?.members.length, membersBeforeRejects);
  await f.action({ action: 'record', requestId: 'goal-record', key: 'goal', text: 'Coordinator authored a bounded goal', expectedVersion: 0, scope: { kind: 'coordinator' } });
  const recordDispatch = await f.dispatchSource('record-goal', { kind: 'project-record', version: 1, key: 'goal' });
  assert.equal(f.businessTask(recordDispatch.businessTaskId).source.kind, 'coordinator-goal');
  await f.loop.projectCall(first.taskId, { tool: 'send_agent_message', arguments: { requestId: 'received-goal', taskId: f.coordinator(), text: 'Worker proposes a follow-up goal' } });
  const input = f.loop.store.mailbox.inputs(f.coordinator()).find(input => input.provenance.kind === 'agent_message'); assert.ok(input);
  const receivedDispatch = await f.dispatchSource('received', { kind: 'input', inputId: input.id });
  assert.equal(f.businessTask(receivedDispatch.businessTaskId).source.kind, 'received-goal');
});

test('business writes are coordinator-only and Worker status exposes only its own assignment', async t => {
  const f = await fixture(t); f.original('private-goal-input', 'Private coordinator goal text');
  const one = await f.dispatchSource('one', { kind: 'input', inputId: 'private-goal-input' });
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatch(business.id, 'two');
  for (const action of [
    { action: 'create_business_task', requestId: 'removed-create', source: { kind: 'input', inputId: 'private-goal-input' } },
    { action: 'assign_business_task', requestId: 'removed-assign', businessTaskId: business.id, taskId: two.taskId },
  ]) {
    await assert.rejects(f.rawAction(action, f.coordinator()), z.ZodError);
    await assert.rejects(f.rawAction(action, one.taskId), z.ZodError);
  }
  for (const action of [
    { action: 'set_business_task_lifecycle', requestId: 'worker-archive', businessTaskId: business.id, expectedVersion: 3, lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'No' } },
    { action: 'dispatch', requestId: 'worker-dispatch', businessTaskId: business.id, role: 'worker', prompt: 'No', execution: testExecution.worker },
    { action: 'dispatch', requestId: 'worker-dispatch-source', source: { kind: 'input', inputId: 'private-goal-input' }, role: 'worker', prompt: 'No', execution: testExecution.worker },
  ] satisfies ProjectAction[]) await assert.rejects(f.action(action, one.taskId), z.ZodError);
  const view = await f.action({ action: 'status', section: 'business_tasks' }, one.taskId);
  assert.ok(JSON.stringify(view).includes(one.taskId));
  for (const hidden of [two.taskId, 'Private coordinator goal text', 'private-goal-input']) assert.ok(!JSON.stringify(view).includes(hidden));
  await assert.rejects(f.action({ action: 'dispatch', requestId: 'foreign', businessTaskId: business.id, role: 'worker', prompt: 'No', execution: testExecution.worker }, f.coordinator('other')), /not owned/);
});

test('new issue dispatch creates multiple Workers while direct issueId dispatch reuses its first Worker', async t => {
  const f = await fixture(t);
  const source = issue(42, { id: 'github-node-42', repository: 'example/app', labels: ['coordinate'] });
  f.loop.store.projects.issue('app', source);
  const one = await f.dispatchSource('issue-one', { kind: 'issue', issueId: source.id });
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatch(business.id, 'issue-two');
  assert.notEqual(one.taskId, two.taskId);
  assert.ok(f.loop.store.projects.project('app')?.members.filter(member => [one.taskId, two.taskId].includes(member.taskId)).every(member => member.issueId === source.id));
  const reused = await f.action({ action: 'dispatch', requestId: 'reuse-issue', issueId: source.id, role: 'worker', prompt: 'Reuse request', execution: testExecution.worker });
  assert.deepEqual(reused, { taskId: one.taskId });
  await assert.rejects(f.dispatch(business.id, 'mismatch', { issueId: 'different' }), /conflicts/);
  f.loop.store.projects.issue('app', { ...source, state: 'closed', title: 'Changed upstream title' });
  assert.equal(f.businessTask(business.id).lifecycle.kind, 'active');
  const closedDedup = await f.dispatchSource('closed-dedup', { kind: 'issue', issueId: source.id });
  assert.equal(closedDedup.businessTaskId, business.id);
  assert.equal(f.businessTask(business.id).title, business.title);
});

test('business dispatch and lifecycle failures roll back receipt and mutation together', async t => {
  const f = await fixture(t); f.original();
  const save = f.loop.store.projects.saveReceipt.bind(f.loop.store.projects);
  f.loop.store.projects.saveReceipt = (...args) => { save(...args); throw new Error('receipt failed'); };
  await assert.rejects(f.dispatchSource(), /receipt failed/);
  assert.deepEqual(f.loop.store.projects.listBusinessTasks('app'), []);
  assert.equal(f.loop.store.projects.project('app')?.members.length, 1);
  f.loop.store.projects.saveReceipt = save;
  const first = await f.dispatchSource();
  const business = f.businessTask(first.businessTaskId);
  f.loop.store.projects.saveReceipt = (...args) => { save(...args); throw new Error('receipt failed'); };
  const action: ProjectAction = { action: 'set_business_task_lifecycle', requestId: 'end', businessTaskId: business.id, expectedVersion: 2,
    lifecycle: { kind: 'historical', outcome: 'terminated', summary: 'Work stopped' } };
  await assert.rejects(f.action(action), /receipt failed/);
  assert.equal(f.businessTask(business.id).lifecycle.kind, 'active');
  f.loop.store.projects.saveReceipt = save;
  await f.action(action); assert.equal(f.businessTask(business.id).lifecycle.kind, 'historical');
});

test('Runtime registration and multiple dispatches produce one HTTP business card with independent lifecycle', async t => {
  const f = await fixture(t); f.original();
  const one = await f.dispatchSource('http-one');
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatch(business.id, 'http-two'), three = await f.dispatch(business.id, 'http-three');
  const unassociated = z.object({ taskId: z.string() }).parse(await f.action({ action: 'dispatch', requestId: 'unassociated', role: 'worker', prompt: 'Independent worker', execution: testExecution.worker }));
  await f.loop.tick();
  const first = f.loop.store.actors.task(one.taskId), second = f.loop.store.actors.task(two.taskId), third = f.loop.store.actors.task(three.taskId);
  assert.ok(first.threadId);
  first.status = 'running'; first.executionStatus = 'running'; f.loop.store.actors.saveTask(first);
  second.status = 'paused'; second.executionStatus = 'interrupted'; second.reason = 'Operator paused'; f.loop.store.actors.saveTask(second);
  third.status = 'idle'; third.executionStatus = 'completed'; f.loop.store.actors.saveTask(third);
  const feed = new ExecutionFixture();
  feed.publish(first.id, { threadId: first.threadId, turnId: first.turnId, itemId: 'visible', kind: 'agent_message', label: 'Progress', text: 'Current visible work '.repeat(30), createdAt: 200 });
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, host: '127.0.0.1', execution: feed.execution });
  f.onCleanup(() => dashboard.close());
  const read = async (): Promise<DashboardOverview> => (await fetch(dashboard.url + '/api/snapshot')).json();
  const snapshot = await read();
  assert.equal(snapshot.businessTasks.length, 1); const card = snapshot.businessTasks[0]; assert.ok(card);
  assert.equal(card.id, business.id); assert.equal(card.owner.taskId, f.coordinator());
  assert.deepEqual(card.workers.map(worker => worker.id), [one.taskId, two.taskId, three.taskId]);
  assert.deepEqual(card.counts.taskStatus, { pending: 0, running: 1, idle: 1, paused: 1, failed: 0 });
  assert.deepEqual(card.counts.executionStatus, { unbound: 0, idle: 0, running: 1, completed: 1, interrupted: 1, failed: 0, unknown: 0 });
  assert.deepEqual(card.counts.formalCompletion, { open: 3, delivered: 0, terminated: 0 });
  assert.ok(card.workers.every(worker => worker.role === 'worker' && worker.id !== f.coordinator()));
  assert.equal(card.workers[0]?.summary.kind, 'event'); assert.ok((card.workers[0]?.summary.text.length ?? 0) <= 241);
  assert.equal(card.workers[1]?.summary.kind, 'waiting'); assert.equal(card.workers[2]?.formalCompletion, 'open');
  assert.deepEqual(snapshot.unassociatedWorkers.map(worker => worker.id), [unassociated.taskId]);
  assert.equal(snapshot.projects.length, 2); assert.ok(snapshot.projects.some(project => project.coordinatorTaskId === f.coordinator('other')));
  assert.ok(!('status' in card) && !('percentage' in card));
  assert.deepEqual(feed.reads, []);
  const before = { tasks: f.loop.store.actors.tasks(), businessTasks: f.loop.store.projects.listBusinessTasks('app') };
  feed.unavailable = true;
  const detail = await (await fetch(dashboard.url + '/api/tasks/' + first.id)).json();
  assert.equal(detail.task.id, first.id); assert.equal(detail.history.kind, 'unavailable');
  assert.deepEqual((await read()).businessTasks, snapshot.businessTasks);
  assert.deepEqual({ tasks: f.loop.store.actors.tasks(), businessTasks: f.loop.store.projects.listBusinessTasks('app') }, before);
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { method: 'POST', body: '{}' })).status, 405);
  await f.action({ action: 'set_business_task_lifecycle', requestId: 'http-archive', businessTaskId: business.id, expectedVersion: 4,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Business delivery accepted independently' } });
  const archived = await read(); assert.equal(archived.businessTasks[0]?.lifecycle.kind, 'historical');
  assert.deepEqual(archived.businessTasks[0]?.counts, card.counts);
  assert.deepEqual(archived.businessTasks[0]?.workers, card.workers);
});

test('business HTTP rows use live event, reason, and no-record facts without reading Threads', async t => {
  const f = await fixture(t); f.original();
  const first = await f.dispatchSource('live');
  const workers = [first];
  for (const id of ['reason', 'empty']) workers.push(await f.dispatch(first.businessTaskId, id));
  await f.loop.tick();
  const feed = new ExecutionFixture();
  for (const [index, worker] of workers.entries()) {
    const task = f.loop.store.actors.task(worker.taskId); assert.ok(task.threadId);
    if (index === 0) feed.publish(task.id, { threadId: task.threadId, turnId: task.turnId, itemId: 'command', kind: 'tool_end', label: '命令 · completed', text: '$ npm test\nRAW_PRIVATE_OUTPUT', createdAt: 20 });
    if (index === 1) { task.reason = 'Waiting for an explicit input'; f.loop.store.actors.saveTask(task); }
  }
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, execution: feed.execution }); f.onCleanup(() => dashboard.close());
  const snapshot: DashboardOverview = await (await fetch(dashboard.url + '/api/snapshot')).json();
  const rows = snapshot.businessTasks[0]?.workers; assert.ok(rows);
  assert.deepEqual(rows.map(row => row.summary.kind), ['event', 'waiting', 'no-record']);
  assert.equal(rows[0]?.summary.text, '$ npm test'); assert.equal(rows[0]?.summary.at, 20);
  assert.equal(rows[1]?.summary.at, null); assert.equal(rows[2]?.summary.text, '');
  assert.ok(!JSON.stringify(rows).includes('RAW_PRIVATE_OUTPUT'));
  assert.deepEqual(feed.reads, []);
});

test('archiving a business task to historical releases idle bound workers while preserving open completion state (ADR 0026)', async t => {
  const f = await fixture(t);
  const deliveredGoal = f.original('goal-delivered', 'Business goal delivered');
  const terminatedGoal = f.original('goal-terminated', 'Business goal terminated');
  await f.loop.tick();
  const coordinatorThreadId = f.loop.store.actors.task(f.coordinator()).threadId!;
  assert.ok(coordinatorThreadId);

  for (const [outcome, goal] of [['delivered', deliveredGoal], ['terminated', terminatedGoal]] as const) {
    const dispatchedWorker = await f.dispatchSource(`dispatch-${outcome}`, { kind: 'input', inputId: goal.id });
    await f.loop.tick();
    const workerThreadId = f.loop.store.actors.task(dispatchedWorker.taskId).threadId!;
    f.codex.complete(workerThreadId, `Done ${outcome}`);
    for (let i = 0; i < 4 && f.loop.store.actors.task(dispatchedWorker.taskId).status !== 'idle'; i++) {
      await f.loop.tick();
    }
    assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).status, 'idle');

    const current = f.businessTask(dispatchedWorker.businessTaskId);
    await f.action({
      action: 'set_business_task_lifecycle',
      requestId: `archive-${outcome}`,
      businessTaskId: current.id,
      expectedVersion: current.version,
      lifecycle: { kind: 'historical', outcome, summary: `Archived ${outcome}` },
    });
    await f.loop.lanes.drain();

    assert.ok(f.codex.releasedThreads.includes(workerThreadId), `idle worker under ${outcome} business task must release`);
    assert.equal(f.loop.store.actors.readCompletion(dispatchedWorker.taskId).lifecycle.kind, 'open');
    assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).threadId, workerThreadId);
    assert.ok(!f.codex.releasedThreads.includes(coordinatorThreadId));
  }
});

test('historical business task waits for running worker and pending input before releasing, and releases paused worker with held input', async t => {
  const f = await fixture(t);
  f.original('mixed-archive-goal', 'Coordinate multiple workers');
  const runningDispatched = await f.dispatchSource('w-running', { kind: 'input', inputId: 'mixed-archive-goal' });
  const businessId = runningDispatched.businessTaskId;
  const pendingDispatched = await f.dispatch(businessId, 'w-pending');
  const pausedDispatched = await f.dispatch(businessId, 'w-paused');
  await f.loop.tick();

  const runningThread = f.loop.store.actors.task(runningDispatched.taskId).threadId!;
  const runningTurn = f.loop.store.actors.task(runningDispatched.taskId).turnId!;
  const pendingThread = f.loop.store.actors.task(pendingDispatched.taskId).threadId!;
  const pausedThread = f.loop.store.actors.task(pausedDispatched.taskId).threadId!;

  f.codex.complete(pendingThread, 'Initial done');
  f.codex.complete(pausedThread, 'Initial done');
  for (let i = 0; i < 4 && (
    f.loop.store.actors.task(pendingDispatched.taskId).status !== 'idle'
    || f.loop.store.actors.task(pausedDispatched.taskId).status !== 'idle'
  ); i++) {
    await f.loop.tick();
  }
  assert.equal(f.loop.store.actors.task(pendingDispatched.taskId).status, 'idle');
  assert.equal(f.loop.store.actors.task(pausedDispatched.taskId).status, 'idle');

  await f.loop.control(pausedDispatched.taskId, 'pause');
  f.loop.store.mailbox.receive(pausedDispatched.taskId, {
    id: 'held-for-paused',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'Wait until resumed',
    attachments: [],
    createdAt: Date.now(),
  }, 'user');
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(pausedDispatched.taskId, 'held-for-paused')?.status, 'held');

  f.loop.store.mailbox.receive(pendingDispatched.taskId, {
    id: 'pending-before-archive',
    chatId: '',
    senderId: 'owner',
    chatType: 'group',
    text: 'Handle this before releasing',
    attachments: [],
    createdAt: Date.now(),
  }, 'user');

  const current = f.businessTask(businessId);
  await f.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-mixed',
    businessTaskId: businessId,
    expectedVersion: current.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Archived while work finishes' },
  });
  await f.loop.lanes.drain();

  assert.ok(!f.codex.releasedThreads.includes(runningThread), 'running worker must not release mid-turn');
  assert.ok(!f.codex.releasedThreads.includes(pendingThread), 'worker with pending input must deliver it instead of releasing');
  assert.equal(f.loop.store.mailbox.input(pendingDispatched.taskId, 'pending-before-archive')?.status, 'delivered');
  assert.ok(f.codex.releasedThreads.includes(pausedThread), 'paused worker with only held input must release');

  f.codex.complete(runningThread, 'Running worker finished');
  f.codex.onEvent?.({
    threadId: runningThread,
    turnId: runningTurn,
    itemId: null,
    kind: 'turn_end',
    label: '本轮结束',
    text: 'completed',
    createdAt: Date.now(),
  });
  const pendingTurn = f.loop.store.actors.task(pendingDispatched.taskId).turnId!;
  f.codex.complete(pendingThread, 'Pending message handled');
  f.codex.onEvent?.({
    threadId: pendingThread,
    turnId: pendingTurn,
    itemId: null,
    kind: 'turn_end',
    label: '本轮结束',
    text: 'completed',
    createdAt: Date.now(),
  });
  await f.loop.lanes.drain();

  assert.ok(f.codex.releasedThreads.includes(runningThread));
  assert.ok(f.codex.releasedThreads.includes(pendingThread));

  const startsBeforeResume = f.codex.starts.filter(call => call.threadId === pausedThread).length;
  await f.loop.control(pausedDispatched.taskId, 'resume');
  assert.equal(f.loop.store.mailbox.input(pausedDispatched.taskId, 'held-for-paused')?.status, 'delivered');
  assert.equal(f.codex.starts.filter(call => call.threadId === pausedThread).length, startsBeforeResume + 1);
});

test('service restart recover() does not re-attach idle historical workers and new input reloads on the same threadId', async t => {
  const f = await fixture(t);
  f.original('restart-goal', 'Survive restart without re-attaching');
  await f.loop.tick();
  const coordinatorThreadId = f.loop.store.actors.task(f.coordinator()).threadId!;
  const dispatchedWorker = await f.dispatchSource('w-restart', { kind: 'input', inputId: 'restart-goal' });
  await f.loop.tick();
  const workerThreadId = f.loop.store.actors.task(dispatchedWorker.taskId).threadId!;
  f.codex.complete(workerThreadId, 'All done');
  for (let i = 0; i < 4 && f.loop.store.actors.task(dispatchedWorker.taskId).status !== 'idle'; i++) {
    await f.loop.tick();
  }
  assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).status, 'idle');

  const current = f.businessTask(dispatchedWorker.businessTaskId);
  await f.action({
    action: 'set_business_task_lifecycle',
    requestId: 'archive-restart',
    businessTaskId: current.id,
    expectedVersion: current.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Completed goal' },
  });
  await f.loop.lanes.drain();
  assert.ok(f.codex.releasedThreads.includes(workerThreadId));

  await f.restart();
  f.codex.inspected.length = 0;
  await f.loop.recover();

  assert.ok(f.codex.inspected.includes(coordinatorThreadId), 'recover() must still inspect active coordinator');
  assert.ok(!f.codex.inspected.includes(workerThreadId), 'recover() must not re-inspect idle historical worker');

  const startsBefore = f.codex.starts.filter(call => call.threadId === workerThreadId).length;
  await f.loop.projectCall(f.coordinator(), {
    tool: 'send_agent_message',
    arguments: { requestId: 'follow-up-historical', taskId: dispatchedWorker.taskId, text: 'Quick follow-up question' },
  });
  await f.loop.lanes.drain();

  assert.ok(f.codex.inspected.includes(workerThreadId), 'continuation input must reload released worker on demand');
  assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).threadId, workerThreadId);
  assert.equal(f.codex.starts.filter(call => call.threadId === workerThreadId).length, startsBefore + 1);
  assert.equal(f.loop.store.actors.readCompletion(dispatchedWorker.taskId).lifecycle.kind, 'open');
});
