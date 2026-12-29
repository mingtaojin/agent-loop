import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { businessSourceSchema, businessTaskSchema, type BusinessTask } from '../src/domain.js';
import { parseFeishuEvent, parseFeishuHistory } from '../src/adapters/feishu.js';
import { projectToolCallSchema, type BusinessTaskSourceInput, type ProjectToolCallInput } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { DashboardOverview } from '../src/dashboard/reader.js';
import { ExecutionFixture } from './execution-fixture.js';

const businessTaskResult = z.object({ businessTask: businessTaskSchema });
const dispatched = z.object({ taskId: z.string(), businessTaskId: businessTaskSchema.shape.id });

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'business-task-')));
  const otherDir = join(root, 'other');
  await mkdir(otherDir, { recursive: true });
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [
      { id: 'app', name: 'Application', directory: root, repositories: [{ name: 'example/app', criteria: { labelsAny: ['coordinate'], taskTypes: null } }] },
      { id: 'other', name: 'Other', directory: otherDir, repositories: [] },
    ],
  });
  const codex = new CodexFake(), feishu = new FeishuFake(), github = new GitHubFake();
  const ports = { codex, feishu, github };
  let loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
  await loop.projects.ensure();

  const coordinator = (project = 'app') => {
    const state = loop.store.projects.project(project);
    assert.ok(state);
    return state.coordinatorTaskId;
  };
  const call = (value: ProjectToolCallInput, caller = coordinator()) =>
    loop.projectCall(caller, projectToolCallSchema.parse(value));
  const rawCall = (value: unknown, caller = coordinator()) =>
    loop.projects.call(caller, value);

  const original = (id = 'owner-goal', text = 'Build the original dashboard goal') => {
    const message = { id, text, chatId: 'project-chat', senderId: 'owner', chatType: 'group' as const, attachments: [], createdAt: 100 };
    loop.store.mailbox.receive(coordinator(), message, 'user');
    return message;
  };

  const businessTask = (businessTaskId: BusinessTask['id'], project = 'app') =>
    loop.store.projects.getBusinessTask(project, businessTaskId);

  const dispatchNew = async (
    requestId = 'register',
    options: {
      title?: string;
      goal?: string;
      source?: BusinessTaskSourceInput;
      issueIds?: string[];
      prompt?: string;
      caller?: string;
    } = {},
  ) =>
    dispatched.parse(await call({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId,
        title: options.title ?? `Work ${requestId}`,
        prompt: options.prompt ?? `Work ${requestId}`,
        execution: testExecution.worker,
        newTask: {
          title: options.title ?? `Task ${requestId}`,
          ...(options.goal ? { goal: options.goal } : {}),
          ...(options.issueIds ? { issueIds: options.issueIds } : {}),
          source: options.source ?? { kind: 'user_input', inputId: 'owner-goal' },
        },
      },
    }, options.caller ?? coordinator()));

  const dispatchOnTask = async (
    businessTaskId: BusinessTask['id'],
    requestId: string,
    extra: { title?: string; prompt?: string; caller?: string } = {},
  ) =>
    dispatched.parse(await call({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId,
        title: extra.title ?? `Work ${requestId}`,
        prompt: extra.prompt ?? `Work ${requestId}`,
        execution: testExecution.worker,
        businessTaskId,
      },
    }, extra.caller ?? coordinator()));

  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  return {
    root, config, codex, feishu, github, coordinator, call, rawCall, original, businessTask, dispatchNew, dispatchOnTask,
    get loop() { return loop; },
    async restart() {
      await loop.close();
      loop = new ControlPlaneRuntime(config, ports, new ControlPlaneStore(root));
      await loop.projects.ensure();
    },
  };
}

function feishuOriginal(chatId: string, id: string, kind: string, content: unknown) {
  const body = JSON.stringify(content);
  const message = parseFeishuEvent({
    sender: { sender_type: 'user', sender_id: { open_id: 'owner' } },
    message: { message_id: id, chat_id: chatId, chat_type: 'group', create_time: '100', message_type: kind, content: body },
  }, 'owner');
  assert.ok(message);
  assert.deepEqual(parseFeishuHistory({
    sender: { sender_type: 'user', id_type: 'open_id', id: 'owner' },
    message_id: id, chat_id: chatId, create_time: '100', msg_type: kind, body: { content: body },
  }, 'owner'), message);
  return message;
}

for (const kind of ['image', 'file', 'text'] as const) {
  test(`Feishu ${kind} original registers as user_input provenance via dispatch newTask and survives restart`, async t => {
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

    const taskTitle = kind === 'image' ? '处理图片需求' : kind === 'file' ? '阅读需求说明.pdf' : 'Original text control';
    const request: ProjectToolCallInput = {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'first',
        title: taskTitle,
        prompt: 'Work first',
        execution: testExecution.worker,
        newTask: { title: taskTitle, source: { kind: 'user_input', inputId: message.id } },
      },
    };
    const rawFirstReceipt = await f.call(request);
    const firstReceipt = dispatched.parse(rawFirstReceipt);
    const business = f.businessTask(firstReceipt.businessTaskId);
    const expectedSource = {
      kind: 'user_input',
      messageId: message.id,
      chatId,
      senderId: 'owner',
      text: message.text,
      ...(message.attachments.length > 0 ? { attachments: message.attachments } : {}),
      createdAt: 100,
    };
    assert.deepEqual(business.source, expectedSource);
    assert.equal(business.title, taskTitle);
    assert.deepEqual(await f.call(request), rawFirstReceipt);

    // Second worker attached to the same business task
    const secondReceipt = await f.dispatchOnTask(business.id, 'second');
    assert.equal(secondReceipt.businessTaskId, business.id);
    assert.notEqual(secondReceipt.taskId, firstReceipt.taskId);

    const beforeRestart = f.loop.store.projects.listBusinessTasks('app');
    await f.restart();
    assert.deepEqual(await f.call(request), rawFirstReceipt);
    assert.deepEqual(f.businessTask(business.id).source, expectedSource);
    assert.deepEqual(f.loop.store.projects.listBusinessTasks('app'), beforeRestart);

    // Same user_input can also spawn another distinct business task (source is provenance, not unique identity)
    const separate = await f.dispatchNew('separate', { title: '拆分任务', source: { kind: 'user_input', inputId: message.id } });
    assert.notEqual(separate.businessTaskId, business.id);
  });
}

test('rich-post attachment facts and whitespace survive registration, worker isolation, and HTTP readback', async t => {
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

  const worker = await f.dispatchNew('mixed-worker', {
    title: '附件请求 · 2 张图片 · 2 个文件',
    source: { kind: 'user_input', inputId: message.id },
  });
  const business = f.businessTask(worker.businessTaskId);
  assert.equal(business.source.kind, 'user_input');
  assert.deepEqual(business.source, {
    kind: 'user_input',
    messageId: message.id,
    chatId,
    senderId: 'owner',
    text: message.text,
    attachments: message.attachments,
    createdAt: 100,
  });

  // Worker my_task view exposes task title/goal/summary without leaking raw attachment keys from provenance
  const workerView = JSON.stringify(await f.call({ tool: 'project_board', arguments: { view: 'my_task', offset: 0, limit: 20 } }, worker.taskId));
  for (const hidden of ['image-a', 'file-b', '原始文件.txt']) assert.ok(!workerView.includes(hidden));

  const withText = feishuOriginal(chatId, 'mixed-post-text', 'post', { content: [[
    { tag: 'text', text: ' \tOriginal mixed body\n ' }, { tag: 'file', file_key: 'file-b', file_name: ' 原始文件.txt ' },
  ]] });
  await f.loop.receive(withText);
  const textWorker = await f.dispatchNew('mixed-text', {
    title: 'Original mixed body',
    source: { kind: 'user_input', inputId: withText.id },
  });
  const textBusiness = f.businessTask(textWorker.businessTaskId);
  assert.deepEqual(textBusiness.source, {
    kind: 'user_input',
    messageId: withText.id,
    chatId,
    senderId: 'owner',
    text: ' \tOriginal mixed body\n ',
    attachments: [{ kind: 'file', key: 'file-b', name: ' 原始文件.txt ' }],
    createdAt: 100,
  });

  const dashboard = await startDashboard({ dataDir: f.root, port: 0, host: '127.0.0.1' }); t.after(() => dashboard.close());
  const snapshot: DashboardOverview = await (await fetch(dashboard.url + '/api/snapshot')).json();
  const card = snapshot.businessTasks.find(card => card.id === business.id); assert.ok(card);
  assert.equal(card.title, business.title); assert.deepEqual(card.source, business.source);
  const textCard = snapshot.businessTasks.find(card => card.id === textBusiness.id); assert.ok(textCard);
  assert.equal(textCard.title, textBusiness.title); assert.deepEqual(textCard.source, textBusiness.source);
});

test('businessSourceSchema enforces v9 source kinds and rejects blank or oversized payloads', () => {
  for (const invalid of [
    { kind: 'worker_report', coordinatorTaskId: 'coordinator', inputId: 'input', fromTaskId: 'worker', text: ' ', createdAt: 100 },
    { kind: 'coordinator-goal', coordinatorTaskId: 'coordinator', version: 1, key: 'goal', text: 'x', createdAt: 100 },
    { kind: 'received-goal', coordinatorTaskId: 'coordinator', inputId: 'input', fromTaskId: 'worker', text: 'x', createdAt: 100 },
    { kind: 'issue', issueId: 'issue', repository: 'example/app', number: 1, url: '', title: '' },
    { kind: 'user_input', messageId: 'm1', chatId: 'c1', senderId: 'owner', text: 'x'.repeat(131_073), createdAt: 100 },
  ]) {
    assert.equal(businessSourceSchema.safeParse(invalid).success, false);
  }
  assert.equal(businessSourceSchema.safeParse({ kind: 'manual', createdAt: 100 }).success, true);
});

test('business task owns independent Workers, enforces close invariants, and supports explicit reopen', async t => {
  const f = await fixture(t); f.original();
  const one = await f.dispatchNew('one', { title: 'Original goal' });
  const business = f.businessTask(one.businessTaskId);
  assert.equal(business.source.kind, 'user_input');
  assert.equal(business.declaredStatus, 'open');

  const two = await f.dispatchOnTask(business.id, 'two');
  assert.notEqual(one.taskId, two.taskId);
  assert.deepEqual(await f.dispatchOnTask(business.id, 'two'), two);
  assert.equal(f.businessTask(business.id).version, 3);
  const source = f.businessTask(business.id).source;

  // Closing without autoFinishWorkers fails while active workers remain
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'close-blocked-active',
      businessTaskId: business.id,
      outcome: 'delivered',
      summary: 'User accepted this business goal',
      autoFinishWorkers: false,
    },
  }), /active workers remain unfinished/);

  // Closing with autoFinishWorkers: true atomically finishes stopped active workers and closes the task
  const closed = businessTaskResult.parse(await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'archive',
      businessTaskId: business.id,
      outcome: 'delivered',
      summary: 'User accepted this business goal',
      autoFinishWorkers: true,
    },
  })).businessTask;
  assert.equal(closed.declaredStatus, 'closed');
  assert.equal(closed.closureOutcome, 'delivered');
  assert.equal(f.loop.store.actors.readCompletion(one.taskId).lifecycle.kind, 'completed');
  assert.equal(f.loop.store.actors.readCompletion(two.taskId).lifecycle.kind, 'completed');

  // Cannot dispatch to a closed task
  const memberCountBeforeClosedReject = f.loop.store.projects.project('app')?.members.length;
  await assert.rejects(f.dispatchOnTask(business.id, 'after-close'), /closed/);
  assert.equal(f.loop.store.projects.project('app')?.members.length, memberCountBeforeClosedReject);

  // Reopen explicitly and dispatch a third worker
  const reopened = businessTaskResult.parse(await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'reopen',
      requestId: 'reopen',
      businessTaskId: business.id,
      status: 'open',
      summary: 'User requested another iteration',
    },
  })).businessTask;
  assert.equal(reopened.declaredStatus, 'open');
  assert.equal(reopened.closureOutcome, null);

  const three = await f.dispatchOnTask(business.id, 'three');
  await f.restart();
  const restored = f.businessTask(business.id);
  assert.deepEqual(restored.source, source);
  assert.deepEqual(restored.workerTaskIds, [one.taskId, two.taskId, three.taskId]);
  assert.deepEqual(restored.history.map(event => event.version), [1, 2, 3, 4, 5, 6]);
  await assert.rejects(f.dispatchNew('one', { title: 'Original goal', prompt: 'different' }), /different content/);
});

test('source selectors validate verified user_input and worker_report and reject synthetic, discarded and foreign inputs', async t => {
  const f = await fixture(t); const message = f.original();
  const first = await f.dispatchNew('register', { title: 'First task', source: { kind: 'user_input', inputId: message.id } });
  const businessCountBeforeRejects = f.loop.store.projects.listBusinessTasks('app').length;
  const membersBeforeRejects = f.loop.store.projects.project('app')?.members.length;

  await assert.rejects(f.dispatchNew('foreign', {
    title: 'Foreign',
    source: { kind: 'user_input', inputId: message.id },
    caller: f.coordinator('other'),
  }), /available verified owner input/);
  assert.deepEqual(f.loop.store.projects.listBusinessTasks('other'), []);
  assert.equal(f.loop.store.projects.project('other')?.members.length, 1);

  f.original('dropped'); f.loop.store.mailbox.markInput('dropped', 'dropped');
  await assert.rejects(f.dispatchNew('dropped-register', {
    title: 'Dropped',
    source: { kind: 'user_input', inputId: 'dropped' },
  }), /available verified owner input/);

  for (const [id, provenance] of [
    ['reminder', { kind: 'reminder', projectId: 'app', taskId: f.coordinator(), reminderId: 'wake', dueAt: 1 }],
    ['recovery', { kind: 'recovery', previousTurnId: 'old' }],
    ['wrapper', { kind: 'agent', projectId: 'app', taskId: first.taskId, eventId: 'evt', category: 'update' }],
  ] as const) {
    f.loop.store.mailbox.receive(f.coordinator(), { ...message, id }, 'source', provenance);
    await assert.rejects(f.dispatchNew('reject:' + id, {
      title: 'Rejected',
      source: { kind: 'user_input', inputId: id },
    }), /available verified owner input/);
  }
  assert.equal(f.loop.store.projects.listBusinessTasks('app').length, businessCountBeforeRejects);
  assert.equal(f.loop.store.projects.project('app')?.members.length, membersBeforeRejects);

  // Worker report provenance succeeds when referencing an actual worker agent_message in coordinator inbox
  await f.call({
    tool: 'send_agent_message',
    arguments: { requestId: 'received-goal', taskId: f.coordinator(), text: 'Worker proposes a follow-up goal' },
  }, first.taskId);
  const input = f.loop.store.mailbox.inputs(f.coordinator()).find(item => item.provenance.kind === 'agent_message');
  assert.ok(input);
  const receivedDispatch = await f.dispatchNew('received', {
    title: 'Follow-up from worker report',
    source: { kind: 'worker_report', inputId: input.id },
  });
  assert.equal(f.businessTask(receivedDispatch.businessTaskId).source.kind, 'worker_report');
});

test('business writes are coordinator-only and Worker project_board exposes only its own business task', async t => {
  const f = await fixture(t); f.original('private-goal-input', 'Private coordinator goal text');
  const one = await f.dispatchNew('one', {
    title: 'Task One',
    source: { kind: 'user_input', inputId: 'private-goal-input' },
  });
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatchOnTask(business.id, 'two');
  const otherTask = await f.dispatchNew('other-task', { title: 'Other Task Secret', source: { kind: 'manual' } });

  for (const callPayload of [
    {
      tool: 'manage_business_task',
      arguments: {
        action: 'close',
        requestId: 'worker-close',
        businessTaskId: business.id,
        outcome: 'delivered',
        summary: 'No',
        autoFinishWorkers: true,
      },
    },
    {
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId: 'worker-dispatch',
        title: 'No',
        prompt: 'No',
        execution: testExecution.worker,
        businessTaskId: business.id,
      },
    },
  ]) {
    await assert.rejects(f.rawCall(callPayload, one.taskId), z.ZodError);
  }

  const view = JSON.stringify(await f.call({ tool: 'project_board', arguments: { view: 'my_task', offset: 0, limit: 20 } }, one.taskId));
  assert.ok(view.includes(business.id));
  assert.ok(view.includes('Task One'));
  for (const hidden of [two.taskId, otherTask.businessTaskId, 'Other Task Secret', 'Private coordinator goal text', 'private-goal-input']) {
    assert.ok(!view.includes(hidden), `Worker view must not expose ${hidden}`);
  }
  await assert.rejects(f.dispatchOnTask(business.id, 'foreign', { caller: f.coordinator('other') }), /not owned|does not exist/i);
});

test('many-to-many issue linking lets multiple tasks reference the same issue with existingTasksForIssues warning', async t => {
  const f = await fixture(t);
  const src = issue(42, { id: 'github-node-42', repository: 'example/app', labels: ['coordinate'] });
  f.loop.store.projects.issue('app', src);

  const one = await f.dispatchNew('issue-one', {
    title: 'Primary task for #42',
    source: { kind: 'issue', issueId: src.id },
  });
  const business = f.businessTask(one.businessTaskId);
  assert.deepEqual(business.issueIds, [src.id]);

  const two = await f.dispatchOnTask(business.id, 'issue-two');
  assert.notEqual(one.taskId, two.taskId);
  assert.ok(f.loop.store.projects.project('app')?.members.filter(m => [one.taskId, two.taskId].includes(m.taskId)).every(m => m.issueId === src.id));

  // A second business task referencing the same issue succeeds and returns existingTasksForIssues warning
  const secondTaskReceipt = z.object({
    taskId: z.string(),
    businessTaskId: businessTaskSchema.shape.id,
    existingTasksForIssues: z.array(z.object({
      issueId: z.string(),
      tasks: z.array(z.object({ id: businessTaskSchema.shape.id })),
    })),
  }).parse(await f.call({
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'second-task-same-issue',
      title: 'Follow-up task for #42',
      prompt: 'Investigate secondary symptom.',
      execution: testExecution.worker,
      newTask: {
        title: 'Secondary task for #42',
        source: { kind: 'issue', issueId: src.id },
      },
    },
  }));
  assert.notEqual(secondTaskReceipt.businessTaskId, business.id);
  assert.equal(secondTaskReceipt.existingTasksForIssues[0]?.issueId, src.id);
  assert.deepEqual(secondTaskReceipt.existingTasksForIssues[0]?.tasks.map(t => t.id), [business.id]);

  // Closing the upstream issue does not automatically close the business task
  f.loop.store.projects.issue('app', { ...src, state: 'closed', title: 'Changed upstream title' });
  assert.equal(f.businessTask(business.id).declaredStatus, 'open');
  assert.equal(f.businessTask(business.id).title, business.title);
});

test('business dispatch and close failures roll back receipt and mutation together', async t => {
  const f = await fixture(t); f.original();
  const save = f.loop.store.projects.saveReceipt.bind(f.loop.store.projects);
  f.loop.store.projects.saveReceipt = (...args) => { save(...args); throw new Error('receipt failed'); };
  await assert.rejects(f.dispatchNew(), /receipt failed/);
  assert.deepEqual(f.loop.store.projects.listBusinessTasks('app'), []);
  assert.equal(f.loop.store.projects.project('app')?.members.length, 1);
  f.loop.store.projects.saveReceipt = save;

  const first = await f.dispatchNew();
  const business = f.businessTask(first.businessTaskId);
  f.loop.store.projects.saveReceipt = (...args) => { save(...args); throw new Error('receipt failed'); };
  const closeCall: ProjectToolCallInput = {
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'end',
      businessTaskId: business.id,
      outcome: 'abandoned',
      summary: 'Work stopped',
      autoFinishWorkers: true,
    },
  };
  await assert.rejects(f.call(closeCall), /receipt failed/);
  assert.equal(f.businessTask(business.id).declaredStatus, 'open');
  assert.equal(f.loop.store.actors.isCompleted(first.taskId), false);
  f.loop.store.projects.saveReceipt = save;

  await f.call(closeCall);
  assert.equal(f.businessTask(business.id).declaredStatus, 'closed');
  assert.equal(f.businessTask(business.id).closureOutcome, 'abandoned');
  assert.equal(f.loop.store.actors.isCompleted(first.taskId), true);
});

test('Runtime registration and multiple dispatches produce one HTTP business card with v9 declaredStatus and counts', async t => {
  const f = await fixture(t); f.original();
  const one = await f.dispatchNew('http-one', { title: 'Dashboard business task' });
  const business = f.businessTask(one.businessTaskId);
  const two = await f.dispatchOnTask(business.id, 'http-two'), three = await f.dispatchOnTask(business.id, 'http-three');
  await f.loop.tick();

  const first = f.loop.store.actors.task(one.taskId), second = f.loop.store.actors.task(two.taskId), third = f.loop.store.actors.task(three.taskId);
  assert.ok(first.threadId);
  first.status = 'running'; first.executionStatus = 'running'; f.loop.store.actors.saveTask(first);
  second.status = 'paused'; second.executionStatus = 'interrupted'; second.reason = 'Operator paused'; f.loop.store.actors.saveTask(second);
  third.status = 'idle'; third.executionStatus = 'completed'; f.loop.store.actors.saveTask(third);

  const feed = new ExecutionFixture();
  feed.publish(first.id, { threadId: first.threadId, turnId: first.turnId, itemId: 'visible', kind: 'agent_message', label: 'Progress', text: 'Current visible work '.repeat(30), createdAt: 200 });
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, host: '127.0.0.1', execution: feed.execution });
  t.after(() => dashboard.close());
  const read = async (): Promise<DashboardOverview> => (await fetch(dashboard.url + '/api/snapshot')).json();

  const snapshot = await read();
  assert.equal(snapshot.businessTasks.length, 1);
  const card = snapshot.businessTasks[0]; assert.ok(card);
  assert.equal(card.id, business.id); assert.equal(card.owner.taskId, f.coordinator());
  assert.equal(card.declaredStatus, 'open');
  assert.equal(card.closureOutcome, null);
  assert.deepEqual(card.workers.map(worker => worker.id), [one.taskId, two.taskId, three.taskId]);
  assert.deepEqual(card.counts.taskStatus, { pending: 0, running: 1, idle: 1, paused: 1, failed: 0 });
  assert.deepEqual(card.counts.executionStatus, { unbound: 0, idle: 0, running: 1, completed: 1, interrupted: 1, failed: 0, unknown: 0 });
  assert.deepEqual(card.counts.formalCompletion, { active: 3, delivered: 0, superseded: 0, terminated: 0 });
  assert.ok(card.workers.every(worker => worker.role === 'worker' && worker.id !== f.coordinator()));
  assert.equal(card.workers[0]?.summary.kind, 'event'); assert.ok((card.workers[0]?.summary.text.length ?? 0) <= 241);
  assert.equal(card.workers[1]?.summary.kind, 'waiting'); assert.equal(card.workers[2]?.formalCompletion, 'active');
  assert.deepEqual(snapshot.unassociatedWorkers, []);
  assert.equal(snapshot.projects.length, 2);
  assert.ok(snapshot.projects.some(project => project.coordinatorTaskId === f.coordinator('other')));
  assert.deepEqual(feed.reads, []);

  const before = { tasks: f.loop.store.actors.tasks(), businessTasks: f.loop.store.projects.listBusinessTasks('app') };
  feed.unavailable = true;
  const detail = await (await fetch(dashboard.url + '/api/tasks/' + first.id)).json();
  assert.equal(detail.task.id, first.id); assert.equal(detail.history.kind, 'unavailable');
  assert.deepEqual((await read()).businessTasks, snapshot.businessTasks);
  assert.deepEqual({ tasks: f.loop.store.actors.tasks(), businessTasks: f.loop.store.projects.listBusinessTasks('app') }, before);
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { method: 'POST', body: '{}' })).status, 405);

  // Stop the running worker before closing the business task
  first.status = 'idle'; first.executionStatus = 'completed'; f.loop.store.actors.saveTask(first);
  await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'http-archive',
      businessTaskId: business.id,
      outcome: 'delivered',
      summary: 'Business delivery accepted independently',
      autoFinishWorkers: true,
    },
  });
  const archived = await read();
  assert.equal(archived.businessTasks[0]?.declaredStatus, 'closed');
  assert.equal(archived.businessTasks[0]?.closureOutcome, 'delivered');
  assert.deepEqual(archived.businessTasks[0]?.counts.formalCompletion, { active: 0, delivered: 3, superseded: 0, terminated: 0 });
});

test('business HTTP rows use live event, reason, and no-record facts without reading Threads', async t => {
  const f = await fixture(t); f.original();
  const first = await f.dispatchNew('live', { title: 'Live facts task' });
  const workers = [first];
  for (const id of ['reason', 'empty']) workers.push(await f.dispatchOnTask(first.businessTaskId, id));
  await f.loop.tick();
  const feed = new ExecutionFixture();
  for (const [index, worker] of workers.entries()) {
    const task = f.loop.store.actors.task(worker.taskId); assert.ok(task.threadId);
    if (index === 0) feed.publish(task.id, { threadId: task.threadId, turnId: task.turnId, itemId: 'command', kind: 'tool_end', label: '命令 · completed', text: '$ npm test\nRAW_PRIVATE_OUTPUT', createdAt: 20 });
    if (index === 1) { task.reason = 'Waiting for an explicit input'; f.loop.store.actors.saveTask(task); }
  }
  const dashboard = await startDashboard({ dataDir: f.root, port: 0, execution: feed.execution }); t.after(() => dashboard.close());
  const snapshot: DashboardOverview = await (await fetch(dashboard.url + '/api/snapshot')).json();
  const rows = snapshot.businessTasks[0]?.workers; assert.ok(rows);
  assert.deepEqual(rows.map(row => row.summary.kind), ['event', 'waiting', 'no-record']);
  assert.equal(rows[0]?.summary.text, '$ npm test'); assert.equal(rows[0]?.summary.at, 20);
  assert.equal(rows[1]?.summary.at, null); assert.equal(rows[2]?.summary.text, '');
  assert.ok(!JSON.stringify(rows).includes('RAW_PRIVATE_OUTPUT'));
  assert.deepEqual(feed.reads, []);
});

test('closing a business task with autoFinishWorkers finishes idle workers and releases their sessions without releasing coordinator', async t => {
  const f = await fixture(t);
  const deliveredGoal = f.original('goal-delivered', 'Business goal delivered');
  const abandonedGoal = f.original('goal-abandoned', 'Business goal abandoned');
  await f.loop.tick();
  const coordinatorThreadId = f.loop.store.actors.task(f.coordinator()).threadId!;
  assert.ok(coordinatorThreadId);

  for (const [outcome, goal] of [['delivered', deliveredGoal], ['abandoned', abandonedGoal]] as const) {
    const dispatchedWorker = await f.dispatchNew(`dispatch-${outcome}`, {
      title: `Goal ${outcome}`,
      source: { kind: 'user_input', inputId: goal.id },
    });
    await f.loop.lanes.drain();
    await f.loop.tick();
    const workerThreadId = f.loop.store.actors.task(dispatchedWorker.taskId).threadId!;
    f.codex.complete(workerThreadId, `Done ${outcome}`);
    for (let i = 0; i < 4 && f.loop.store.actors.task(dispatchedWorker.taskId).status !== 'idle'; i++) {
      await f.loop.tick();
    }
    assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).status, 'idle');

    await f.call({
      tool: 'manage_business_task',
      arguments: {
        action: 'close',
        requestId: `archive-${outcome}`,
        businessTaskId: dispatchedWorker.businessTaskId,
        outcome,
        summary: `Archived ${outcome}`,
        autoFinishWorkers: true,
      },
    });
    await f.loop.lanes.drain();

    assert.ok(f.codex.releasedThreads.includes(workerThreadId), `idle worker under ${outcome} business task must release`);
    const completion = f.loop.store.actors.readCompletion(dispatchedWorker.taskId);
    assert.equal(completion.lifecycle.kind, 'completed');
    assert.equal(completion.lifecycle.outcome, outcome === 'delivered' ? 'delivered' : 'terminated');
    assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).threadId, workerThreadId);
    assert.ok(!f.codex.releasedThreads.includes(coordinatorThreadId));
  }
});

test('close rejects while a worker is still running, then releases idle and paused workers once running worker settles', async t => {
  const f = await fixture(t);
  f.original('mixed-archive-goal', 'Coordinate multiple workers');
  const runningDispatched = await f.dispatchNew('w-running', {
    title: 'Mixed workers goal',
    source: { kind: 'user_input', inputId: 'mixed-archive-goal' },
  });
  const businessId = runningDispatched.businessTaskId;
  const idleDispatched = await f.dispatchOnTask(businessId, 'w-idle');
  const pausedDispatched = await f.dispatchOnTask(businessId, 'w-paused');
  await f.loop.tick();

  const runningThread = f.loop.store.actors.task(runningDispatched.taskId).threadId!;
  const idleThread = f.loop.store.actors.task(idleDispatched.taskId).threadId!;
  const pausedThread = f.loop.store.actors.task(pausedDispatched.taskId).threadId!;

  f.codex.complete(idleThread, 'Initial done');
  f.codex.complete(pausedThread, 'Initial done');
  for (let i = 0; i < 4 && (
    f.loop.store.actors.task(idleDispatched.taskId).status !== 'idle'
    || f.loop.store.actors.task(pausedDispatched.taskId).status !== 'idle'
  ); i++) {
    await f.loop.tick();
  }
  assert.equal(f.loop.store.actors.task(idleDispatched.taskId).status, 'idle');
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

  // Invariant 3: running worker blocks closure even when autoFinishWorkers is true
  await assert.rejects(f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'close-while-running',
      businessTaskId: businessId,
      outcome: 'delivered',
      summary: 'Cannot close while running',
      autoFinishWorkers: true,
    },
  }), /still running/);
  assert.equal(f.businessTask(businessId).declaredStatus, 'open');

  // Once the running worker finishes its turn, close succeeds and releases all idle/paused workers
  f.codex.complete(runningThread, 'Running worker finished');
  for (let i = 0; i < 4 && f.loop.store.actors.task(runningDispatched.taskId).status !== 'idle'; i++) {
    await f.loop.tick();
  }
  assert.equal(f.loop.store.actors.task(runningDispatched.taskId).status, 'idle');

  await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'close-after-settled',
      businessTaskId: businessId,
      outcome: 'delivered',
      summary: 'All workers settled',
      autoFinishWorkers: true,
    },
  });
  await f.loop.lanes.drain();

  assert.ok(f.codex.releasedThreads.includes(runningThread));
  assert.ok(f.codex.releasedThreads.includes(idleThread));
  assert.ok(f.codex.releasedThreads.includes(pausedThread));

  // Resuming the paused worker delivers its held input without implicitly reopening completion_state
  const startsBeforeResume = f.codex.starts.filter(call => call.threadId === pausedThread).length;
  await f.loop.control(pausedDispatched.taskId, 'resume');
  assert.equal(f.loop.store.mailbox.input(pausedDispatched.taskId, 'held-for-paused')?.status, 'delivered');
  assert.equal(f.codex.starts.filter(call => call.threadId === pausedThread).length, startsBeforeResume + 1);
  assert.equal(f.loop.store.actors.isCompleted(pausedDispatched.taskId), true);
});

test('service restart recover() does not re-attach closed-task idle workers and follow-up reloads on same threadId without implicit reopen', async t => {
  const f = await fixture(t);
  f.original('restart-goal', 'Survive restart without re-attaching');
  await f.loop.tick();
  const coordinatorThreadId = f.loop.store.actors.task(f.coordinator()).threadId!;
  const dispatchedWorker = await f.dispatchNew('w-restart', {
    title: 'Restart goal',
    source: { kind: 'user_input', inputId: 'restart-goal' },
  });
  await f.loop.lanes.drain();
  await f.loop.tick();
  const workerThreadId = f.loop.store.actors.task(dispatchedWorker.taskId).threadId!;
  f.codex.complete(workerThreadId, 'All done');
  for (let i = 0; i < 4 && f.loop.store.actors.task(dispatchedWorker.taskId).status !== 'idle'; i++) {
    await f.loop.tick();
  }
  assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).status, 'idle');

  await f.call({
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'archive-restart',
      businessTaskId: dispatchedWorker.businessTaskId,
      outcome: 'delivered',
      summary: 'Completed goal',
      autoFinishWorkers: true,
    },
  });
  await f.loop.lanes.drain();
  assert.ok(f.codex.releasedThreads.includes(workerThreadId));

  await f.restart();
  f.codex.inspected.length = 0;
  await f.loop.recover();

  assert.ok(f.codex.inspected.includes(coordinatorThreadId), 'recover() must still inspect active coordinator');
  assert.ok(!f.codex.inspected.includes(workerThreadId), 'recover() must not re-inspect idle closed worker');

  const startsBefore = f.codex.starts.filter(call => call.threadId === workerThreadId).length;
  await f.call({
    tool: 'send_agent_message',
    arguments: { requestId: 'follow-up-closed', taskId: dispatchedWorker.taskId, text: 'Quick follow-up question' },
  });
  await f.loop.lanes.drain();

  assert.ok(f.codex.inspected.includes(workerThreadId), 'continuation input must reload released worker on demand');
  assert.equal(f.loop.store.actors.task(dispatchedWorker.taskId).threadId, workerThreadId);
  assert.equal(f.codex.starts.filter(call => call.threadId === workerThreadId).length, startsBefore + 1);
  assert.equal(f.loop.store.actors.readCompletion(dispatchedWorker.taskId).lifecycle.kind, 'completed');
});
