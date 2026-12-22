import { testExecution } from './test-config.js';
import { testProject, tickWithCoordinator } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { z } from 'zod';
import { GitHubAdapter } from '../src/adapters/github.js';
import { FeishuAdapter, parseFeishuEvent, parseFeishuHistory, type FeishuDependencies } from '../src/adapters/feishu.js';
import { collectionRepositorySchema, UncertainOperationError, type ApprovalAction, type PendingRequest } from '../src/domain.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { CodexAppServer } from './helpers/codex.js';
import { GitHubFake } from './fakes.js';
import { FeishuApiError, GitHubRateLimitError, GroupCreationRejected, TaskGroupUnavailable } from '../src/ports.js';

const repository = collectionRepositorySchema.parse({ name: 'owner/repo' });
const issue = { node_id: 'I_1', number: 1, html_url: 'https://github.com/owner/repo/issues/1', title: 'Broken',
  body: null, state: 'open', assignees: [{ login: 'owner' }], labels: [{ name: 'bug' }], type: { name: 'Bug' }, updated_at: '2026-11-04T00:00:00Z' };
async function collect(github: GitHubAdapter) {
  const sources = [];
  for await (const source of github.list(repository)) sources.push(source);
  return sources;
}
test('GitHub skips remote collection when no issue states are enabled', async () => {
  let calls = 0;
  const github = new GitHubAdapter({ token: 'test' }, async () => {
    calls++;
    return Response.json([issue]);
  });
  const disabled = collectionRepositorySchema.parse({ ...repository, criteria: { states: [] } });
  const sources = [];
  for await (const source of github.list(disabled)) sources.push(source);
  assert.deepEqual(sources, []);
  assert.equal(calls, 0);
});
test('GitHub traverses all pages and preserves native types, labels and PR identity', async () => {
  const calls: string[] = [];
  const github = new GitHubAdapter({ token: 'test' }, async (url, options) => {
    calls.push(String(url));
    assert.equal(new Headers(options?.headers).get('Authorization'), 'Bearer test');
    assert.equal(options?.redirect, 'error');
    if (calls.length === 1) return new Response(JSON.stringify([issue]), { headers: { link: '<https://api.github.com/repos/owner/repo/issues?page=2>; rel="next"' } });
    return Response.json([{ ...issue, node_id: 'PR_2', number: 2, labels: ['bug'], type: null, pull_request: {} }]);
  });
  const results = await collect(github);
  assert.equal(results.length, 2);
  assert.deepEqual(results[0]?.assignees, ['owner']);
  assert.equal(results[0]?.nativeType, 'Bug');
  assert.equal(results[0]?.body, '');
  assert.equal(results[1]?.isPullRequest, true);
  assert.equal(results[1]?.nativeType, null);
});
test('GitHub rejects failed pages and pagination credential escape', async () => {
  let calls = 0;
  const github = new GitHubAdapter({ token: 'test' }, async () => {
    calls++;
    return new Response(JSON.stringify([issue]), { headers: { link: '<https://evil.example/page>; rel="next"' } });
  });
  await assert.rejects(collect(github), /escaped/);
  assert.equal(calls, 1);
  await assert.rejects(collect(new GitHubAdapter({ token: 'test' }, async () => new Response('', { status: 403 }))), /HTTP 403/);
});
test('GitHub direct source reads preserve closed and unassigned facts', async () => {
  const github = new GitHubAdapter({ token: 'test' }, async () => Response.json({ ...issue, state: 'closed', assignees: [] }));
  const result = await github.get('owner/repo', 1);
  assert.equal(result.state, 'closed');
  assert.deepEqual(result.assignees, []);
});

const owner = 'ou_owner';
const options = { appId: 'test-app', appSecret: 'test-secret', userOpenId: owner };
const event = { sender: { sender_type: 'user', sender_id: { open_id: owner } },
  message: { message_id: 'om_1', chat_id: 'oc_1', create_time: '1770000000123', message_type: 'text', content: '{"text":"hello"}' } };
const historyItem = { message_id: 'om_1', chat_id: 'oc_1', create_time: '1770000000123', msg_type: 'text',
  sender: { id: owner, id_type: 'open_id', sender_type: 'user' }, body: { content: '{"text":"hello"}' } };
function fakeApi(): NonNullable<FeishuDependencies['api']> {
  return {
    chat: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      get: async () => ({ code: 0, data: { owner_id: owner, chat_status: 'normal', chat_mode: 'group', chat_type: 'private' } }),
      create: async () => ({ code: 0, data: { chat_id: 'oc_new' } }),
    },
    message: {
      list: async () => ({ code: 0, data: { items: [], has_more: false } }),
      create: async () => ({ code: 0, data: { message_id: 'om_sent' } }),
    },
    messageResource: { get: async () => ({ writeFile: async () => {}, getReadableStream: () => Readable.from([Buffer.from('original')]), headers: {} }) },
  };
}

test('Feishu group generations use distinct create UUIDs and exact generation markers', async () => {
  const api = fakeApi();
  const requests: NonNullable<Parameters<typeof api.chat.create>[0]>[] = [];
  api.chat.list = async () => ({ code: 0, data: { items: [{ chat_id: 'old', description: 'agent-loop:v1:task' }], has_more: false } });
  api.chat.create = async input => { assert.ok(input); requests.push(input); return { code: 0, data: { chat_id: 'replacement' } }; };
  const adapter = new FeishuAdapter(options, { api });
  assert.equal(await adapter.ensureGroup({ taskId: 'task', title: 'Same title', generation: 1 }), 'replacement');
  assert.equal(await adapter.ensureGroup({ taskId: 'task', title: 'Same title', generation: 2 }), 'replacement');
  assert.notEqual(requests[0]?.params?.uuid, requests[1]?.params?.uuid);
  assert.equal(requests[0]?.data?.description, 'agent-loop:v1:task:generation:1\n');
  api.chat.list = async () => ({ code: 0, data: { items: [{ chat_id: 'replacement', description: 'agent-loop:v1:task:generation:1\n' }], has_more: false } });
  await adapter.ensureGroup({ taskId: 'task', title: 'Same title', generation: 1, reconcileOnly: true });
  assert.equal(requests.length, 2);
});

test('Feishu deletion treats dissolved groups as success but preserves permission and malformed-response errors', async () => {
  const api = fakeApi(); let calls = 0;
  api.chat.delete = async () => { calls++; return { code: 232009, msg: 'already dissolved' }; };
  const adapter = new FeishuAdapter(options, { api });
  await adapter.dissolveGroup('old'); assert.equal(calls, 1);
  api.chat.delete = async () => ({ code: 232017, msg: 'permission denied' });
  await assert.rejects(adapter.dissolveGroup('old'), FeishuApiError);
  api.chat.delete = async () => ({});
  await assert.rejects(adapter.dissolveGroup('old'), UncertainOperationError);
  api.chat.get = async () => ({ code: 232009, msg: 'already dissolved' });
  await assert.rejects(adapter.verifyGroup('old'), TaskGroupUnavailable);
  api.chat.get = async () => ({ code: 232011, msg: 'not in chat' });
  await assert.rejects(adapter.verifyGroup('old'), error => error instanceof FeishuApiError && !(error instanceof TaskGroupUnavailable));
  api.chat.get = async () => ({ code: 0, data: {} });
  await assert.rejects(adapter.verifyGroup('old'), error => error instanceof Error && !(error instanceof TaskGroupUnavailable));
  api.chat.create = async () => ({ code: 232017, msg: 'permission denied' });
  await assert.rejects(adapter.ensureGroup({ taskId: 'new', title: 'Task' }), GroupCreationRejected);
});

test('socket private events admit nothing while project-group delivery persists and deduplicates', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-private-dispatch-'));
  const api = fakeApi();
  const groups: NonNullable<Parameters<typeof api.chat.create>[0]>[] = [];
  const downloads: NonNullable<Parameters<typeof api.messageResource.get>[0]>[] = [];
  const historyChats: string[] = [];
  const resources = new Map([
    ['img_1', Buffer.from('first original screenshot')], ['img_2', Buffer.from('second original screenshot')],
    ['img_only', Buffer.from('image-only original bytes')], ['file_only', Buffer.from('file-only original bytes\n')],
  ]);
  api.chat.create = async input => { assert.ok(input); groups.push(input); return { code: 0, data: { chat_id: `oc_direct_${groups.length}` } }; };
  api.message.list = async input => {
    assert.ok(input);
    historyChats.push(input.params.container_id);
    return { code: 0, data: { items: [], has_more: false } };
  };
  api.messageResource.get = async input => {
    assert.ok(input);
    downloads.push(input);
    const bytes = resources.get(input.path.file_key); assert.ok(bytes);
    return { writeFile: async () => {}, getReadableStream: () => Readable.from([bytes]), headers: {} };
  };
  let dispatch: ((input: unknown) => Promise<unknown>) | undefined;
  const errors: unknown[] = [];
  const feishu = new FeishuAdapter(options, { api, socket: {
    start: async ({ eventDispatcher }) => {
      const handler = eventDispatcher.handles.get('im.message.receive_v1'); assert.ok(handler);
      dispatch = async input => handler(input);
    }, close: () => {},
  } });
  const codex = new CodexAppServer({ command: [process.execPath, resolve('test/fixtures/debug-codex.mjs')],
    approvalPolicy: 'never', sandbox: 'read-only', requestTimeoutMs: 2000 });
  const loop = new ControlPlaneRuntime(configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: owner } }), {
    codex, feishu, github: new GitHubFake(),
  });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  await feishu.start(message => loop.receive(message), error => { errors.push(error); });
  assert.ok(dispatch);
  const cases = [
    { id: 'direct-text', type: 'text', content: { text: ' \nDiscuss directly  ' }, title: 'Discuss directly' },
    { id: 'direct-post', type: 'post', content: { title: '', content: [
      [{ tag: 'text', text: ' \nAnalyze these captures' }],
      [{ tag: 'img', image_key: 'img_1' }, { tag: 'img', image_key: 'img_2' }],
    ] }, title: 'Analyze these captures' },
    { id: 'direct-image', type: 'image', content: { image_key: 'img_only' }, title: '新讨论' },
    { id: 'direct-file', type: 'file', content: { file_key: 'file_only', file_name: 'capture.log' }, title: '新讨论' },
  ];
  for (const [index, input] of cases.entries()) {
    const raw = { sender: { sender_type: 'user', sender_id: { open_id: owner } }, message: {
      message_id: input.id, chat_id: 'oc_private', chat_type: 'p2p', create_time: String(Date.now()),
      message_type: input.type, content: JSON.stringify(input.content),
    } };
    await dispatch(raw); await dispatch(raw); await loop.tick();
    assert.equal(groups.length, 0);
    assert.equal(loop.store.actors.taskForSource(`feishu:new:${input.id}`), null);
  }
  assert.equal(downloads.length, 0); assert.equal(loop.tasks().length, 0);
  await loop.collect(); await loop.tick();
  const coordinator = loop.tasks().find(task => loop.store.projects.membership(task.id)?.role === 'coordinator');
  assert.ok(coordinator?.threadId && coordinator.chatId); assert.equal(groups.length, 1);
  const raw = { sender: { sender_type: 'user', sender_id: { open_id: owner } }, message: {
    message_id: 'project-input', chat_id: coordinator.chatId, chat_type: 'group', create_time: String(Date.now()),
    message_type: 'text', content: JSON.stringify({ text: 'Investigate this project requirement' }),
  } };
  await dispatch(raw); await dispatch(raw); await loop.tick();
  assert.equal(loop.store.mailbox.inputs(coordinator.id).filter(input => input.id === 'project-input').length, 1);
  assert.ok((await codex.inspect(coordinator.threadId)).seenInputIds.includes('project-input'));
  assert.equal(loop.tasks().length, 1); assert.equal(downloads.length, 0);
  assert.ok(!historyChats.includes('oc_private')); assert.deepEqual(errors, []);
});

test('Feishu accepts only the configured user open_id and rejects malformed or unsupported input', () => {
  assert.equal(parseFeishuEvent(event, owner)?.text, 'hello');
  assert.equal(parseFeishuEvent({ ...event, sender: { sender_type: 'app', sender_id: { open_id: owner } } }, owner), null);
  assert.equal(parseFeishuEvent({ ...event, sender: { sender_type: 'user', sender_id: { user_id: owner } } }, owner), null);
  assert.equal(parseFeishuHistory({ ...historyItem, sender: { ...historyItem.sender, id_type: 'user_id' } }, owner), null);
  assert.equal(parseFeishuHistory({ msg_type: 'system' }, owner), null);
  assert.equal(parseFeishuHistory({ deleted: true }, owner), null);
  assert.throws(() => parseFeishuEvent({ ...event, message: { ...event.message, content: '{' } }, owner));
  assert.throws(() => parseFeishuEvent({ ...event, message: { ...event.message, message_type: 'interactive' } }, owner), /Unsupported/);
});
test('Feishu preserves reply parent and root IDs for every supported message type', () => {
  const cases = [
    ['text', { text: 'hello' }],
    ['post', { content: [[{ tag: 'text', text: 'hello' }]] }],
    ['image', { image_key: 'img_1' }],
    ['file', { file_key: 'file_1', file_name: 'evidence.log' }],
  ] as const;
  for (const [messageType, value] of cases) {
    const parsed = parseFeishuEvent({ ...event, message: { ...event.message, message_type: messageType,
      parent_id: 'om_parent', root_id: 'om_root', thread_id: 'omt_1', content: JSON.stringify(value) } }, owner);
    assert.deepEqual(parsed?.replyTo, { parentId: 'om_parent', rootId: 'om_root' });
  }
  const history = parseFeishuHistory({ ...historyItem, parent_id: 'om_parent', root_id: 'om_root', thread_id: 'omt_1', upper_message_id: 'om_upper' }, owner);
  assert.deepEqual(history?.replyTo, { parentId: 'om_parent', rootId: 'om_root' });
  assert.equal(parseFeishuEvent(event, owner)?.replyTo, undefined, 'legacy events remain without reply metadata');
  assert.equal(parseFeishuHistory(historyItem, owner)?.replyTo, undefined, 'legacy history remains without reply metadata');
});
test('Feishu keeps a root-only target when parent_id is omitted', () => {
  const parsed = parseFeishuEvent({ ...event, message: { ...event.message, root_id: 'om_root' } }, owner);
  assert.deepEqual(parsed?.replyTo, { parentId: null, rootId: 'om_root' });
  assert.equal(parseFeishuEvent({ ...event, message: { ...event.message, parent_id: '' } }, owner)?.replyTo, undefined);
});
test('Feishu rich posts preserve text and every original image/file resource', () => {
  const message = parseFeishuEvent({ ...event, message: { ...event.message, message_type: 'post', content: JSON.stringify({ zh_cn: {
    title: 'Evidence', content: [[{ tag: 'text', text: 'two captures' }, { tag: 'img', image_key: 'img_1' }, { tag: 'img', image_key: 'img_2' }],
      [{ tag: 'file', file_key: 'file_1', file_name: '../log.txt' }]],
  } }) } }, owner);
  assert.equal(message?.text, 'Evidence\ntwo captures\n');
  assert.deepEqual(message?.attachments, [
    { key: 'img_1', name: 'image', kind: 'image' }, { key: 'img_2', name: 'image', kind: 'image' }, { key: 'file_1', name: '../log.txt', kind: 'file' },
  ]);
});
test('Feishu standalone file messages keep the original archive name', () => {
  const message = parseFeishuEvent({ ...event, message: { ...event.message, chat_type: 'p2p', message_type: 'file',
    content: JSON.stringify({ file_key: 'file_rar', file_name: '新建文件夹 (3) (8).rar' }) } }, owner);
  assert.equal(message?.chatType, 'p2p');
  assert.equal(message?.text, '');
  assert.deepEqual(message?.attachments, [{ key: 'file_rar', name: '新建文件夹 (3) (8).rar', kind: 'file' }]);
});
for (const title of [undefined, '', ' \t']) test(`Feishu rich posts omit blank titles (${JSON.stringify(title)}) without dropping body lines`, () => {
  const post = { title, content: [
    [{ tag: 'text', text: 'Analyze the recording' }],
    [],
    [{ tag: 'text', text: 'Keep this second paragraph.' }],
    [{ tag: 'img', image_key: 'img_1' }],
  ] };
  for (const value of [post, { zh_cn: post }]) {
    const message = parseFeishuEvent({ ...event, message: { ...event.message, chat_type: 'p2p', message_type: 'post', content: JSON.stringify(value) } }, owner);
    assert.ok(message);
    assert.equal(message.text, 'Analyze the recording\n\nKeep this second paragraph.\n');
    assert.deepEqual(message.attachments, [{ key: 'img_1', name: 'image', kind: 'image' }]);
  }
});
test('Feishu group lookup reads every page and recovers only exact task metadata', async () => {
  const api = fakeApi();
  const tokens: Array<string | undefined> = [];
  api.chat.list = async payload => {
    tokens.push(payload?.params?.page_token);
    return payload?.params?.page_token ? { code: 0, data: { items: [{ chat_id: 'oc_existing', description: 'agent-loop:v1:task-1\nhttps://source' }], has_more: false } }
      : { code: 0, data: { items: [{ chat_id: 'oc_other', name: 'same title', description: 'unrelated' }], has_more: true, page_token: 'next' } };
  };
  api.chat.create = async () => { throw new Error('Must not create a duplicate'); };
  const adapter = new FeishuAdapter(options, { api });
  assert.equal(await adapter.ensureGroup({ taskId: 'task-1', title: 'same title', sourceUrl: 'https://source' }), 'oc_existing');
  assert.deepEqual(tokens, [undefined, 'next']);
});
test('Feishu does not create groups after incomplete pagination or duplicate task identity', async () => {
  const api = fakeApi();
  let creates = 0;
  api.chat.create = async () => { creates++; return { code: 0, data: { chat_id: 'oc_new' } }; };
  api.chat.list = async () => ({ code: 0, data: { items: [], has_more: true } });
  const adapter = new FeishuAdapter(options, { api });
  const group = { taskId: 'task-1', title: 'task', sourceUrl: 'https://source' };
  await assert.rejects(adapter.ensureGroup(group), /pagination/);
  api.chat.list = async () => ({ code: 0, data: { items: ['oc_a', 'oc_b'].map(chat_id => ({ chat_id, description: 'agent-loop:v1:task-1\nhttps://source' })), has_more: false } });
  await assert.rejects(adapter.ensureGroup(group), /Multiple/);
  assert.equal(creates, 0);
});
test('Feishu group creation and sends use stable UUIDs and private owner membership', async () => {
  const api = fakeApi();
  const groupUuids: Array<string | undefined> = [];
  const messageUuids: Array<string | undefined> = [];
  api.chat.create = async payload => {
    assert.equal(payload?.data?.owner_id, owner);
    assert.deepEqual(payload?.data?.user_id_list, [owner]);
    assert.equal(payload?.data?.chat_type, 'private');
    assert.equal(payload?.data?.description, 'agent-loop:v1:task-1\nhttps://source');
    groupUuids.push(payload?.params?.uuid);
    return { code: 0, data: { chat_id: 'oc_new' } };
  };
  api.message.create = async payload => { messageUuids.push(payload?.data.uuid); return { code: 0, data: { message_id: 'om_sent' } }; };
  const adapter = new FeishuAdapter(options, { api });
  for (let index = 0; index < 2; index++) {
    await adapter.ensureGroup({ taskId: 'task-1', title: 'task', sourceUrl: 'https://source' });
    await adapter.send({ id: 'delivery-1', chatId: 'oc_new', text: 'hello' });
  }
  assert.equal(groupUuids[0], groupUuids[1]);
  assert.match(groupUuids[0] ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(messageUuids[0], messageUuids[1]);
});
test('Feishu write response loss is uncertain and never retried by the adapter', async () => {
  const api = fakeApi();
  let sends = 0;
  api.message.create = async () => { sends++; throw new Error('connection reset'); };
  const adapter = new FeishuAdapter(options, { api });
  await assert.rejects(adapter.send({ id: 'delivery', chatId: 'oc_1', text: 'hello' }), UncertainOperationError);
  assert.equal(sends, 1);
  api.chat.create = async () => ({ code: 0 });
  await assert.rejects(adapter.ensureGroup({ taskId: 'task', title: 'task', sourceUrl: 'source' }), UncertainOperationError);
});

test('Feishu hybrid send delivers post md for short markdown, Card JSON 2.0 for structured reports, and falls back to text only on format rejection', async () => {
  const api = fakeApi();
  const requests: Array<{ msgType: string; content: string; uuid?: string }> = [];
  api.message.create = async payload => {
    assert.ok(payload);
    requests.push({ msgType: payload.data.msg_type, content: payload.data.content, uuid: payload.data.uuid });
    return { code: 0, data: { message_id: `om_${requests.length}` } };
  };
  const adapter = new FeishuAdapter(options, { api });

  await adapter.send({ id: 'status-1', chatId: 'oc_1', text: '**处理中**', renderMode: 'plain' });
  await adapter.send({ id: 'short-md', chatId: 'oc_1', text: '已确认 **Issue #769** 的 `timeout` 原因。' });
  await adapter.send({
    id: 'report-1',
    chatId: 'oc_1',
    text: '**Issue #769 调查汇报 **\n\n### 1. 根因\n- 循环重复解析\n\n### 2. 修复\n- 复用请求缓存',
  });

  assert.equal(requests[0]?.msgType, 'text');
  assert.equal(requests[1]?.msgType, 'post');
  assert.deepEqual(JSON.parse(requests[1]!.content), {
    zh_cn: { content: [[{ tag: 'md', text: '已确认 **Issue #769** 的 `timeout` 原因。' }]] },
  });
  assert.equal(requests[2]?.msgType, 'interactive');
  const card = JSON.parse(requests[2]!.content) as { schema: string; header: { title: { content: string } } };
  assert.equal(card.schema, '2.0');
  assert.equal(card.header.title.content, 'Issue #769 调查汇报');

  // Format rejection (230099) on interactive card falls back cleanly to plain text with a distinct stable UUID.
  const fallbackRequests: Array<{ msgType: string; content: string; uuid?: string }> = [];
  api.message.create = async payload => {
    assert.ok(payload);
    fallbackRequests.push({ msgType: payload.data.msg_type, content: payload.data.content, uuid: payload.data.uuid });
    if (payload.data.msg_type === 'interactive') {
      return { code: 230099, msg: 'Failed to create card content' };
    }
    return { code: 0, data: { message_id: 'om_fallback' } };
  };
  const fallbackResult = await adapter.send({
    id: 'report-fallback',
    chatId: 'oc_1',
    text: '# 调查汇报\n\n### 1. 根因\n- 详情\n\n### 2. 方案\n- 修复',
  });
  assert.equal(fallbackResult.messageId, 'om_fallback');
  assert.deepEqual(fallbackRequests.map(req => req.msgType), ['interactive', 'text']);
  assert.notEqual(fallbackRequests[0]?.uuid, fallbackRequests[1]?.uuid);
  assert.match(JSON.parse(fallbackRequests[1]!.content).text as string, /调查汇报/);

  // Non-format errors (rate limit, dissolved group, or transport error) must never fall back or retry.
  let rateLimitCalls = 0;
  api.message.create = async () => { rateLimitCalls++; return { code: 99991400, msg: 'rate limited' }; };
  await assert.rejects(
    adapter.send({ id: 'rate-limited', chatId: 'oc_1', text: '请检查 **配置**' }),
    error => error instanceof FeishuApiError && error.code === 99991400,
  );
  assert.equal(rateLimitCalls, 1);

  let dissolvedCalls = 0;
  api.message.create = async () => { dissolvedCalls++; return { code: 232009, msg: 'group dissolved' }; };
  await assert.rejects(
    adapter.send({ id: 'dissolved', chatId: 'oc_1', text: '请检查 **配置**' }),
    TaskGroupUnavailable,
  );
  assert.equal(dissolvedCalls, 1);

  let transportCalls = 0;
  api.message.create = async () => { transportCalls++; throw new Error('socket closed'); };
  await assert.rejects(
    adapter.send({ id: 'lost-md', chatId: 'oc_1', text: '请检查 **配置**' }),
    UncertainOperationError,
  );
  assert.equal(transportCalls, 1);
});
test('Feishu history backfill retains reply metadata from the message list', async () => {
  const api = fakeApi();
  api.message.list = async () => ({ code: 0, data: { items: [{ ...historyItem, parent_id: 'om_parent', root_id: 'om_root', thread_id: 'omt_1', upper_message_id: 'om_upper' }], has_more: false } });
  const adapter = new FeishuAdapter(options, { api });
  const messages = await adapter.history({ chatId: 'oc_1', since: 1770000000000 });
  assert.deepEqual(messages[0]?.replyTo, { parentId: 'om_parent', rootId: 'om_root' });
});

test('Feishu history reads all pages, rejects mixed chats, and deduplicates overlap', async () => {
  const api = fakeApi();
  api.message.list = async payload => payload?.params.page_token
    ? { code: 0, data: { items: [historyItem, { ...historyItem, message_id: 'om_2' }], has_more: false } }
    : { code: 0, data: { items: [historyItem], has_more: true, page_token: 'next' } };
  const adapter = new FeishuAdapter(options, { api });
  const messages = await adapter.history({ chatId: 'oc_1', since: 1770000000000 });
  assert.deepEqual(messages.map(message => message.id), ['om_1', 'om_2']);
  await assert.rejects(adapter.history({ chatId: 'oc_other', since: 0 }), /different group/);
});
test('Feishu attachment downloads preserve bytes and remove oversized partial files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-loop-files-'));
  try {
    const api = fakeApi();
    const adapter = new FeishuAdapter(options, { api });
    const input = { messageId: 'om_1', attachment: { key: 'file_1', name: '../../outside.log', kind: 'file' as const }, destination: join(directory, 'safe.log'), maxBytes: 100 };
    await adapter.download(input);
    assert.equal(await readFile(input.destination, 'utf8'), 'original');
    await assert.rejects(adapter.download({ ...input, destination: join(directory, 'oversize.log'), maxBytes: 3 }), /exceeds/);
    assert.deepEqual(await readdir(directory), ['safe.log']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
test('Feishu long connection dispatcher delivers original messages and surfaces decode errors', async () => {
  const received: string[] = [];
  const errors: unknown[] = [];
  let closed = false;
  const adapter = new FeishuAdapter(options, { api: fakeApi(), socket: {
    start: async ({ eventDispatcher }) => {
      const handler = eventDispatcher.handles.get('im.message.receive_v1');
      assert.ok(handler);
      await handler(event);
      await assert.rejects(handler({ ...event, message: { ...event.message, content: '{' } }));
    }, close: () => { closed = true; },
  } });
  await adapter.start(async message => { received.push(message.id); }, error => errors.push(error));
  assert.deepEqual(received, ['om_1']);
  assert.equal(errors.length, 1);
  await adapter.close();
  assert.equal(closed, true);
});

test('uncertain group creation never creates a replacement when reconciliation finds no group', async () => {
  const api = fakeApi();
  let created = 0;
  api.chat.create = async () => { created++; return { code: 0, data: { chat_id: 'new' } }; };
  const adapter = new FeishuAdapter(options, { api });
  await assert.rejects(adapter.ensureGroup({ taskId: 'task', title: 'task', sourceUrl: 'source', reconcileOnly: true }), UncertainOperationError);
  assert.equal(created, 0);
});

test('Feishu preserves private new-task input and treats group text as ordinary messages', () => {
  for (const chatType of ['p2p', 'group']) {
    const message = parseFeishuEvent({ ...event, message: { ...event.message,
      chat_type: chatType, content: JSON.stringify({ text: 'discuss this' }) } }, owner);
    assert.equal(message?.chatType, chatType);
    assert.equal(message?.text, 'discuss this');
    assert.equal(message?.id, 'om_1');
  }
  assert.equal(parseFeishuEvent(event, owner)?.chatType, 'group');
  assert.equal(parseFeishuHistory(historyItem, owner)?.chatType, 'group');
  assert.throws(() => parseFeishuEvent({ ...event, message: { ...event.message, chat_type: 'topic' } }, owner));
});

test('manual groups have stable task identity without a source URL', async () => {
  const api = fakeApi();
  let description = '';
  api.chat.create = async payload => {
    description = payload?.data?.description ?? '';
    assert.equal(description, 'agent-loop:v1:manual-task\n');
    return { code: 0, data: { chat_id: 'oc_manual' } };
  };
  const adapter = new FeishuAdapter(options, { api });
  assert.equal(await adapter.ensureGroup({ taskId: 'manual-task', title: 'Discuss' }), 'oc_manual');
  api.chat.list = async () => ({ code: 0, data: { items: [{ chat_id: 'oc_manual', description }], has_more: false } });
  assert.equal(await adapter.ensureGroup({ taskId: 'manual-task', title: 'New title', sourceUrl: 'private message om_1' }), 'oc_manual');
});

const nativeApproval: PendingRequest = { id: 'request-1', threadId: 'thread-1', turnId: 'turn-1', kind: 'approval',
  prompt: 'Allow the command git status in /workspace?', method: 'item/commandExecution/requestApproval',
  payload: { command: 'git status' }, isBlocking: true, connectionEpoch: 'epoch-1' };
const cardSchema = z.object({ elements: z.array(z.union([
  z.object({ tag: z.literal('div'), text: z.object({ content: z.string() }) }),
  z.object({ tag: z.literal('action'), actions: z.array(z.object({ value: z.object({ agent_loop_approval: z.string() }) })) }),
])) });
async function approvalCard(api: NonNullable<FeishuDependencies['api']>, request = nativeApproval) {
  let content = '';
  const uuids: Array<string | undefined> = [];
  api.message.create = async payload => {
    assert.equal(payload?.data.msg_type, 'interactive');
    assert.equal(payload?.data.receive_id, 'oc_1');
    uuids.push(payload?.data.uuid);
    content = payload?.data.content ?? '';
    return { code: 0, data: { message_id: 'om_card' } };
  };
  const adapter = new FeishuAdapter(options, { api });
  await adapter.sendApproval({ chatId: 'oc_1', id: 'approval-card', taskId: 'task-1', request });
  const card = cardSchema.parse(JSON.parse(content));
  const actionRow = card.elements.find(element => element.tag === 'action');
  assert.ok(actionRow && actionRow.tag === 'action');
  assert.equal(actionRow.actions.length, 2);
  assert.ok(card.elements.some(element => element.tag === 'div' && element.text.content === request.prompt));
  return { values: actionRow.actions.map(button => button.value), uuids, adapter };
}
function click(value: unknown, actor = owner, chatId = 'oc_1') {
  return { operator: { open_id: actor }, context: { open_chat_id: chatId, open_message_id: 'om_card' }, action: { tag: 'button', value } };
}
const approvalFailureResponse = { toast: { type: 'error', content: '此次点击未被接收，请查看最新审批状态。' } };
const approvalResponseSchema = z.object({
  toast: z.object({ type: z.literal('info'), content: z.string() }),
  card: z.object({ type: z.literal('raw'), data: cardSchema.extend({
    config: z.object({ wide_screen_mode: z.literal(true) }),
    header: z.object({ title: z.object({ tag: z.literal('plain_text'), content: z.string().min(1) }) }),
  }) }),
});

test('Feishu approval cards authenticate request-bound decisions after adapter restart', async () => {
  const { values, uuids, adapter } = await approvalCard(fakeApi());
  const first = values[0];
  const second = values[1];
  assert.ok(first && second);
  assert.notEqual(first.agent_loop_approval, second.agent_loop_approval);
  assert.ok(!first.agent_loop_approval.includes(nativeApproval.id));
  await adapter.sendApproval({ chatId: 'oc_1', id: 'approval-card', taskId: 'task-1', request: nativeApproval });
  assert.equal(uuids[0], uuids[1]);
  const received: ApprovalAction[] = [];
  const errors: unknown[] = [];
  const restarted = new FeishuAdapter(options, { api: fakeApi(), socket: {
    start: async ({ eventDispatcher }) => {
      const handle = (value: unknown) => eventDispatcher.invoke({ schema: '2.0',
        header: { event_type: 'card.action.trigger' }, event: value }, { needCheck: false });
      for (const [value, decision] of [[first, '批准'], [second, '拒绝']] as const) {
        const response = approvalResponseSchema.parse(await handle(click(value)));
        assert.match(response.toast.content, /已接收.*等待执行器确认/);
        assert.ok(response.toast.content.includes(decision));
        assert.ok(response.card.data.elements.every(element => element.tag !== 'action'));
        const text = response.card.data.elements.flatMap(element => element.tag === 'div' ? [element.text.content] : []).join('\n');
        assert.ok(text.includes(decision));
        assert.match(text, /已接收.*等待执行器确认/);
        assert.match(text, /执行进度/);
        assert.doesNotMatch(JSON.stringify(response), /agent_loop_approval|git status|test-secret|已完成|已确认/);
      }
      await handle(click(first));
      assert.deepEqual(await handle(click(first, 'ou_wrong')), { toast: { type: 'warning', content: '此操作仅限任务所有者' } });
      for (const attempt of [
        { ...click(first), open_chat_id: 'oc_wrong' }, click(first, owner, 'oc_wrong'),
        click({ agent_loop_approval: first.agent_loop_approval.slice(0, -8) + 'AAAAAAAA' }),
        click({ decision: 'approve', requestId: nativeApproval.id }),
      ]) assert.deepEqual(await handle(attempt), approvalFailureResponse);
    }, close: () => {},
  } });
  await restarted.start(async () => assert.fail('An action cannot become chat input'), error => errors.push(error), async action => { received.push(action); });
  assert.equal(errors.length, 4);
  assert.deepEqual(received.map(action => action.decision), ['approve', 'reject', 'approve']);
  assert.deepEqual(received[0], { id: 'approval-card:approve', taskId: 'task-1', chatId: 'oc_1', senderId: owner,
    threadId: 'thread-1', turnId: 'turn-1', requestId: 'request-1', epoch: 'epoch-1', decision: 'approve' });
  assert.equal(received[2]?.id, received[0]?.id);
  for (const error of errors) {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(String(error), /agent_loop_approval|AAAAAAAA|test-secret|git status/);
  }
});

test('Feishu approval failures return a stable toast and safe diagnostics even when reporting throws', async t => {
  const { values } = await approvalCard(fakeApi());
  const value = values[0];
  assert.ok(value);
  for (const failure of ['duplicate', 'stale', 'persistence', 'diagnostics']) await t.test(failure, async () => {
    const errors: unknown[] = [];
    let actions = 0;
    const before = Date.now();
    const adapter = new FeishuAdapter(options, { api: fakeApi(), socket: {
      start: async ({ eventDispatcher }) => {
        const response = await eventDispatcher.invoke({ schema: '2.0',
          header: { event_type: 'card.action.trigger', event_id: `event-${failure}`, token: 'private-header-token' },
          event: click(value) }, { needCheck: false });
        assert.deepEqual(response, approvalFailureResponse);
      }, close: () => {},
    } });
    await adapter.start(async () => assert.fail('An action cannot become chat input'), error => {
      errors.push(error);
      if (failure === 'diagnostics') throw new Error('private-diagnostic-error');
    }, async () => { actions++; throw new Error(`${failure}: private-handler-error git status test-secret`); });
    assert.equal(actions, 1);
    assert.equal(errors.length, 1);
    const error = errors[0];
    assert.ok(error instanceof Error);
    assert.doesNotMatch(String(error), /private-|git status|test-secret|agent_loop_approval/);
    assert.ok(!String(error).includes(value.agent_loop_approval));
    const context = z.object({
      taskId: z.literal('task-1'), threadId: z.literal('thread-1'), turnId: z.literal('turn-1'),
      requestId: z.literal('request-1'), decision: z.literal('approve'), eventId: z.literal(`event-${failure}`),
      receivedAt: z.number(), durationMs: z.number().nonnegative(),
    }).parse(JSON.parse(error.message.slice(error.message.indexOf('{'))));
    assert.ok(context.receivedAt >= before && context.receivedAt <= Date.now());
  });
});

test('Feishu approval callbacks wait for durable receipt before returning success', async () => {
  const { values } = await approvalCard(fakeApi());
  const value = values[0];
  assert.ok(value);
  let enter = () => {}; let release = () => {};
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const receipt = new Promise<void>(resolve => { release = resolve; });
  const adapter = new FeishuAdapter(options, { api: fakeApi(), socket: {
    start: async ({ eventDispatcher }) => {
      let settled = false;
      const response = eventDispatcher.invoke({ schema: '2.0', header: { event_type: 'card.action.trigger' },
        event: click(value) }, { needCheck: false }).finally(() => { settled = true; });
      try {
        await entered;
        await new Promise<void>(resolve => setImmediate(resolve));
        assert.equal(settled, false);
      } finally { release(); }
      approvalResponseSchema.parse(await response);
    }, close: () => {},
  } });
  await adapter.start(async () => assert.fail('An action cannot become chat input'), error => { throw error; },
    async () => { enter(); await receipt; });
});

test('Feishu approval cards require native approvals and preserve uncertain delivery', async () => {
  const api = fakeApi();
  const adapter = new FeishuAdapter(options, { api });
  await assert.rejects(adapter.sendApproval({ chatId: 'oc_1', id: 'q', taskId: 'task', request: { ...nativeApproval, kind: 'question' } }), /Only native/);
  let sends = 0;
  api.message.create = async () => { sends++; throw new Error('connection lost'); };
  await assert.rejects(adapter.sendApproval({ chatId: 'oc_1', id: 'a', taskId: 'task', request: nativeApproval }), UncertainOperationError);
  assert.equal(sends, 1);
});

test('Feishu CardKit callback marks waiting for executor confirmation and does not prematurely close the card', async () => {
  const api = fakeApi();
  let createdCardPayload = '';
  const elementUpdates: Array<{ cardId: string; elementId: string; content: string; sequence: number }> = [];
  const deletedElements: Array<{ cardId: string; elementId: string; sequence: number }> = [];
  const cardkit: NonNullable<FeishuDependencies['cardkit']> = {
    card: {
      create: async input => {
        createdCardPayload = String(input?.data?.data ?? '');
        return { code: 0, data: { card_id: 'ck_card_1' } };
      },
      idConvert: async () => ({ code: 0, data: { card_id: 'ck_card_1' } }),
    },
    cardElement: {
      patch: async input => {
        const partial = JSON.parse(String(input?.data?.partial_element ?? '{}')) as { content?: string };
        elementUpdates.push({
          cardId: input?.path?.card_id ?? '',
          elementId: input?.path?.element_id ?? '',
          content: partial.content ?? '',
          sequence: input?.data?.sequence ?? -1,
        });
        return { code: 0, data: {} };
      },
      delete: async input => {
        deletedElements.push({
          cardId: input?.path?.card_id ?? '',
          elementId: input?.path?.element_id ?? '',
          sequence: input?.data?.sequence ?? -1,
        });
        return { code: 0, data: {} };
      },
    },
  };
  const sender = new FeishuAdapter(options, { api, cardkit, cardkitNative: true });
  await sender.sendApproval({ chatId: 'oc_1', id: 'approval-cardkit', taskId: 'task-1', request: nativeApproval });
  const parsed = JSON.parse(createdCardPayload) as {
    schema: string;
    body: {
      elements: Array<{
        tag: string;
        element_id?: string;
        columns?: Array<{
          elements: Array<{
            tag: string;
            behaviors?: Array<{ type: string; value: { agent_loop_approval: string } }>;
          }>;
        }>;
      }>;
    };
  };
  assert.equal(parsed.schema, '2.0');
  assert.ok(parsed.body.elements.every(el => el.tag !== 'action'), 'Schema 2.0 card must not use deprecated action tag');
  const actionColumns = parsed.body.elements.find(el => el.tag === 'column_set' && el.element_id === 'card_actions');
  const approveValue = actionColumns?.columns?.[0]?.elements?.[0]?.behaviors?.[0]?.value;
  assert.ok(approveValue);

  const received: ApprovalAction[] = [];
  let callbackResponse: unknown;
  const listener = new FeishuAdapter(options, {
    api,
    cardkit,
    cardkitNative: true,
    socket: {
      start: async ({ eventDispatcher }) => {
        callbackResponse = await eventDispatcher.invoke({
          schema: '2.0',
          header: { event_type: 'card.action.trigger' },
          event: click(approveValue),
        }, { needCheck: false });
      },
      close: () => {},
    },
  });
  await listener.start(async () => {}, error => { throw error; }, async action => { received.push(action); });
  assert.equal(received.length, 1);
  assert.equal(elementUpdates.length, 1);
  assert.equal(elementUpdates[0]?.elementId, 'card_status');
  assert.equal(elementUpdates[0]?.sequence, 1);
  assert.match(elementUpdates[0]?.content ?? '', /等待执行器确认/);
  assert.doesNotMatch(elementUpdates[0]?.content ?? '', /已确认|已关闭/);
  assert.equal(deletedElements.length, 0, 'callback must not remove action buttons before executor confirmation');
  const toastOnlySchema = z.strictObject({ toast: z.object({ type: z.literal('info'), content: z.string() }) });
  assert.match(toastOnlySchema.parse(callbackResponse).toast.content, /等待执行器确认/);

  await sender.updateCard({ cardId: 'ck_card_1', sequence: 2, uuid: 'u-close', content: '已批准', closed: true });
  assert.equal(deletedElements.length, 1);
  assert.equal(deletedElements[0]?.elementId, 'card_actions');
  assert.equal(deletedElements[0]?.sequence, 3);

  const conflictCardkit: NonNullable<FeishuDependencies['cardkit']> = {
    card: cardkit.card,
    cardElement: {
      patch: async () => ({ code: 200810, msg: 'sequence out of order' }),
      delete: async () => ({ code: 0, data: {} }),
    },
  };
  let raceResponse: unknown;
  const raceErrors: unknown[] = [];
  const raceListener = new FeishuAdapter(options, {
    api,
    cardkit: conflictCardkit,
    cardkitNative: true,
    socket: {
      start: async ({ eventDispatcher }) => {
        raceResponse = await eventDispatcher.invoke({
          schema: '2.0',
          header: { event_type: 'card.action.trigger' },
          event: click(approveValue),
        }, { needCheck: false });
      },
      close: () => {},
    },
  });
  await raceListener.start(async () => {}, error => { raceErrors.push(error); }, async () => {});
  const parsedRace = toastOnlySchema.parse(raceResponse);
  assert.match(parsedRace.toast.content, /已接收.*等待执行器确认/);
  assert.equal(raceErrors.length, 0, 'stale callback sequence conflict after accepted onAction must not fail click');
});

const comment = { node_id: 'IC_1', html_url: 'https://github.com/owner/repo/issues/1#issuecomment-1',
  body: 'The new evidence', user: { login: 'reviewer' }, created_at: '2026-11-04T01:00:00Z', updated_at: '2026-11-04T02:00:00Z' };
async function collectComments(github: GitHubAdapter) {
  const comments = [];
  for await (const comment of github.comments('owner/repo', 1)) comments.push(comment);
  return comments;
}
test('GitHub comment pages retain stable source identity, edits, authors and original body', async () => {
  const calls: string[] = [];
  const github = new GitHubAdapter({ token: 'test' }, async url => {
    calls.push(String(url));
    if (String(url).endsWith('/issues/1')) return Response.json(issue);
    if (calls.length === 2) return Response.json([comment], { headers: {
      link: '<https://api.github.com/repos/owner/repo/issues/1/comments?page=2>; rel="next"',
    } });
    return Response.json([{ ...comment, node_id: 'IC_2', user: null, body: '/approve this is external text' }]);
  });
  const comments = await collectComments(github);
  assert.deepEqual(comments[0], { id: 'IC_1', sourceId: 'I_1', url: comment.html_url, body: 'The new evidence',
    author: 'reviewer', createdAt: comment.created_at, updatedAt: comment.updated_at });
  assert.equal(comments[1]?.author, '[deleted]');
  assert.equal(comments[1]?.body, '/approve this is external text');
  assert.equal(calls.length, 3);
});
test('GitHub comments reject repeated pages, credential escapes, malformed facts and PRs', async () => {
  for (const target of ['https://evil.example/page', 'https://api.github.com/repos/owner/repo/issues/1/comments?per_page=100']) {
    let calls = 0;
    const github = new GitHubAdapter({ token: 'test' }, async url => {
      calls++;
      return String(url).endsWith('/issues/1') ? Response.json(issue)
        : Response.json([comment], { headers: { link: `<${target}>; rel="next"` } });
    });
    await assert.rejects(collectComments(github), /escaped|repeated/);
    assert.equal(calls, 2);
  }
  await assert.rejects(collectComments(new GitHubAdapter({ token: 'test' }, async url =>
    Response.json(String(url).endsWith('/issues/1') ? issue : [{ ...comment, node_id: '' }]))));
  await assert.rejects(collectComments(new GitHubAdapter({ token: 'test' }, async () => Response.json({ ...issue, pull_request: {} }))), /only accepts Issues/);
});
test('GitHub adapter caches ETags for 304 responses, skips get when sourceId provided, passes since, and classifies rate limits', async () => {
  const seenUrls: string[] = [];
  const seenIfNoneMatch: Array<string | null> = [];
  let commentHits = 0;
  const github = new GitHubAdapter({ token: 'test' }, async (url, options) => {
    const href = String(url);
    seenUrls.push(href);
    const inm = new Headers(options?.headers).get('If-None-Match');
    seenIfNoneMatch.push(inm);
    if (href.includes('/issues/1/comments')) {
      commentHits++;
      if (inm === 'W/"c-etag-1"') return new Response(null, { status: 304 });
      return new Response(JSON.stringify([comment]), { status: 200, headers: { etag: 'W/"c-etag-1"' } });
    }
    if (href.includes('since=')) {
      return Response.json([issue]);
    }
    return Response.json([]);
  });

  // 1) comments with sourceId skips /issues/1 GET and uses ETag 304 on repeat
  const first: unknown[] = [];
  for await (const item of github.comments('owner/repo', 1, { sourceId: 'I_1' })) first.push(item);
  const second: unknown[] = [];
  for await (const item of github.comments('owner/repo', 1, { sourceId: 'I_1' })) second.push(item);
  assert.equal(commentHits, 2);
  assert.equal(seenUrls.some(u => u.endsWith('/issues/1')), false);
  assert.equal(seenIfNoneMatch[0], null);
  assert.equal(seenIfNoneMatch[1], 'W/"c-etag-1"');
  assert.deepEqual(second, first);

  // 2) list with since uses sort=updated&since=...
  const listed: unknown[] = [];
  for await (const item of github.list(repository, { since: '2026-12-18T10:00:00.000Z' })) listed.push(item);
  assert.equal(listed.length, 1);
  assert.ok(seenUrls.at(-1)?.includes('sort=updated'));
  assert.ok(seenUrls.at(-1)?.includes('since=2026-12-18T10%3A00%3A00.000Z'));

  // 3) 403 with x-ratelimit-remaining: 0 throws GitHubRateLimitError
  const resetSec = Math.floor(Date.now() / 1000) + 180;
  const limited = new GitHubAdapter({ token: 'test' }, async () => new Response('{"message":"API rate limit exceeded"}', {
    status: 403,
    headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(resetSec) },
  }));
  await assert.rejects(
    async () => { for await (const _ of limited.list(repository)) { /* noop */ } },
    err => err instanceof GitHubRateLimitError && err.status === 403 && err.retryAtMs >= resetSec * 1000,
  );
});

test('Feishu collaborative parsing admits colleague text, post text+image, and standalone image while safely ignoring files and unsupported message types', async () => {
  const colleague = 'ou_colleague_1';
  const makeEvent = (messageType: string, contentObj: unknown, extra: { chatType?: 'group' | 'p2p'; senderType?: string; openId?: string; chatId?: string; messageId?: string } = {}) => ({
    sender: {
      sender_type: extra.senderType ?? 'user',
      sender_id: extra.openId === undefined ? { open_id: colleague } : (extra.openId ? { open_id: extra.openId } : {}),
    },
    message: {
      message_id: extra.messageId ?? `om_${messageType}`,
      chat_id: extra.chatId ?? 'oc_collab',
      chat_type: extra.chatType ?? 'group',
      create_time: '1770000001000',
      message_type: messageType,
      content: typeof contentObj === 'string' ? contentObj : JSON.stringify(contentObj),
    },
  });

  // Default 2-arg call keeps strict owner-only filtering.
  assert.equal(parseFeishuEvent(makeEvent('text', { text: 'PR #1398 please check' }), owner), null);
  // Private p2p from colleague is always rejected even with allowNonOwner.
  assert.equal(parseFeishuEvent(makeEvent('text', { text: 'dm' }, { chatType: 'p2p' }), owner, { allowNonOwner: true }), null);
  // Non-user sender or missing open_id is always rejected.
  assert.equal(parseFeishuEvent(makeEvent('text', { text: 'bot' }, { senderType: 'app' }), owner, { allowNonOwner: true }), null);
  assert.equal(parseFeishuEvent(makeEvent('text', { text: 'anon' }, { openId: '' }), owner, { allowNonOwner: true }), null);

  // Colleague text, image, and post (preserving text & img, dropping file & unknown nodes) are admitted with real senderId.
  const textMsg = parseFeishuEvent(makeEvent('text', { text: '请审批 PR #1398' }), owner, { allowNonOwner: true });
  assert.equal(textMsg?.senderId, colleague);
  assert.equal(textMsg?.text, '请审批 PR #1398');
  assert.deepEqual(textMsg?.attachments, []);

  const imgMsg = parseFeishuEvent(makeEvent('image', { image_key: 'img_collab_1' }), owner, { allowNonOwner: true });
  assert.equal(imgMsg?.senderId, colleague);
  assert.equal(imgMsg?.text, '');
  assert.deepEqual(imgMsg?.attachments, [{ key: 'img_collab_1', name: 'image', kind: 'image' }]);

  const postMsg = parseFeishuEvent(makeEvent('post', {
    zh_cn: {
      title: 'PR 截图',
      content: [
        [{ tag: 'text', text: '请看这张截图' }, { tag: 'img', image_key: 'img_post_1' }],
        [{ tag: 'file', file_key: 'file_blocked_1', file_name: 'payload.exe' }, { tag: 'media', file_key: 'vid_1' }],
      ],
    },
  }), owner, { allowNonOwner: true });
  assert.equal(postMsg?.senderId, colleague);
  assert.equal(postMsg?.text, 'PR 截图\n请看这张截图\n');
  assert.deepEqual(postMsg?.attachments, [{ key: 'img_post_1', name: 'image', kind: 'image' }]);

  // Post containing ONLY file attachment yields null instead of empty message or throwing.
  assert.equal(parseFeishuEvent(makeEvent('post', {
    content: [[{ tag: 'file', file_key: 'file_only_1', file_name: 'secret.zip' }]],
  }), owner, { allowNonOwner: true }), null);

  // Unsupported/blocked colleague message types and malformed JSON return null without throwing.
  for (const [msgType, body] of [
    ['file', { file_key: 'f1', file_name: 'a.txt' }],
    ['sticker', { file_key: 's1' }],
    ['audio', { file_key: 'a1' }],
    ['media', { file_key: 'm1' }],
    ['share_chat', { chat_id: 'oc_other' }],
    ['merge_forward', {}],
    ['interactive', { title: 'card' }],
    ['system', { template: 'joined' }],
    ['unknown_future_type', { foo: 'bar' }],
    ['text', '{broken json'],
  ] as const) {
    assert.equal(parseFeishuEvent(makeEvent(msgType, body), owner, { allowNonOwner: true }), null);
    const histItem = {
      message_id: `om_hist_${msgType}`,
      chat_id: 'oc_collab',
      create_time: '1770000001000',
      msg_type: msgType,
      sender: { id: colleague, id_type: 'open_id', sender_type: 'user' },
      body: { content: typeof body === 'string' ? body : JSON.stringify(body) },
    };
    assert.equal(parseFeishuHistory(histItem, owner, { allowNonOwner: true }), null);
  }

  // Adapter start() and history() enforce isCollaborativeChat per chatId and never poison backfill on sticker/file/merge_forward.
  const api = fakeApi();
  api.message.list = async input => {
    const chatId = input?.params?.container_id ?? 'oc_collab';
    return {
      code: 0,
      data: {
        has_more: false,
        items: [
          {
            message_id: 'om_h_sticker',
            chat_id: chatId,
            create_time: '1770000001000',
            msg_type: 'sticker',
            sender: { id: colleague, id_type: 'open_id', sender_type: 'user' },
            body: { content: JSON.stringify({ file_key: 'st_1' }) },
          },
          {
            message_id: 'om_h_file',
            chat_id: chatId,
            create_time: '1770000001500',
            msg_type: 'file',
            sender: { id: colleague, id_type: 'open_id', sender_type: 'user' },
            body: { content: JSON.stringify({ file_key: 'f_1', file_name: 'x.zip' }) },
          },
          {
            message_id: 'om_h_img',
            chat_id: chatId,
            create_time: '1770000002000',
            msg_type: 'image',
            sender: { id: colleague, id_type: 'open_id', sender_type: 'user' },
            body: { content: JSON.stringify({ image_key: 'img_hist_1' }) },
          },
          {
            message_id: 'om_h_text',
            chat_id: chatId,
            create_time: '1770000003000',
            msg_type: 'text',
            sender: { id: colleague, id_type: 'open_id', sender_type: 'user' },
            body: { content: JSON.stringify({ text: 'backfilled colleague text' }) },
          },
        ],
      },
    };
  };
  let dispatchMsg: ((raw: unknown) => Promise<unknown>) | undefined;
  let dispatchCard: ((raw: unknown) => Promise<unknown>) | undefined;
  const received: Array<{ id: string; senderId: string; chatId: string }> = [];
  const errors: unknown[] = [];
  const adapter = new FeishuAdapter(
    { ...options, isCollaborativeChat: chatId => chatId === 'oc_collab' },
    {
      api,
      socket: {
        start: async ({ eventDispatcher }) => {
          const msgHandler = eventDispatcher.handles.get('im.message.receive_v1');
          assert.ok(msgHandler);
          dispatchMsg = async input => msgHandler(input);
          dispatchCard = async input => eventDispatcher.invoke(
            { schema: '2.0', header: { event_type: 'card.action.trigger' }, event: input },
            { needCheck: false },
          );
        },
        close: () => {},
      },
    },
  );
  await adapter.start(
    async msg => { received.push({ id: msg.id, senderId: msg.senderId, chatId: msg.chatId }); },
    error => { errors.push(error); },
  );
  assert.ok(dispatchMsg && dispatchCard);

  // Collaborative chat accepts colleague text/image, ignores sticker/file without errors.
  await dispatchMsg(makeEvent('sticker', { file_key: 'st_live' }, { chatId: 'oc_collab', messageId: 'om_live_sticker' }));
  await dispatchMsg(makeEvent('file', { file_key: 'f_live', file_name: 'a.bin' }, { chatId: 'oc_collab', messageId: 'om_live_file' }));
  await dispatchMsg(makeEvent('text', { text: 'hello from collab' }, { chatId: 'oc_collab', messageId: 'om_live_text' }));
  // Non-collaborative chat drops colleague text.
  await dispatchMsg(makeEvent('text', { text: 'hello from private' }, { chatId: 'oc_other', messageId: 'om_other_text' }));
  assert.deepEqual(received, [{ id: 'om_live_text', senderId: colleague, chatId: 'oc_collab' }]);
  assert.deepEqual(errors, []);

  // History backfill recovers colleague image+text for oc_collab, skips sticker/file, and yields empty for oc_other.
  const collabHistory = await adapter.history({ chatId: 'oc_collab', since: 1770000000000 });
  assert.deepEqual(collabHistory.map(item => [item.id, item.senderId, item.attachments.length]), [
    ['om_h_img', colleague, 1],
    ['om_h_text', colleague, 0],
  ]);
  const otherHistory = await adapter.history({ chatId: 'oc_other', since: 1770000000000 });
  assert.deepEqual(otherHistory, []);

  // Approval & decision card callbacks remain strictly owner-only even when isCollaborativeChat returns true.
  assert.deepEqual(
    await dispatchCard({
      operator: { open_id: colleague },
      context: { open_chat_id: 'oc_collab' },
      action: { value: { agent_loop_approval: 'opaque' } },
    }),
    { toast: { type: 'warning', content: '此操作仅限任务所有者' } },
  );
  assert.deepEqual(
    await dispatchCard({
      operator: { open_id: colleague },
      context: { open_chat_id: 'oc_collab' },
      action: { value: { agent_loop_decision: 'opaque' } },
    }),
    { toast: { type: 'warning', content: '此操作仅限项目所有者' } },
  );
});
