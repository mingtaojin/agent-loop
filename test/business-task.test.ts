import assert from 'node:assert/strict';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { AgentLoop } from '../src/loop.js';
import { Store } from '../src/store.js';
import { businessSourceSchema, businessTaskSchema, type BusinessSourceSelector, type BusinessTask } from '../src/business-task.js';
import { parseFeishuEvent, parseFeishuHistory } from '../src/adapters/feishu.js';
import { projectActionSchema, type ProjectAction } from '../src/project.js';
import { submissionSchema, submissionSourceId, type Attachment } from '../src/domain.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { seedSavedIntake } from './saved-intake.js';
import { testExecution } from './test-config.js';
import { startDashboard } from '../src/dashboard.js';
import type { DashboardOverview } from '../src/dashboard-reader.js';
import { ExecutionFixture } from './execution-fixture.js';

const lifecycleResult = z.object({ businessTask: businessTaskSchema });
const dispatched = z.object({ taskId: z.string(), businessTaskId: businessTaskSchema.shape.id });
async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'business-task-')));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, feishu: { userOpenId: 'owner' }, projects: [
    { id: 'app', name: 'Application', directory: root, repositories: [{ name: 'example/app', labelsAny: ['coordinate'] }] },
    { id: 'other', name: 'Other', directory: root, repositories: [] },
  ] });
  const codex = new CodexFake(), feishu = new FeishuFake(), github = new GitHubFake();
  const ports = { codex, feishu, github, workspace: { async ensure() { return root; }, async head() { return 'fixture-head'; } } };
  let loop = new AgentLoop(config, ports, new Store(root));
  await loop.projects.ensure();
  const coordinator = (project = 'app') => {
    const state = loop.projects.ledger.project(project); assert.ok(state); return state.coordinatorTaskId;
  };
  const action = (value: ProjectAction, caller = coordinator()) => loop.projectAction(caller, projectActionSchema.parse(value));
  const rawAction = (value: unknown, caller = coordinator()) => loop.projects.action(caller, value);
  const original = (id = 'owner-goal', text = 'Build the original dashboard goal') => {
    const message = { id, text, chatId: 'project-chat', senderId: 'owner', chatType: 'group' as const, attachments: [], createdAt: 100 };
    loop.store.receive(coordinator(), message, 'user'); return message;
  };
  const businessTask = (businessTaskId: BusinessTask['id'], project = 'app') => loop.projects.businessTasks.get(project, businessTaskId);
  const dispatchSource = async (requestId = 'register', source: BusinessSourceSelector = { kind: 'input', inputId: 'owner-goal' }, extra: Partial<Extract<ProjectAction, { action: 'dispatch' }>> = {}) =>
    dispatched.parse(await action({ action: 'dispatch', requestId, source, role: 'worker', prompt: `Work ${requestId}`, execution: testExecution.worker, ...extra }));
  const dispatch = async (businessTaskId: BusinessTask['id'], requestId: string, extra: Partial<Extract<ProjectAction, { action: 'dispatch' }>> = {}) =>
    dispatched.parse(await action({ action: 'dispatch', requestId, businessTaskId, role: 'worker', prompt: `Work ${requestId}`, execution: testExecution.worker, ...extra }));
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  return { root, config, codex, feishu, github, coordinator, action, rawAction, original, businessTask, dispatchSource, dispatch, get loop() { return loop; },
    async restart() { await loop.close(); loop = new AgentLoop(config, ports, new Store(root)); await loop.projects.ensure(); } };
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

for (const kind of ['image', 'file', 'text'] as const) for (const first of ['input', 'task-source'] as const) {
  test(`Feishu ${kind} original registers through ${first} dispatch and retains its first snapshot across selectors and restart`, async t => {
    const f = await fixture(t); await f.loop.tick();
    const chatId = f.loop.store.task(f.coordinator()).chatId; assert.ok(chatId);
    const content = kind === 'image' ? { image_key: 'image-key' } : kind === 'file'
      ? { file_key: 'file-key', file_name: '需求说明.pdf' } : { text: ' \tOriginal text control\n ' };
    const message = feishuOriginal(chatId, `original-${kind}-${first}`, kind, content);
    for (const attachment of message.attachments) f.feishu.resources.set(attachment.key, new Uint8Array([1, 2, 3]));
    await f.loop.receive(message);
    const input = f.loop.store.input(f.coordinator(), message.id); assert.ok(input);
    assert.equal(input.provenance.kind, 'user');
    if (input.provenance.kind === 'user') assert.deepEqual(input.provenance.message, message);
    const intake = seedSavedIntake(f.loop, message);
    await f.loop.projects.acceptIntake(intake.id, 'app', { text: 'Route this original request', version: 'attachment-v1' });
    const selectors = { input: { kind: 'input' as const, inputId: message.id }, 'task-source': { kind: 'task-source' as const, taskId: intake.id } };
    const request: ProjectAction = { action: 'dispatch', requestId: 'first', source: selectors[first], role: 'worker', prompt: 'Work first', execution: testExecution.worker };
    const firstReceipt = dispatched.parse(await f.action(request));
    const business = f.businessTask(firstReceipt.businessTaskId);
    const expectedSource = { kind: 'manual', messageId: message.id, chatId, senderId: 'owner', text: message.text,
      attachments: message.attachments, createdAt: 100 };
    assert.deepEqual(business.source, expectedSource);
    assert.equal(business.title, kind === 'image' ? '图片请求 · 1 张图片' : kind === 'file' ? '文件请求 · 需求说明.pdf' : 'Original text control');
    assert.deepEqual(await f.action(request), firstReceipt);
    const alternate = first === 'input' ? 'task-source' : 'input';
    const alternateReceipt = dispatched.parse(await f.action({ ...request, requestId: 'alternate', source: selectors[alternate] }));
    assert.equal(alternateReceipt.businessTaskId, business.id);
    assert.notEqual(alternateReceipt.taskId, firstReceipt.taskId);
    await assert.rejects(f.action({ ...request, source: selectors[alternate] }), /different content/);
    const changedIntake = f.loop.store.task(intake.id); assert.equal(changedIntake.source.kind, 'manual');
    if (changedIntake.source.kind === 'manual') {
      changedIntake.source.message.text = 'Later edited source';
      changedIntake.source.message.attachments = [{ kind: 'file', key: 'later-key', name: 'later.txt' }];
    }
    f.loop.store.saveTask(changedIntake);
    const changedReceipt = dispatched.parse(await f.action({ ...request, requestId: 'changed-snapshot', source: selectors['task-source'] }));
    assert.equal(changedReceipt.businessTaskId, business.id);
    assert.deepEqual(f.businessTask(business.id).source, expectedSource);
    const beforeRestart = f.loop.store.meta('business-tasks:"app"');
    await f.restart();
    assert.deepEqual(await f.action(request), firstReceipt);
    assert.deepEqual(await f.action({ ...request, requestId: 'alternate', source: selectors[alternate] }), alternateReceipt);
    assert.deepEqual(f.businessTask(business.id).source, expectedSource);
    assert.equal(f.loop.store.meta('business-tasks:"app"'), beforeRestart);
    const distinct = { ...message, id: `${message.id}-distinct` };
    await f.loop.receive(distinct);
    assert.notEqual((await f.dispatchSource('distinct', { kind: 'input', inputId: distinct.id })).businessTaskId, business.id);
  });
}

test('rich-post attachment facts and whitespace survive registration and HTTP readback', async t => {
  const f = await fixture(t); await f.loop.tick();
  const chatId = f.loop.store.task(f.coordinator()).chatId; assert.ok(chatId);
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
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, host: '127.0.0.1' }); t.after(() => dashboard.close());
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
    assert.deepEqual(f.loop.projects.businessTasks.list('app'), []);
    assert.equal(f.loop.projects.ledger.project('app')?.members.length, 1);
  }
  const raw = ' '.repeat(250) + 'x'.repeat(131_072) + '\n ';
  const message = f.original('padded', raw);
  const padded = await f.dispatchSource('padded-register', { kind: 'input', inputId: message.id });
  const business = f.businessTask(padded.businessTaskId);
  assert.equal(business.source.kind, 'manual');
  if (business.source.kind === 'manual') assert.equal(business.source.text, raw);
  assert.equal(business.title, 'x'.repeat(200));
  f.original('oversized', 'x'.repeat(131_073));
  const membersBeforeOversized = f.loop.projects.ledger.project('app')?.members.length;
  await assert.rejects(f.dispatchSource('oversized-register', { kind: 'input', inputId: 'oversized' }));
  assert.equal(f.loop.projects.businessTasks.list('app').length, 1);
  assert.equal(f.loop.projects.ledger.project('app')?.members.length, membersBeforeOversized);
  const attachment = { kind: 'file', key: 'unnamed', name: ' \t ' } satisfies Attachment;
  const file = { ...message, id: 'unnamed-file', text: '', attachments: [attachment] };
  f.loop.store.receive(f.coordinator(), file, 'user');
  const unnamed = await f.dispatchSource('unnamed-register', { kind: 'input', inputId: file.id });
  assert.equal(f.businessTask(unnamed.businessTaskId).title, '文件请求 · 1 个文件');
  const named = { ...file, id: 'long-name', attachments: [{ ...attachment, name: '原'.repeat(300) }] };
  f.loop.store.receive(f.coordinator(), named, 'user');
  const longNamed = await f.dispatchSource('long-name-register', { kind: 'input', inputId: named.id });
  assert.equal(f.businessTask(longNamed.businessTaskId).title.length, 200);
  for (const source of [
    { kind: 'cli', requestId: 'f98dfc47-f6ba-41ee-a412-5a68db4e6b6e', prompt: ' ', submittedAt: 100 },
    { kind: 'received-goal', coordinatorTaskId: 'coordinator', inputId: 'input', fromTaskId: 'worker', text: ' ', createdAt: 100 },
    { kind: 'coordinator-goal', coordinatorTaskId: 'coordinator', version: 1, key: 'goal', text: '', createdAt: 100 },
    { kind: 'issue', issueId: 'issue', repository: 'example/app', number: 1, url: '', title: '' },
  ]) assert.equal(businessSourceSchema.safeParse(source).success, false);
});

test('legacy manual snapshots and receipt replays retain unknown attachments without a rewrite', async t => {
  const f = await fixture(t); const message = f.original();
  const first = await f.dispatchSource('register', { kind: 'input', inputId: message.id });
  const business = f.businessTask(first.businessTaskId);
  const legacy = { ...business, source: { kind: 'manual', messageId: message.id, chatId: message.chatId, senderId: message.senderId,
    text: message.text, createdAt: message.createdAt } };
  const documentKey = 'business-tasks:"app"';
  f.loop.store.setMeta(documentKey, JSON.stringify([legacy]));
  const receiptKey = `project:${JSON.stringify(['receipt', 'app', f.coordinator(), 'register'])}`;
  const savedReceipt = f.loop.store.meta(receiptKey); assert.ok(savedReceipt);
  const document = f.loop.store.meta(documentKey);
  await f.restart();
  assert.deepEqual(f.businessTask(business.id), legacy);
  assert.deepEqual(await f.dispatchSource('register', { kind: 'input', inputId: message.id }), first);
  assert.equal(f.loop.store.meta(documentKey), document); assert.equal(f.loop.store.meta(receiptKey), savedReceipt);
  const second = await f.dispatchSource('legacy-fresh-request', { kind: 'input', inputId: message.id });
  assert.equal(second.businessTaskId, business.id);
  assert.deepEqual(f.businessTask(business.id).source, legacy.source);
  const updated = lifecycleResult.parse(await f.action({ action: 'set_business_task_lifecycle', requestId: 'legacy-lifecycle', businessTaskId: business.id,
    expectedVersion: 3, lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Legacy work accepted' } })).businessTask;
  assert.deepEqual(updated.source, legacy.source); assert.equal(updated.version, 4);
  assert.equal(f.loop.store.meta(receiptKey), savedReceipt);
  await f.restart();
  assert.deepEqual(f.businessTask(business.id).source, legacy.source);
  assert.deepEqual(await f.dispatchSource('register', { kind: 'input', inputId: message.id }), first);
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
  const memberCountBeforeConflict = f.loop.projects.ledger.project('app')?.members.length;
  const taskCountBeforeConflict = f.loop.store.tasks().length;
  await assert.rejects(f.dispatch(business.id, 'conflict', { source: { kind: 'input', inputId: 'later-goal' } }), /conflicts with supplied source/);
  assert.equal(f.loop.projects.ledger.project('app')?.members.length, memberCountBeforeConflict);
  assert.equal(f.loop.store.tasks().length, taskCountBeforeConflict);
  const archived = lifecycleResult.parse(await f.action({ action: 'set_business_task_lifecycle', requestId: 'archive', businessTaskId: business.id,
    expectedVersion: 3, lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'User accepted this business goal' } })).businessTask;
  assert.equal(archived.lifecycle.kind, 'historical');
  assert.equal(f.loop.closeout.read(one.taskId).lifecycle.kind, 'open');
  assert.deepEqual(await f.dispatchSource('one'), one);
  await assert.rejects(f.dispatch(business.id, 'after-archive-id'), /historical/);
  await assert.rejects(f.dispatchSource('after-archive-source'), /historical/);
  assert.equal(f.loop.projects.ledger.project('app')?.members.length, memberCountBeforeConflict);
  assert.equal(f.loop.store.tasks().length, taskCountBeforeConflict);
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
  const intake = seedSavedIntake(f.loop, message);
  await f.loop.projects.acceptIntake(intake.id, 'app', { text: message.text, version: 'fixture-source-v1' });
  const fromTask = await f.dispatchSource('by-task', { kind: 'task-source', taskId: intake.id });
  assert.equal(fromTask.businessTaskId, first.businessTaskId);
  const businessCountBeforeRejects = f.loop.projects.businessTasks.list('app').length;
  const membersBeforeRejects = f.loop.projects.ledger.project('app')?.members.length;
  for (const taskId of [first.taskId, f.coordinator()]) await assert.rejects(f.dispatchSource('bad:' + taskId,
    { kind: 'task-source', taskId }), /not an original CLI/);
  await assert.rejects(f.action({ action: 'dispatch', requestId: 'foreign', source: { kind: 'input', inputId: message.id },
    role: 'worker', prompt: 'Foreign work', execution: testExecution.worker }, f.coordinator('other')), /available original/);
  assert.deepEqual(f.loop.projects.businessTasks.list('other'), []);
  assert.equal(f.loop.projects.ledger.project('other')?.members.length, 1);
  f.original('dropped'); f.loop.store.markInput('dropped', 'dropped');
  await assert.rejects(f.dispatchSource('dropped-register', { kind: 'input', inputId: 'dropped' }), /available original/);
  for (const [id, provenance] of [
    ['reminder', { kind: 'reminder', projectId: 'app', taskId: f.coordinator(), reminderId: 'wake', dueAt: 1 }],
    ['recovery', { kind: 'recovery', previousTurnId: 'old' }],
    ['wrapper', { kind: 'agent', projectId: 'app', taskId: intake.id, eventId: 'intake', category: 'intake' }],
    ['native', { kind: 'project_decision_card', projectId: 'app', cardId: 'card', requestId: 'native', ownerId: 'owner', value: 'approve' }],
  ] as const) {
    f.loop.store.receive(f.coordinator(), { ...message, id }, 'source', provenance);
    await assert.rejects(f.dispatchSource('reject:' + id, { kind: 'input', inputId: id }), /not an original/);
  }
  assert.equal(f.loop.projects.businessTasks.list('app').length, businessCountBeforeRejects);
  assert.equal(f.loop.projects.ledger.project('app')?.members.length, membersBeforeRejects);
  const cli = seedSavedIntake(f.loop, { ...message, id: 'cli-intake' });
  const submission = submissionSchema.parse({ requestId: 'f98dfc47-f6ba-41ee-a412-5a68db4e6b6e', prompt: 'Original CLI goal' });
  cli.source = { kind: 'cli', ...submission, submittedAt: 110 }; cli.sourceId = submissionSourceId(submission.requestId); f.loop.store.saveTask(cli);
  await f.loop.projects.acceptIntake(cli.id, 'app', { text: submission.prompt, version: 'cli-v1' });
  const cliDispatch = await f.dispatchSource('cli-goal', { kind: 'task-source', taskId: cli.id });
  assert.equal(f.businessTask(cliDispatch.businessTaskId).source.kind, 'cli');
  await f.action({ action: 'record', requestId: 'goal-record', key: 'goal', text: 'Coordinator authored a bounded goal', expectedVersion: 0, scope: { kind: 'coordinator' } });
  const recordDispatch = await f.dispatchSource('record-goal', { kind: 'project-record', version: 1, key: 'goal' });
  assert.equal(f.businessTask(recordDispatch.businessTaskId).source.kind, 'coordinator-goal');
  await f.loop.projectCall(first.taskId, { tool: 'send_agent_message', arguments: { requestId: 'received-goal', taskId: f.coordinator(), text: 'Worker proposes a follow-up goal' } });
  const input = f.loop.store.inputs(f.coordinator()).find(input => input.provenance.kind === 'agent_message'); assert.ok(input);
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

test('new issue dispatch creates multiple Workers while legacy issue dispatch still reuses its first Worker', async t => {
  const f = await fixture(t);
  const source = issue(42, { id: 'github-node-42', repository: 'example/app', labels: ['coordinate'] });
  f.loop.projects.ledger.issue('app', source);
  const one = await f.dispatchSource('issue-one', { kind: 'issue', issueId: source.id });
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatch(business.id, 'issue-two');
  assert.notEqual(one.taskId, two.taskId);
  assert.ok(f.loop.projects.ledger.project('app')?.members.filter(member => [one.taskId, two.taskId].includes(member.taskId)).every(member => member.issueId === source.id));
  const legacy = await f.action({ action: 'dispatch', requestId: 'legacy', issueId: source.id, role: 'worker', prompt: 'Legacy request', execution: testExecution.worker });
  assert.deepEqual(legacy, { taskId: one.taskId });
  await assert.rejects(f.dispatch(business.id, 'mismatch', { issueId: 'different' }), /conflicts/);
  f.loop.projects.ledger.issue('app', { ...source, state: 'closed', title: 'Changed upstream title' });
  assert.equal(f.businessTask(business.id).lifecycle.kind, 'active');
  const closedDedup = await f.dispatchSource('closed-dedup', { kind: 'issue', issueId: source.id });
  assert.equal(closedDedup.businessTaskId, business.id);
  assert.equal(f.businessTask(business.id).title, business.title);
});

test('intake promotion binds exactly once, preserves source and native facts, and later requests create fresh Workers', async t => {
  const f = await fixture(t); const message = f.original();
  const intake = seedSavedIntake(f.loop, { ...message, id: 'different' });
  await f.loop.projects.acceptIntake(intake.id, 'app', { text: message.text, version: 'mismatch-v1' });
  await assert.rejects(f.dispatchSource('wrong-intake', { kind: 'input', inputId: message.id }, { intakeTaskId: intake.id }), /source conflicts/);
  assert.deepEqual(f.loop.projects.businessTasks.list('app'), []);
  const matching = seedSavedIntake(f.loop, message);
  await f.loop.projects.acceptIntake(matching.id, 'app', { text: message.text, version: 'matching-v1' });
  const saved = f.loop.store.task(matching.id), inputs = f.loop.store.inputs(matching.id);
  const promoted = await f.dispatchSource('promote', { kind: 'input', inputId: message.id }, { intakeTaskId: matching.id });
  assert.equal(promoted.taskId, matching.id);
  assert.deepEqual(f.loop.store.task(matching.id).source, saved.source); assert.deepEqual(f.loop.store.inputs(matching.id), inputs);
  assert.deepEqual(f.loop.store.task(matching.id).resources, saved.resources);
  assert.deepEqual(await f.dispatchSource('promote', { kind: 'input', inputId: message.id }, { intakeTaskId: matching.id }), promoted);
  await assert.rejects(f.dispatch(promoted.businessTaskId, 'promote-again', { intakeTaskId: matching.id }), /already been promoted/);
  assert.notEqual((await f.dispatch(promoted.businessTaskId, 'fresh-worker')).taskId, matching.id);
});

test('receipt and allocation failures recover the same Task directory and artifact scope after restart', async t => {
  const f = await fixture(t); f.original();
  const originalInitialize = f.loop.closeout.initialize.bind(f.loop.closeout);
  let once = true;
  f.loop.closeout.initialize = async (task, allocationId) => {
    await originalInitialize(task, allocationId);
    if (allocationId && once) { once = false; throw new Error('fixture lost allocation acknowledgement'); }
  };
  await assert.rejects(f.dispatchSource('recover'), /lost allocation/);
  assert.deepEqual(f.loop.projects.businessTasks.list('app'), []);
  const before = await readdir(join(f.root, 'tasks'));
  const closeouts = f.loop.store.metadata('task-closeout:');
  const allocated = closeouts.map(row => JSON.parse(row.value)).find(row => row.scopes.some((scope: { allocationRequestId: string | null }) => scope.allocationRequestId?.startsWith('default:')));
  assert.ok(allocated);
  await f.restart();
  const saveReceipt = f.loop.projects.ledger.saveReceipt.bind(f.loop.projects.ledger);
  f.loop.projects.ledger.saveReceipt = (...args) => { saveReceipt(...args); throw new Error('fixture receipt transaction failure'); };
  await assert.rejects(f.dispatchSource('recover'), /receipt transaction failure/);
  assert.deepEqual(f.loop.projects.businessTasks.list('app'), []);
  assert.equal(f.loop.projects.ledger.project('app')?.members.length, 1);
  assert.equal(f.loop.store.tasks().length, 2);
  await f.restart();
  const result = await f.dispatchSource('recover');
  assert.equal(result.taskId, allocated.taskId);
  assert.deepEqual(f.businessTask(result.businessTaskId).workerTaskIds, [result.taskId]);
  assert.deepEqual(await readdir(join(f.root, 'tasks')), before);
  assert.deepEqual(f.loop.closeout.read(result.taskId).scopes, allocated.scopes);
  assert.deepEqual(await readdir(f.loop.store.task(result.taskId).contextDirectory), ['artifacts-default']);
  assert.equal(f.loop.store.inputs(result.taskId).length, 1);
  assert.deepEqual(await f.dispatchSource('recover'), result);
});

test('business dispatch and lifecycle failures roll back receipt and mutation together', async t => {
  const f = await fixture(t); f.original();
  const save = f.loop.projects.ledger.saveReceipt.bind(f.loop.projects.ledger);
  f.loop.projects.ledger.saveReceipt = (...args) => { save(...args); throw new Error('receipt failed'); };
  await assert.rejects(f.dispatchSource(), /receipt failed/);
  assert.deepEqual(f.loop.projects.businessTasks.list('app'), []);
  assert.equal(f.loop.projects.ledger.project('app')?.members.length, 1);
  f.loop.projects.ledger.saveReceipt = save;
  const first = await f.dispatchSource();
  const business = f.businessTask(first.businessTaskId);
  f.loop.projects.ledger.saveReceipt = (...args) => { save(...args); throw new Error('receipt failed'); };
  const action: ProjectAction = { action: 'set_business_task_lifecycle', requestId: 'end', businessTaskId: business.id, expectedVersion: 2,
    lifecycle: { kind: 'historical', outcome: 'terminated', summary: 'Work stopped' } };
  await assert.rejects(f.action(action), /receipt failed/);
  assert.equal(f.businessTask(business.id).lifecycle.kind, 'active');
  f.loop.projects.ledger.saveReceipt = save;
  await f.action(action); assert.equal(f.businessTask(business.id).lifecycle.kind, 'historical');
});

test('allocation metadata failure recovers a known artifact directory without creating another', async t => {
  const f = await fixture(t); f.original();
  const setMeta = f.loop.store.setMeta.bind(f.loop.store); let failed = false;
  f.loop.store.setMeta = (key, value) => {
    if (!failed && key.startsWith('task-closeout:') && value.includes('default:')) { failed = true; throw new Error('scope save interrupted'); }
    setMeta(key, value);
  };
  await assert.rejects(f.dispatchSource('scope-failure'), /scope save interrupted/);
  assert.deepEqual(f.loop.projects.businessTasks.list('app'), []);
  const directories = await readdir(join(f.root, 'tasks'));
  await f.restart();
  const result = await f.dispatchSource('scope-failure');
  assert.deepEqual(await readdir(join(f.root, 'tasks')), directories);
  assert.deepEqual(await readdir(f.loop.store.task(result.taskId).contextDirectory), ['artifacts-default']);
  assert.equal(f.loop.closeout.read(result.taskId).scopes.length, 1);
});

test('Runtime registration and multiple dispatches produce one HTTP business card with independent lifecycle', async t => {
  const f = await fixture(t); f.original();
  const one = await f.dispatchSource('http-one');
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatch(business.id, 'http-two'), three = await f.dispatch(business.id, 'http-three');
  const legacy = z.object({ taskId: z.string() }).parse(await f.action({ action: 'dispatch', requestId: 'legacy-unknown', role: 'worker', prompt: 'Preserved legacy work', execution: testExecution.worker }));
  await f.loop.tick();
  const first = f.loop.store.task(one.taskId), second = f.loop.store.task(two.taskId), third = f.loop.store.task(three.taskId);
  assert.ok(first.threadId);
  first.status = 'running'; first.executionStatus = 'running'; f.loop.store.saveTask(first);
  second.status = 'paused'; second.executionStatus = 'interrupted'; second.reason = 'Operator paused'; f.loop.store.saveTask(second);
  third.status = 'idle'; third.executionStatus = 'completed'; f.loop.store.saveTask(third);
  const feed = new ExecutionFixture();
  feed.publish(first.id, { threadId: first.threadId, turnId: first.turnId, itemId: 'visible', kind: 'agent_message', label: 'Progress', text: 'Current visible work '.repeat(30), createdAt: 200 });
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, host: '127.0.0.1', execution: feed.execution });
  t.after(() => dashboard.close());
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
  assert.deepEqual(snapshot.unassociatedWorkers.map(worker => worker.id), [legacy.taskId]);
  assert.equal(snapshot.projects.length, 2); assert.ok(snapshot.projects.some(project => project.coordinatorTaskId === f.coordinator('other')));
  assert.ok(!('status' in card) && !('percentage' in card));
  assert.deepEqual(feed.reads, []);
  const before = { tasks: f.loop.store.tasks(), metadata: f.loop.store.metadata('') };
  feed.unavailable = true;
  const detail = await (await fetch(dashboard.url + '/api/tasks/' + first.id)).json();
  assert.equal(detail.task.id, first.id); assert.equal(detail.history.kind, 'unavailable');
  assert.deepEqual((await read()).businessTasks, snapshot.businessTasks);
  assert.deepEqual({ tasks: f.loop.store.tasks(), metadata: f.loop.store.metadata('') }, before);
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { method: 'POST', body: '{}' })).status, 405);
  await f.action({ action: 'set_business_task_lifecycle', requestId: 'http-archive', businessTaskId: business.id, expectedVersion: 4,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Business delivery accepted independently' } });
  const archived = await read(); assert.equal(archived.businessTasks[0]?.lifecycle.kind, 'historical');
  assert.deepEqual(archived.businessTasks[0]?.counts, card.counts);
  assert.deepEqual(archived.businessTasks[0]?.workers, card.workers);
});

test('business HTTP rows use live event, report, reason, and no-record facts without reading Threads', async t => {
  const f = await fixture(t); f.original();
  const first = await f.dispatchSource('live');
  const workers = [first];
  for (const id of ['report', 'reason', 'empty']) workers.push(await f.dispatch(first.businessTaskId, id));
  await f.loop.tick();
  const feed = new ExecutionFixture();
  for (const [index, worker] of workers.entries()) {
    const task = f.loop.store.task(worker.taskId); assert.ok(task.threadId);
    if (index === 0) feed.publish(task.id, { threadId: task.threadId, turnId: task.turnId, itemId: 'command', kind: 'tool_end', label: '命令 · completed', text: '$ npm test\nRAW_PRIVATE_OUTPUT', createdAt: 20 });
    if (index < 2) f.loop.store.receive(f.coordinator(), { id: 'report:' + task.id, chatId: 'project-chat', senderId: 'runtime:project', chatType: 'group',
      text: 'Full report contains details', attachments: [], createdAt: 15 }, 'source', { kind: 'agent', projectId: 'app', taskId: task.id, eventId: 'report:' + task.id,
      category: 'update', currentStep: 'Current report step', nextStep: 'Next report step' });
    if (index === 2) { task.reason = 'Waiting for an explicit input'; f.loop.store.saveTask(task); }
  }
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, execution: feed.execution }); t.after(() => dashboard.close());
  const snapshot: DashboardOverview = await (await fetch(dashboard.url + '/api/snapshot')).json();
  const rows = snapshot.businessTasks[0]?.workers; assert.ok(rows);
  assert.deepEqual(rows.map(row => row.summary.kind), ['event', 'report', 'waiting', 'no-record']);
  assert.equal(rows[0]?.summary.text, '$ npm test'); assert.equal(rows[0]?.summary.at, 20);
  assert.equal(rows[1]?.summary.text, 'Current report step'); assert.equal(rows[1]?.summary.at, 15);
  assert.equal(rows[2]?.summary.at, null); assert.equal(rows[3]?.summary.text, '');
  assert.ok(!JSON.stringify(rows).includes('RAW_PRIVATE_OUTPUT')); assert.ok(!JSON.stringify(rows).includes('Next report step'));
  assert.deepEqual(feed.reads, []);
});
