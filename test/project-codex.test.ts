import { testExecution } from './test-config.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { CodexAppServer } from './helpers/codex.js';
import { configSchema } from '../src/config.js';
import { UncertainOperationError } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import type { ProjectRequest } from '../src/ports.js';
import {
  coordinatorHostToolNames,
  coordinatorToolCallSchema,
  projectToolCallSchema,
  workerHostToolNames,
  workerToolCallSchema,
  type ProjectRole,
} from '../src/tools.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { FeishuFake, GitHubFake } from './fakes.js';

const fixture = String.raw`
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const settings = JSON.parse(fs.readFileSync(process.argv[1], 'utf8'));
const logFile = process.argv[2];
const stateFile = logFile + '.state';
const threads = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : {};
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
const persist = () => fs.writeFileSync(stateFile, JSON.stringify(threads));
let current;
let replies = 0;
const complete = () => {
  current.status = { type: 'idle' };
  current.turns.at(-1).status = 'completed';
  persist();
  send({ method: 'turn/completed', params: { threadId: current.id, turn: current.turns.at(-1) } });
};
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify(message) + '\n');
  if (!message.method) {
    const expected = settings.expectedRepliesByThread?.[current?.id] ?? settings.expectedReplies ?? 1;
    if (++replies === expected) complete();
    return;
  }
  const p = message.params;
  let result;
  switch (message.method) {
    case 'initialize': result = { userAgent: 'project-fixture' }; break;
    case 'initialized': return;
    case 'thread/start': {
      const id = 'thread-' + (Object.keys(threads).length + 1);
      current = { id, status: { type: 'idle' }, turns: [] };
      threads[id] = current;
      persist();
      result = { thread: current }; break;
    }
    case 'thread/resume':
      if (p.dynamicTools !== undefined) throw new Error('Resume must not retrofit tools');
      current = threads[p.threadId];
      if (!current) throw new Error('Unknown fixture thread');
      if (current.turns.at(-1)?.status === 'inProgress') {
        current.turns.at(-1).status = 'interrupted';
        current.status = { type: 'idle' };
      }
      persist();
      result = { thread: current }; break;
    case 'thread/read': {
      const thread = threads[p.threadId];
      result = { thread: { ...thread, turns: p.includeTurns ? thread.turns : [] } }; break;
    }
    case 'turn/start': {
      current = threads[p.threadId];
      replies = 0;
      const turn = { id: 'turn-' + (current.turns.length + 1), status: settings.completed ? 'completed' : 'inProgress', items: [
        { id: p.clientUserMessageId, type: 'userMessage', clientId: p.clientUserMessageId, content: p.input },
      ] };
      current.turns.push(turn);
      current.status = { type: settings.completed ? 'idle' : 'active' };
      persist();
      const plannedCalls = settings.callsByThread?.[current.id] ?? settings.calls ?? [];
      if (!settings.callsBeforeResponse) send({ id: message.id, result: { turn } });
      for (const [index, call] of plannedCalls.entries()) {
        const request = { id: call.rpcId ?? (current.id + '-wire-' + index), method: 'item/tool/call', params: {
          threadId: current.id, turnId: turn.id, callId: 'call-' + index,
          tool: 'project_board', arguments: { view: 'my_task' }, ...call,
        } };
        send(request);
        if (settings.duplicate) send(request);
      }
      if (settings.callsBeforeResponse) send({ id: message.id, result: { turn } });
      return;
    }
    case 'turn/steer':
      if (p.clientUserMessageId === 'crash') process.exit(23);
      result = { turnId: p.expectedTurnId }; break;
    case 'turn/interrupt':
      current = threads[p.threadId];
      current.turns.at(-1).status = 'interrupted';
      current.status = { type: 'idle' };
      persist();
      result = {}; break;
    default: throw new Error('Unexpected project fixture method ' + message.method);
  }
  send({ id: message.id, result });
});
`;

const rowSchema = z.object({ id: z.union([z.string(), z.number()]).optional(), method: z.string().optional(), params: z.unknown().optional(), result: z.unknown().optional() });
const toolResultSchema = z.object({ success: z.boolean(), contentItems: z.array(z.object({ type: z.literal('inputText'), text: z.string() })) });
const toolsSchema = z.object({ dynamicTools: z.array(z.object({ name: z.string(), type: z.literal('function'), inputSchema: z.record(z.string(), z.unknown()) })) });

function signal() {
  let resolve = () => {};
  const promise = new Promise<void>(settle => { resolve = settle; });
  return { promise, resolve };
}

async function adapter(t: TestContext, settings: object = {}) {
  const root = await mkdtemp('/tmp/agent-loop-project-codex-');
  const logFile = join(root, 'requests.jsonl');
  const settingsFile = join(root, 'settings.json');
  await writeFile(settingsFile, JSON.stringify(settings));
  const server = new CodexAppServer({ command: [process.execPath, '-e', fixture, settingsFile, logFile], approvalPolicy: 'never', sandbox: 'read-only', requestTimeoutMs: 2000 });
  t.after(async () => { await server.close(); await rm(root, { recursive: true, force: true }); });
  const records = async () => (await readFile(logFile, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => rowSchema.parse(JSON.parse(line)));
  const results = async (count = 1) => {
    for (let attempt = 0; attempt < 100; attempt++) {
      const replies = (await records()).filter(row => !row.method).map(row => toolResultSchema.parse(row.result));
      if (replies.length >= count) return replies;
      await delay(10);
    }
    throw new Error('Project fixture did not receive the expected tool replies');
  };
  const create = (role?: ProjectRole) => server.createThread({ cwd: root, instructions: 'Use poteto-mode for the assigned work.', ...(role ? { role } : {}) });
  const start = async (existingThreadId?: string, role?: ProjectRole) => {
    const threadId = existingThreadId ?? await create(role);
    const turnId = await server.startTurn({ threadId, input: [{ kind: 'text', text: 'Project coordination' }], deliveryId: 'delivery' });
    return { threadId, turnId };
  };
  return { server, root, records, results, create, start };
}

test('project tools register only on new formal threads after a handler is installed', async t => {
  const f = await adapter(t);
  const original = await f.create();
  await f.create('worker');
  f.server.setProjectHandler(async () => ({ ok: true }));
  await f.server.inspect(original, 'Updated coordinator instructions');
  await f.create('coordinator');
  await f.create();
  await f.create('worker');
  const rows = await f.records();
  const registrations = rows.filter(row => row.method === 'thread/start').map(row => toolsSchema.parse(row.params));
  assert.deepEqual(registrations.map(row => row.dynamicTools.map(tool => tool.name)), [
    [],
    [],
    [...coordinatorHostToolNames],
    [...workerHostToolNames],
    [...workerHostToolNames],
  ]);
  const resumed = rows.find(row => row.method === 'thread/resume');
  assert.ok(resumed);
  assert.equal(z.object({ dynamicTools: z.unknown().optional() }).parse(resumed.params).dynamicTools, undefined);
});

const schemaBranchSchema = z.object({
  properties: z.object({ action: z.object({ const: z.string().optional(), enum: z.array(z.string()).optional() }) }).passthrough(),
  required: z.array(z.string()).optional(),
}).passthrough();

function actionBranches(inputSchema: Record<string, unknown>) {
  const raw = inputSchema.oneOf ?? inputSchema.anyOf;
  const branches = z.array(schemaBranchSchema).parse(raw);
  return branches.map(branch => {
    const name = branch.properties.action.const ?? branch.properties.action.enum?.[0];
    assert.ok(name, 'Expected action literal in tool schema branch');
    return { name, branch };
  });
}

test('coordinator and worker threads receive distinct role-scoped dynamic tool schemas with smaller worker payloads', async t => {
  const f = await adapter(t);
  f.server.setProjectHandler(async () => null);
  await f.create();
  await f.create('coordinator');
  await f.create('worker');
  const starts = (await f.records()).filter(row => row.method === 'thread/start').map(row => toolsSchema.parse(row.params).dynamicTools);
  assert.equal(starts.length, 3);
  const [defaultTools, coordinatorTools, workerTools] = starts;
  assert.ok(defaultTools && coordinatorTools && workerTools);
  assert.deepEqual(defaultTools, workerTools);

  assert.deepEqual(coordinatorTools.map(tool => tool.name), [...coordinatorHostToolNames]);
  assert.deepEqual(workerTools.map(tool => tool.name), [...workerHostToolNames]);
  assert.equal(coordinatorTools.length, 8);
  assert.equal(workerTools.length, 3);

  type RegisteredTool = { name: string; type: 'function'; inputSchema: Record<string, unknown> };
  for (const option of coordinatorToolCallSchema.options) {
    const toolName = option.shape.tool.value;
    const registered: RegisteredTool | undefined = coordinatorTools.find(tool => tool.name === toolName);
    assert.ok(registered, `Missing coordinator tool ${toolName}`);
    const { $schema: _ignored, ...expectedSchema } = z.toJSONSchema(option.shape.arguments, { io: 'input' });
    assert.deepEqual(registered.inputSchema, expectedSchema);
  }
  for (const option of workerToolCallSchema.options) {
    const toolName = option.shape.tool.value;
    const registered: RegisteredTool | undefined = workerTools.find(tool => tool.name === toolName);
    assert.ok(registered, `Missing worker tool ${toolName}`);
    const { $schema: _ignored, ...expectedSchema } = z.toJSONSchema(option.shape.arguments, { io: 'input' });
    assert.deepEqual(registered.inputSchema, expectedSchema);
  }

  const manageWorkerTool = coordinatorTools.find(tool => tool.name === 'manage_worker');
  assert.ok(manageWorkerTool);
  assert.deepEqual(actionBranches(manageWorkerTool.inputSchema).map(item => item.name).sort(), ['dispatch', 'finish', 'reopen', 'update_queued']);
  const dispatchBranch = actionBranches(manageWorkerTool.inputSchema).find(item => item.name === 'dispatch')?.branch;
  const dispatchProps = dispatchBranch?.properties as Record<string, { description?: string }> | undefined;
  assert.ok(dispatchProps?.prompt?.description && dispatchProps?.execution?.description && dispatchProps?.title?.description);

  const manageBusinessTaskTool = coordinatorTools.find(tool => tool.name === 'manage_business_task');
  assert.ok(manageBusinessTaskTool);
  assert.deepEqual(actionBranches(manageBusinessTaskTool.inputSchema).map(item => item.name).sort(), ['close', 'create', 'reopen', 'update']);

  const coordSendAgent = coordinatorTools.find(tool => tool.name === 'send_agent_message');
  const sendAgentProps = (coordSendAgent?.inputSchema as { properties?: Record<string, { description?: string }> })?.properties;
  assert.ok(sendAgentProps?.requestId?.description && sendAgentProps?.taskId?.description && sendAgentProps?.text?.description);

  const workerSerialized = JSON.stringify(workerTools);
  const coordinatorSerialized = JSON.stringify(coordinatorTools);
  for (const coordinatorOnly of ['send_group_message', 'manage_business_task', 'manage_worker', 'manage_decision', 'manage_project_rule']) {
    assert.equal(workerSerialized.includes(`"${coordinatorOnly}"`), false, `Worker schema leaked coordinator tool ${coordinatorOnly}`);
  }
  for (const retired of [
    'project_action', 'open_group', 'ensure_workspace', 'release_workspace', 'rotate', 'control', 'list_reminders',
    'claim_intake', 'unassigned_intakes', 'allocate_artifacts', 'register_artifact', 'cleanup_artifacts',
    'create_business_task', 'assign_business_task', 'set_business_task_lifecycle', 'complete_task',
    'plan_group_cleanup', 'confirm_group_cleanup', 'apply_group_cleanup',
  ]) {
    assert.equal(coordinatorSerialized.includes(`"${retired}"`), false, `Coordinator schema retained retired ${retired}`);
    assert.equal(workerSerialized.includes(`"${retired}"`), false, `Worker schema retained retired ${retired}`);
  }
  assert.ok(workerSerialized.length < coordinatorSerialized.length * 0.4,
    `Expected worker dynamicTools payload (${workerSerialized.length}B) to be much smaller than coordinator (${coordinatorSerialized.length}B)`);
});

test('worker thread operates without a Feishu group and rejects project_action, send_group_message, manage_project_rule, record, and coordinator-only tools', async t => {
  const f = await adapter(t, {
    callsByThread: {
      'thread-1': [
        {
          rpcId: 'coord-dispatch',
          tool: 'manage_worker',
          arguments: {
            action: 'dispatch',
            requestId: 'spawn-worker',
            title: 'Handle worker task',
            prompt: 'Handle worker task.',
            execution: testExecution.worker,
            newTask: { title: 'Handle worker task' },
          },
        },
      ],
      'thread-2': [
        { rpcId: 'worker-board', tool: 'project_board', arguments: { view: 'my_task' } },
        { rpcId: 'worker-legacy-action', tool: 'project_action', arguments: { action: 'status' } },
        { rpcId: 'worker-group-msg', tool: 'send_group_message', arguments: { requestId: 'forbid-group-msg', text: 'Should not post' } },
        { rpcId: 'worker-dispatch', tool: 'manage_worker', arguments: { action: 'dispatch', requestId: 'forbid-dispatch', title: 'Nested', prompt: 'Nested worker', execution: testExecution.worker, newTask: { title: 'Nested' } } },
        { rpcId: 'worker-business-task', tool: 'manage_business_task', arguments: { action: 'create', requestId: 'forbid-bt', title: 'Forbidden' } },
        { rpcId: 'worker-decision', tool: 'manage_decision', arguments: { action: 'request', requestId: 'forbid-dec', title: 'Choice', summary: 'Choose.', options: [{ id: 'a', label: 'A' }] } },
        { rpcId: 'worker-rule', tool: 'manage_project_rule', arguments: { action: 'upsert', requestId: 'forbid-rule', key: 'k', kind: 'rule', scope: { kind: 'project' }, text: 'Forbidden' } },
        { rpcId: 'worker-record', tool: 'record', arguments: { requestId: 'forbid-record', key: 'k', text: 'Forbidden' } },
      ],
    },
    expectedRepliesByThread: { 'thread-1': 1, 'thread-2': 8 },
  });
  const directory = await realpath(f.root);
  const dataDir = join(directory, 'runtime-data');
  const config = configSchema.parse({
    execution: testExecution,
    dataDir,
    feishu: { userOpenId: 'owner' },
    projects: [{ id: 'app', name: 'Application', directory, repositories: [] }],
  });
  const feishu = new FeishuFake();
  const loop = new ControlPlaneRuntime(config, {
    codex: f.server,
    feishu,
    github: new GitHubFake(),
  }, new ControlPlaneStore(dataDir));
  t.after(() => loop.close());

  await loop.projects.ensure();
  await loop.tick();
  await f.results(1);
  await loop.tick();
  await f.results(9);

  const wire = await f.records();
  const starts = wire.filter(row => row.method === 'thread/start').map(row => toolsSchema.parse(row.params).dynamicTools);
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[0]?.map(tool => tool.name), [...coordinatorHostToolNames]);
  assert.deepEqual(starts[1]?.map(tool => tool.name), [...workerHostToolNames]);

  const project = loop.store.projects.project('app');
  assert.ok(project);
  assert.equal(project.members.length, 2);
  const workerMember = project.members.find(member => member.role === 'worker');
  assert.ok(workerMember);
  const workerTask = loop.store.actors.task(workerMember.taskId);
  assert.equal(workerTask.chatId, null);
  assert.equal(feishu.groups.size, 1);

  const replyFor = (rpcId: string) => {
    const row = wire.find(entry => !entry.method && entry.id === rpcId);
    assert.ok(row, `Missing tool response for ${rpcId}`);
    return toolResultSchema.parse(row.result);
  };

  assert.equal(replyFor('worker-board').success, true);

  for (const forbiddenId of [
    'worker-legacy-action',
    'worker-group-msg',
    'worker-dispatch',
    'worker-business-task',
    'worker-decision',
    'worker-rule',
    'worker-record',
  ]) {
    const rejected = replyFor(forbiddenId);
    assert.equal(rejected.success, false, `Expected ${forbiddenId} to be rejected for worker`);
  }
  assert.equal(loop.store.projects.project('app')?.members.length, 2);
  assert.equal(loop.store.actors.readCompletion(workerMember.taskId).lifecycle.kind, 'active');
});

test('project role model remains attached when guidance updates resume its Thread', async t => {
  const f = await adapter(t);
  const threadId = await f.server.createThread({ cwd: f.root, instructions: 'Worker scope', model: 'configured-worker' });
  await f.server.inspect(threadId, 'Updated worker scope');
  const rows = await f.records();
  const configured = rows.filter(row => row.method === 'thread/start' || row.method === 'thread/resume');
  assert.equal(configured.length, 2);
  for (const row of configured) assert.equal(z.object({ model: z.string() }).parse(row.params).model, 'configured-worker');
});

test('role reasoning is sent on Thread creation, resume and every new Turn', async t => {
  const f = await adapter(t, { completed: true });
  const threadId = await f.server.createThread({ cwd: f.root, instructions: 'Coordinator scope', model: 'gpt-6-astra', reasoningEffort: 'high' });
  await f.server.inspect(threadId, 'Updated coordinator scope');
  await f.server.startTurn({ threadId, input: [{ kind: 'text', text: 'First turn' }], deliveryId: 'first' });
  await f.server.startTurn({ threadId, input: [{ kind: 'text', text: 'Second turn' }], deliveryId: 'second' });
  const rows = await f.records();
  for (const row of rows.filter(row => row.method === 'thread/start' || row.method === 'thread/resume')) {
    assert.equal(z.object({ config: z.object({ model_reasoning_effort: z.string() }) }).parse(row.params).config.model_reasoning_effort, 'high');
  }
  const turns = rows.filter(row => row.method === 'turn/start'); assert.equal(turns.length, 2);
  for (const row of turns) assert.equal(z.object({ effort: z.string() }).parse(row.params).effort, 'high');
});

const coordinatorValidCalls = [
  { tool: 'project_board', arguments: { view: 'active' } },
  ...(['triage_issues', 'archived', 'issues', 'comments', 'messages', 'rules'] as const).map(view => ({ tool: 'project_board', arguments: { view, offset: 2, limit: 10 } })),
  { tool: 'project_board', arguments: { view: 'task_detail', businessTaskId: 'bt-1' } },
  { tool: 'manage_reminder', arguments: { action: 'schedule', requestId: 'rem-1', dueAt: 1_700_000_000_000, text: 'Follow up on review.' } },
  { tool: 'manage_reminder', arguments: { action: 'cancel', requestId: 'rem-cancel', reminderId: 'reminder-1' } },
  { tool: 'manage_business_task', arguments: { action: 'create', requestId: 'bt-create', title: 'Investigate issue' } },
  { tool: 'manage_business_task', arguments: { action: 'update', requestId: 'bt-update', businessTaskId: 'bt-1', status: 'waiting', waitingCategory: 'external', waitingSummary: 'Waiting for CI' } },
  { tool: 'manage_business_task', arguments: { action: 'close', requestId: 'bt-close', businessTaskId: 'bt-1', outcome: 'delivered', summary: 'Shipped.' } },
  { tool: 'manage_business_task', arguments: { action: 'reopen', requestId: 'bt-reopen', businessTaskId: 'bt-1', summary: 'Regression found.' } },
  { tool: 'manage_worker', arguments: { action: 'dispatch', requestId: 'dispatch-default', title: 'Investigate', prompt: 'Investigate within the assigned scope.', execution: testExecution.worker, newTask: { title: 'Investigate' } } },
  { tool: 'manage_worker', arguments: { action: 'dispatch', requestId: 'dispatch-worker', title: 'Verify fix', prompt: 'Verify the fixed artifact.', execution: testExecution.worker, businessTaskId: 'bt-1' } },
  { tool: 'manage_worker', arguments: { action: 'finish', requestId: 'finish-1', workerTaskId: 'task-1', outcome: 'delivered', summary: 'Completed.', deliverables: [{ kind: 'commit', label: 'commit:abc', ref: 'commit:abc' }] } },
  { tool: 'manage_worker', arguments: { action: 'reopen', requestId: 'reopen-1', workerTaskId: 'task-1', reason: 'Need follow-up verification.' } },
  { tool: 'manage_decision', arguments: { action: 'request', requestId: 'dec-req-1', title: 'Choose storage', summary: 'Compare SQLite vs file.', options: [{ id: 'sqlite', label: 'SQLite', recommended: true }, { id: 'file', label: 'JSON file' }] } },
  { tool: 'manage_decision', arguments: { action: 'resolve', requestId: 'dec-res-1', decisionId: 'decision:0123456789abcdef01234567', outcome: 'resolved', selectedOptionId: 'sqlite', note: 'User confirmed SQLite.' } },
  { tool: 'manage_project_rule', arguments: { action: 'upsert', requestId: 'rule-1', key: 'decision', kind: 'rule', scope: { kind: 'project' }, text: 'Confirmed scope' } },
  { tool: 'manage_project_rule', arguments: { action: 'archive', requestId: 'rule-2', key: 'decision', scope: { kind: 'project' }, reason: 'Superseded' } },
] as const;

test('every coordinator project tool call reaches only its handler with validated caller scope and returns its result', async t => {
  const f = await adapter(t, { calls: coordinatorValidCalls.map(call => ({ tool: call.tool, arguments: call.arguments })), expectedReplies: coordinatorValidCalls.length });
  const requests: ProjectRequest[] = [];
  f.server.setProjectHandler(async request => {
    requests.push(request);
    assert.equal((await f.server.inspect(request.threadId)).status, 'running');
    const action = 'action' in request.call.arguments ? request.call.arguments.action : null;
    return { accepted: action ? `${request.call.tool}:${action}` : request.call.tool, callId: request.callId };
  });
  const active = await f.start(undefined, 'coordinator');
  const replies = await f.results(coordinatorValidCalls.length);
  assert.deepEqual(
    requests,
    coordinatorValidCalls.map((call, index) => ({
      ...active,
      connectionEpoch: requests[0]?.connectionEpoch,
      callId: 'call-' + index,
      call: coordinatorToolCallSchema.parse(call),
    })),
  );
  assert.ok(replies.every(reply => reply.success));
  assert.deepEqual(
    replies.map(reply => JSON.parse(reply.contentItems[0]?.text ?? 'null')),
    coordinatorValidCalls.map((call, index) => {
      const action = 'action' in call.arguments ? call.arguments.action : null;
      return { accepted: action ? `${call.tool}:${action}` : call.tool, callId: 'call-' + index };
    }),
  );
});

test('codex adapter ingress rejects project_action for both roles and coordinator-only tools for worker before reaching handler', async t => {
  const f = await adapter(t, {
    callsByThread: {
      'thread-1': [
        { rpcId: 'coord-board', tool: 'project_board', arguments: { view: 'active' } },
        { rpcId: 'coord-legacy', tool: 'project_action', arguments: { action: 'status' } },
      ],
      'thread-2': [
        { rpcId: 'worker-board', tool: 'project_board', arguments: { view: 'my_task' } },
        { rpcId: 'worker-legacy', tool: 'project_action', arguments: { action: 'status' } },
        { rpcId: 'worker-group-msg', tool: 'send_group_message', arguments: { requestId: 'forbid-gm', text: 'Worker group post' } },
        { rpcId: 'worker-dispatch', tool: 'manage_worker', arguments: { action: 'dispatch', execution: testExecution.worker, requestId: 'forbid-d', title: 'Nope', prompt: 'Nope', newTask: { title: 'Nope' } } },
        { rpcId: 'worker-rule', tool: 'manage_project_rule', arguments: { action: 'upsert', requestId: 'forbid-r', key: 'k', kind: 'rule', scope: { kind: 'project' }, text: 'Nope' } },
      ],
    },
    expectedRepliesByThread: { 'thread-1': 2, 'thread-2': 5 },
  });
  const handled: ProjectRequest[] = [];
  f.server.setProjectHandler(async request => { handled.push(request); return { accepted: true }; });
  await f.start(undefined, 'coordinator');
  await f.results(2);
  await f.start(undefined, 'worker');
  await f.results(7);
  const rows = await f.records();
  const replyFor = (id: string) => toolResultSchema.parse(rows.find(row => row.id === id && !row.method)?.result);
  assert.equal(replyFor('coord-board').success, true);
  assert.equal(replyFor('coord-legacy').success, false);
  assert.equal(replyFor('worker-board').success, true);
  assert.equal(replyFor('worker-legacy').success, false);
  assert.equal(replyFor('worker-group-msg').success, false);
  assert.equal(replyFor('worker-dispatch').success, false);
  assert.equal(replyFor('worker-rule').success, false);
  assert.equal(handled.length, 2, 'adapter ingress must reject disallowed tools/actions before invoking projectHandler');
});

const invalidCalls = [
  { name: 'unknown thread', call: { threadId: 'unknown-thread' }, error: /unknown thread/ },
  { name: 'stale turn', call: { turnId: 'previous-turn', arguments: { view: 'active' } }, error: /inactive turn/ },
  { name: 'namespaced project tool', call: { namespace: 'invented' }, error: /Unsupported dynamic tool/ },
  { name: 'unknown tool', call: { tool: 'invented' }, error: /Unsupported dynamic tool/ },
  { name: 'legacy project_action tool', call: { tool: 'project_action', arguments: { action: 'status' } }, error: /Unsupported dynamic tool/ },
  { name: 'project identity spoofing', call: { tool: 'project_board', arguments: { view: 'active', projectId: 'other-project' } } },
  { name: 'caller identity spoofing', call: { tool: 'project_board', arguments: { view: 'active', taskId: 'another-caller' } } },
  { name: 'unknown board view', call: { tool: 'project_board', arguments: { view: 'secrets' } } },
  { name: 'task_detail without businessTaskId', call: { tool: 'project_board', arguments: { view: 'task_detail' } } },
  { name: 'negative board offset', call: { tool: 'project_board', arguments: { view: 'active', offset: -1 } } },
  { name: 'fractional board offset', call: { tool: 'project_board', arguments: { view: 'active', offset: 0.5 } } },
  { name: 'zero board limit', call: { tool: 'project_board', arguments: { view: 'active', limit: 0 } } },
  { name: 'oversized board page', call: { tool: 'project_board', arguments: { view: 'active', limit: 101 } } },
  { name: 'missing request ID', call: { tool: 'manage_worker', arguments: { action: 'dispatch', title: 'Work', execution: testExecution.worker, prompt: 'Work', newTask: { title: 'Work' } } } },
  { name: 'empty dispatch prompt', call: { tool: 'manage_worker', arguments: { action: 'dispatch', title: 'Work', execution: testExecution.worker, requestId: 'request', prompt: '', newTask: { title: 'Work' } } } },
  { name: 'blank dispatch prompt', call: { tool: 'manage_worker', arguments: { action: 'dispatch', title: 'Work', execution: testExecution.worker, requestId: 'request', prompt: ' \n\t', newTask: { title: 'Work' } } } },
  { name: 'blank request ID', call: { tool: 'manage_worker', arguments: { action: 'dispatch', title: 'Work', execution: testExecution.worker, requestId: '  ', prompt: 'Work', newTask: { title: 'Work' } } } },
  { name: 'control character in request ID', call: { tool: 'manage_worker', arguments: { action: 'dispatch', title: 'Work', execution: testExecution.worker, requestId: 'request\u0000', prompt: 'Work', newTask: { title: 'Work' } } } },
  { name: 'dispatch missing both businessTaskId and newTask', call: { tool: 'manage_worker', arguments: { action: 'dispatch', title: 'Work', execution: testExecution.worker, requestId: 'request', prompt: 'Work' } } },
  { name: 'waiting business task without waitingCategory and waitingSummary', call: { tool: 'manage_business_task', arguments: { action: 'create', requestId: 'bt-wait', title: 'Wait', status: 'waiting' } } },
  { name: 'waiting business task with only statusNote', call: { tool: 'manage_business_task', arguments: { action: 'create', requestId: 'bt-wait-legacy', title: 'Wait', status: 'waiting', statusNote: 'Only note' } } },
  { name: 'waiting business task with oversized waitingSummary', call: { tool: 'manage_business_task', arguments: { action: 'create', requestId: 'bt-wait-long', title: 'Wait', status: 'waiting', waitingCategory: 'resource', waitingSummary: '等'.repeat(81) } } },
  { name: 'oversized request ID', call: { tool: 'send_agent_message', arguments: { requestId: 'x'.repeat(10001), taskId: 'task', text: 'text' } } },
  { name: 'oversized agent message text', call: { tool: 'send_agent_message', arguments: { requestId: 'request', taskId: 'task', text: 'x'.repeat(1_501) } } },
];

for (const invalid of invalidCalls) test(`project tool rejects ${invalid.name} before invoking a handler`, async t => {
  const f = await adapter(t, { calls: [invalid.call] });
  let calls = 0;
  f.server.setProjectHandler(async () => { calls++; return null; });
  await f.start(undefined, 'coordinator');
  if (invalid.name === 'unknown thread') {
    await delay(50);
    assert.equal((await f.records()).filter(row => !row.method).length, 0);
    assert.equal(calls, 0);
    return;
  }
  const reply = (await f.results())[0];
  assert.ok(reply);
  assert.equal(reply.success, false);
  if (invalid.error) assert.match(reply.contentItems[0]?.text ?? '', invalid.error);
  assert.equal(calls, 0);
});

test('project tool rejects a completed turn before invoking a handler', async t => {
  const f = await adapter(t, { completed: true, calls: [{}] });
  let calls = 0;
  f.server.setProjectHandler(async () => { calls++; return null; });
  await f.start();
  assert.equal((await f.results())[0]?.success, false);
  assert.equal(calls, 0);
});

test('an unsolicited project call fails when project coordination is unavailable', async t => {
  const f = await adapter(t, { calls: [{}] });
  await f.start();
  const reply = (await f.results())[0];
  assert.ok(reply);
  assert.equal(reply.success, false);
  assert.match(reply.contentItems[0]?.text ?? '', /coordination is unavailable/);
});

test('retired ensure_workspace dynamic tool calls are rejected when project coordination is enabled', async t => {
  const f = await adapter(t, { calls: [{ tool: 'ensure_workspace', arguments: { repository: 'example/one' } }] });
  let calls = 0;
  f.server.setProjectHandler(async () => { calls++; return null; });
  await f.start();
  const reply = (await f.results())[0];
  assert.ok(reply);
  assert.equal(reply.success, false);
  assert.match(reply.contentItems[0]?.text ?? '', /Unsupported dynamic tool ensure_workspace/);
  assert.equal(calls, 0);
});

test('a project handler rejection becomes a failed tool result without breaking the transport', async t => {
  const f = await adapter(t, { calls: [{}] });
  f.server.setProjectHandler(async () => { throw new Error('Caller does not belong to this project'); });
  const active = await f.start();
  const reply = (await f.results())[0];
  assert.ok(reply);
  assert.equal(reply.success, false);
  assert.match(reply.contentItems[0]?.text ?? '', /does not belong/);
  assert.equal((await f.server.inspect(active.threadId)).status, 'completed');
});

test('duplicate native RPC requests invoke the project handler once', async t => {
  const f = await adapter(t, { calls: [{}], duplicate: true });
  let calls = 0;
  f.server.setProjectHandler(async () => { calls++; return { ok: true }; });
  await f.start();
  assert.equal((await f.results()).length, 1);
  assert.equal(calls, 1);
});

test('project tool bounds accept the largest valid identifiers, text, and board page', async t => {
  const calls = [
    {
      tool: 'manage_worker' as const,
      arguments: {
        action: 'dispatch' as const,
        title: 't'.repeat(120),
        execution: testExecution.worker,
        requestId: 'r'.repeat(512),
        prompt: 'p'.repeat(131_072),
        newTask: { title: 't'.repeat(200) },
      },
    },
    {
      tool: 'project_board' as const,
      arguments: { view: 'rules' as const, offset: Number.MAX_SAFE_INTEGER, limit: 100 },
    },
  ];
  const f = await adapter(t, { calls, expectedReplies: calls.length });
  const requests: ProjectRequest[] = [];
  f.server.setProjectHandler(async request => { requests.push(request); return null; });
  await f.start(undefined, 'coordinator');
  assert.ok((await f.results(calls.length)).every(reply => reply.success));
  assert.deepEqual(requests.map(request => request.call), calls.map(call => projectToolCallSchema.parse(call)));
});

test('a project callback from a lost connection cannot answer its replacement transport', async t => {
  const f = await adapter(t, { calls: [{}] });
  const entered = signal();
  const held = signal();
  const returned = signal();
  t.after(() => held.resolve());
  let calls = 0;
  f.server.setProjectHandler(async () => {
    const generation = ++calls;
    if (generation === 1) {
      entered.resolve();
      await held.promise;
      returned.resolve();
    }
    return { generation };
  });
  const active = await f.start();
  await entered.promise;
  await assert.rejects(f.server.steer({ ...active, deliveryId: 'crash', input: [] }), UncertainOperationError);
  await f.server.recover();
  await f.start(active.threadId);
  held.resolve();
  await returned.promise;
  const replies = await f.results();
  assert.equal(replies.length, 1);
  assert.equal(replies[0]?.contentItems[0]?.text, JSON.stringify({ generation: 2 }));
  assert.equal(calls, 2);
  const rows = await f.records();
  assert.equal(rows.filter(row => row.method === 'thread/start').length, 1);
  assert.equal(rows.filter(row => row.method === 'thread/resume').length, 1);
});

test('dynamic project callbacks validate the active turn without reading full history', async t => {
  const f = await adapter(t, { calls: [{}] });
  let calls = 0;
  f.server.setProjectHandler(async () => { calls++; return { accepted: true }; });
  await f.start();
  assert.equal((await f.results())[0]?.success, true);
  assert.equal(calls, 1);
  const full = (await f.records()).filter(row => row.method === 'thread/read'
    && z.object({ includeTurns: z.boolean() }).parse(row.params).includeTurns);
  assert.equal(full.length, 0, 'active tool validation must not request complete history');
});

test('turn context is separate from stable instructions and delivery markers', async t => {
  const f = await adapter(t);
  const threadId = await f.create();
  const turnId = await f.server.startTurn({ threadId, input: [{ kind: 'text', text: 'Original input' }], deliveryId: 'original-id', additionalDeliveryIds: ['second-id'], additionalContext: 'START_RECORD_CONTEXT' });
  await f.server.steer({ threadId, turnId, input: [{ kind: 'text', text: 'Follow-up input' }], deliveryId: 'follow-up-id', additionalContext: 'STEER_RECORD_CONTEXT' });
  const rows = await f.records();
  assert.equal(rows.filter(row => row.method === 'thread/resume').length, 0);
  assert.doesNotMatch(JSON.stringify(rows.find(row => row.method === 'thread/start')), /RECORD_CONTEXT/);
  const turns = rows.filter(row => row.method === 'turn/start' || row.method === 'turn/steer').map(row =>
    z.object({ clientUserMessageId: z.string(), input: z.array(z.object({ text: z.string() })), additionalContext: z.object({
      'agent-loop-project-records': z.object({ kind: z.literal('application'), value: z.string() }),
    }) }).parse(row.params));
  assert.deepEqual(turns.map(turn => turn.additionalContext['agent-loop-project-records'].value), ['START_RECORD_CONTEXT', 'STEER_RECORD_CONTEXT']);
  assert.deepEqual(turns.map(turn => turn.clientUserMessageId), ['original-id', 'follow-up-id']);
  assert.equal(turns[0]?.input[1]?.text, 'Original input');
  assert.match(turns[0]?.input[0]?.text ?? '', /agent-loop-delivery:original-id.*\n\[agent-loop-batch:/);
  assert.doesNotMatch(JSON.stringify(turns.map(turn => turn.input)), /RECORD_CONTEXT/);
});


test('callbacks before the start response wait for exact turn evidence without loading history', async t => {
  const f = await adapter(t, { callsBeforeResponse: true, calls: [{}, { turnId: 'wrong-turn' }], expectedReplies: 2 });
  const requests: ProjectRequest[] = [];
  f.server.setProjectHandler(async request => { requests.push(request); return { accepted: true }; });
  const active = await f.start();
  const replies = await f.results(2);
  assert.equal(requests.length, 1); assert.equal(requests[0]?.turnId, active.turnId);
  assert.equal(replies.filter(reply => reply.success).length, 1);
  assert.equal(replies.filter(reply => !reply.success).length, 1);
  assert.ok(!(await f.records()).some(row => row.method === 'thread/read' && z.object({ includeTurns: z.boolean() }).parse(row.params).includeTurns));
});

test('activity returns no delivery evidence and refuses terminal or unproven turns', async t => {
  const f = await adapter(t);
  const threadId = await f.create();
  assert.deepEqual(await f.server.activity(threadId), { kind: 'reconcile' });
  const { turnId } = await f.start(threadId);
  const active = await f.server.activity(threadId);
  assert.equal(active.kind, 'running'); assert.ok(!('seenInputIds' in active));
  if (active.kind !== 'running') throw new Error('Expected active evidence');
  assert.equal(active.turnId, turnId); assert.equal(f.server.isActiveTurn(active), true);
  assert.equal(f.server.isActiveTurn({ ...active, connectionEpoch: 'old-epoch' }), false);
  assert.equal(f.server.isActiveTurn({ ...active, turnId: 'old-turn' }), false);
  await f.server.interrupt({ threadId, turnId });
  assert.deepEqual(await f.server.activity(threadId), { kind: 'reconcile' });
  assert.equal(f.server.isActiveTurn(active), false);
  assert.equal((await f.server.inspect(threadId)).status, 'interrupted');
});

test('both named message tools validate independent schemas for coordinator and preserve authenticated call identity', async t => {
  const calls = [
    { tool: 'send_agent_message', arguments: { requestId: 'proof', taskId: 'worker-1', text: 'Verified evidence.', references: ['run:71'] } },
    { tool: 'send_group_message', arguments: { requestId: 'human-update', text: 'The run passed.' } },
  ];
  const f = await adapter(t, { calls, expectedReplies: calls.length });
  const requests: ProjectRequest[] = [];
  f.server.setProjectHandler(async request => { requests.push(request); return { accepted: true, tool: request.call.tool }; });
  const active = await f.start(undefined, 'coordinator');
  assert.ok((await f.results(calls.length)).every(reply => reply.success));
  assert.deepEqual(requests.map(request => request.call), calls);
  assert.ok(requests.every(request => request.threadId === active.threadId && request.turnId === active.turnId && request.connectionEpoch));
});

for (const [tool, args] of [
  ['send_agent_message', { requestId: 'spoof', taskId: 'worker', text: 'Forged', fromTaskId: 'other' }],
  ['send_agent_message', { requestId: 'missing-target', text: 'Missing recipient' }],
  ['send_group_message', { requestId: 'foreign', text: 'Other group', chatId: 'foreign-group' }],
  ['send_group_message', { requestId: 'blank', text: ' ' }],
] as const) test(`${tool} rejects invalid message arguments ${args.requestId} before the handler`, async t => {
  const f = await adapter(t, { calls: [{ tool, arguments: args }] });
  let called = false; f.server.setProjectHandler(async () => { called = true; });
  await f.start(undefined, 'coordinator'); assert.equal((await f.results())[0]?.success, false); assert.equal(called, false);
});

for (const retiredTool of [
  'project_action', 'open_group', 'ensure_workspace', 'record',
  'create_business_task', 'assign_business_task', 'set_business_task_lifecycle', 'complete_task',
]) test(`retired tool ${retiredTool} is rejected by native ingress`, async t => {
  const f = await adapter(t, { calls: [{ tool: retiredTool, arguments: { requestId: 'old', taskId: 'worker', text: 'Old command' } }] });
  let called = false; f.server.setProjectHandler(async () => { called = true; });
  await f.start(undefined, 'coordinator'); assert.equal((await f.results())[0]?.success, false); assert.equal(called, false);
});
