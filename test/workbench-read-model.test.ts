import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgyAppServer, type AgyTransport, type AgyTransportFactory, type AgyTransportHandlers } from '../src/adapters/agy.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { startDashboard } from '../src/dashboard/server.js';
import {
  buildDeliveryAudit,
  classifyInboxDelivery,
  classifyOutboxDelivery,
  deriveActorOperational,
} from '../src/dashboard/view-model.js';
import type { PendingRequest, Task } from '../src/domain.js';
import type { ExecutionEvent } from '../src/execution-events.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { ExecutionFixture } from './execution-fixture.js';
import { testExecution } from './test-config.js';

function createFakeAgyTransport(): {
  transportFactory: AgyTransportFactory;
  emitUpdate: (sessionId: string, update: Record<string, unknown>) => void;
  finishPrompt: (stopReason?: string) => void;
  waitForPrompt: () => Promise<void>;
} {
  let currentHandlers: AgyTransportHandlers | null = null;
  let promptRpcId: string | number | null = null;
  let resolvePromptStarted: (() => void) | null = null;
  const promptStarted = new Promise<void>(resolve => { resolvePromptStarted = resolve; });

  const transportFactory: AgyTransportFactory = async (handlers): Promise<AgyTransport> => {
    currentHandlers = handlers;
    return {
      send: async line => {
        const msg = JSON.parse(line) as { id?: string | number; method?: string; params?: Record<string, unknown> };
        if (msg.method === undefined || msg.id === undefined) return;
        queueMicrotask(() => {
          if (!currentHandlers) return;
          if (msg.method === 'initialize') {
            currentHandlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }));
            return;
          }
          if (msg.method === 'session/new') {
            currentHandlers.message(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'agy-live-1',
                configOptions: [
                  { id: 'model', currentValue: 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] },
                  { id: 'thought_level', currentValue: 'low', options: [{ value: 'low' }, { value: 'high' }] },
                ],
              },
            }));
            return;
          }
          if (msg.method === 'session/set_config_option') {
            const configId = String(msg.params?.configId ?? '');
            const value = String(msg.params?.value ?? '');
            currentHandlers.message(JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                configOptions: [
                  { id: 'model', currentValue: configId === 'model' ? value : 'gemini-4-carbon', options: [{ value: 'gemini-4-carbon' }] },
                  { id: 'thought_level', currentValue: configId === 'thought_level' ? value : 'low', options: [{ value: 'low' }, { value: 'high' }] },
                ],
              },
            }));
            return;
          }
          if (msg.method === 'session/set_mode') {
            currentHandlers.message(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
            return;
          }
          if (msg.method === 'session/prompt') {
            promptRpcId = msg.id!;
            resolvePromptStarted?.();
          }
        });
      },
      close: async () => { currentHandlers = null; },
    };
  };

  return {
    transportFactory,
    emitUpdate: (sessionId, update) => {
      currentHandlers?.message(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId, update },
      }));
    },
    finishPrompt: (stopReason = 'end_turn') => {
      if (promptRpcId === null) throw new Error('No active prompt');
      const id = promptRpcId;
      promptRpcId = null;
      currentHandlers?.message(JSON.stringify({ jsonrpc: '2.0', id, result: { stopReason } }));
    },
    waitForPrompt: () => promptStarted,
  };
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (raw: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeoutMs;
  while (!predicate(buffer)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`Timed out waiting for SSE condition. Buffer so far:\n${buffer}`);
    let timer: NodeJS.Timeout | undefined;
    const chunk = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`SSE read timeout. Buffer:\n${buffer}`)), remaining);
      }),
    ]).finally(() => { if (timer) clearTimeout(timer); });
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
  }
  return buffer;
}

function parseSseFrames(raw: string): Array<{ id?: string; event?: string; data?: string }> {
  return raw
    .split('\n\n')
    .map(block => block.trim())
    .filter(Boolean)
    .map(block => {
      const frame: { id?: string; event?: string; data?: string } = {};
      for (const line of block.split('\n')) {
        if (line.startsWith('id: ')) frame.id = line.slice(4);
        else if (line.startsWith('event: ')) frame.event = line.slice(7);
        else if (line.startsWith('data: ')) frame.data = line.slice(6);
      }
      return frame;
    })
    .filter(frame => frame.event !== undefined || frame.data !== undefined);
}

test('AGY streaming emits agent_start on segment start and streams through LiveExecution and SSE without reset or unavailable history', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-agy-stream-'));
  const store = new ControlPlaneStore(root);
  const fake = createFakeAgyTransport();
  const agy = new AgyAppServer(
    { anchorCwd: root, requestTimeoutMs: 2_000, promptAckDelayMs: 5 },
    { transportFactory: fake.transportFactory },
  );
  const execution = new LiveExecution(
    {
      ownsCanonicalHistory: backend => backend !== 'agy',
      readHistory: async () => { throw new Error('Should not query upstream for projected AGY history'); },
    },
    8192,
    store,
  );
  const dashboard = await startDashboard({ execution, dataDir: root, port: 0, host: '127.0.0.1' });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await dashboard.close();
    await agy.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'coord:src', prompt: 'Coordinate', contextDirectory: root, skillPath: null, createdAt: 1,
  });
  const worker = store.actors.createWorker({
    id: 'agy-worker', projectId: 'app', sourceId: 'agy-worker:src', prompt: 'Stream AGY response',
    dispatchedAt: 2, dispatchRequestId: 'req-agy-1', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null,
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-carbon', reasoningEffort: 'low' },
    createdAt: 2,
  });

  const emitted: ExecutionEvent[] = [];
  agy.setEventHandler(event => {
    emitted.push(event);
    store.actors.recordExecutionEvent(worker.id, { backend: 'agy', node: 'local' }, event);
    execution.publish(worker.id, event);
  });

  const sessionId = await agy.createThread({
    cwd: root,
    instructions: '',
    taskId: worker.id,
    role: 'worker',
    model: 'gemini-4-carbon',
    reasoningEffort: 'low',
  });
  store.actors.saveTask({
    ...worker,
    status: 'running',
    executionStatus: 'running',
    threadId: sessionId,
    threadBackend: 'agy',
    threadNode: 'local',
    updatedAt: 10,
  });

  const beforeCursor = execution.cursor;
  const sseResponse = await fetch(
    `${dashboard.url}/api/events?taskId=${worker.id}&after=${encodeURIComponent(beforeCursor)}`,
    { signal: abort.signal },
  );
  assert.equal(sseResponse.status, 200);
  const sseReader = sseResponse.body!.getReader();

  const turnPromise = agy.startTurn({
    threadId: sessionId,
    input: [{ kind: 'text', text: 'Explain status' }],
    deliveryId: 'delivery-agy-1',
  });
  await fake.waitForPrompt();

  // Segment 0: first chunk must be agent_start, second chunk must be agent_delta
  fake.emitUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { text: '你好，' } });
  fake.emitUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { text: '世界！' } });
  await turnPromise;

  const midObservation = await execution.read(worker.id, sessionId, { backend: 'agy', node: 'local', store });
  assert.equal(midObservation.history.kind, 'available');
  assert.equal(midObservation.entries.find(e => e.kind === 'agent_delta')?.text, '你好，世界！');

  // Tool call flushes segment 0, then segment 1 starts fresh with agent_start
  fake.emitUpdate(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool-1', kind: 'execute', name: 'run_command', status: 'in_progress', title: 'npm test' });
  fake.emitUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool-1', kind: 'execute', name: 'run_command', status: 'completed', title: 'npm test' });
  fake.emitUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { text: '检查' } });
  fake.emitUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', content: { text: '完成。' } });
  fake.finishPrompt('end_turn');

  const rawSse = await readSseUntil(sseReader, raw => raw.includes('"kind":"turn_end"'));
  assert.equal(rawSse.includes('event: reset'), false, `Unexpected SSE reset in:\n${rawSse}`);

  const msgChunks = emitted.filter(e => e.kind === 'agent_start' || e.kind === 'agent_delta');
  assert.deepEqual(
    msgChunks.map(e => [e.itemId?.split(':').slice(-2).join(':'), e.kind, e.text]),
    [
      ['msg:0', 'agent_start', '你好，'],
      ['msg:0', 'agent_delta', '世界！'],
      ['msg:1', 'agent_start', '检查'],
      ['msg:1', 'agent_delta', '完成。'],
    ],
  );

  const sseEvents = parseSseFrames(rawSse)
    .filter(f => f.event === 'execution' && f.data)
    .map(f => JSON.parse(f.data!) as { kind: string; text: string });
  assert.ok(sseEvents.some(e => e.kind === 'agent_delta' && e.text === '你好，世界！'));
  assert.ok(sseEvents.some(e => e.kind === 'agent_message' && e.text === '检查完成。'));

  const detail = await (await fetch(`${dashboard.url}/api/tasks/${worker.id}`)).json();
  assert.equal(detail.history.kind, 'available');
  assert.ok(detail.timeline.some((entry: { text: string }) => entry.text.includes('检查完成。')));
});

test('bidirectional messages, typed delivery audit, uncertain barrier attention, and business task detail without waking idle backends', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-read-model-'));
  const store = new ControlPlaneStore(root);
  const feed = new ExecutionFixture();
  const dashboard = await startDashboard({ execution: feed.execution, dataDir: root, port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await dashboard.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'coord:src', prompt: '项目协调者', contextDirectory: root, skillPath: null, createdAt: 100,
  });
  store.actors.saveTask({ ...coord, status: 'idle', executionStatus: 'idle', chatId: 'oc_coord', updatedAt: 100 });

  const worker = store.actors.createWorker({
    id: 'worker-no-group', projectId: 'app', sourceId: 'worker-no-group:src', prompt: '修复数据库索引',
    dispatchedAt: 110, dispatchRequestId: 'req-w1', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 110,
  });
  const pendingReq: PendingRequest = {
    id: 'req-approve-1', threadId: 'thr-w1', turnId: 'turn-w1', kind: 'approval', prompt: '允许执行迁移脚本？',
    method: 'exec/approve', payload: { cmd: 'migrate' }, isBlocking: true, connectionEpoch: 'ep-w1',
  };
  const savedWorker: Task = {
    ...worker,
    status: 'idle',
    executionStatus: 'idle',
    chatId: null,
    threadId: 'thr-w1',
    threadBackend: 'codex',
    threadNode: 'local',
    turnId: 'turn-w1',
    requests: [pendingReq],
    updatedAt: 500,
  };
  store.actors.saveTask(savedWorker);

  const workerBarrierOnly = store.actors.createWorker({
    id: 'worker-barrier', projectId: 'app', sourceId: 'worker-barrier:src', prompt: '校验投递屏障',
    dispatchedAt: 120, dispatchRequestId: 'req-w2', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 120,
  });
  store.actors.saveTask({
    ...workerBarrierOnly,
    status: 'idle',
    executionStatus: 'idle',
    chatId: null,
    threadId: 'thr-w2',
    threadBackend: 'codex',
    threadNode: 'local',
    updatedAt: 510,
  });

  const biz = store.projects.createBusinessTask('app', coord.id, {
    kind: 'coordinator-goal', coordinatorTaskId: coord.id, version: 1, key: 'db-idx', text: '数据库索引优化', createdAt: 105,
  });
  store.projects.assignBusinessTask('app', biz.id, worker.id, coord.id);
  store.projects.assignBusinessTask('app', biz.id, workerBarrierOnly.id, coord.id);

  // Inputs to worker: dashboard user input, feishu user input, coordinator -> worker message, uncertain barrier, failed input
  store.mailbox.receive(worker.id, {
    id: 'dashboard:u-1', chatId: '', chatType: 'group', senderId: 'operator', text: '请从工作台优先处理', attachments: [], createdAt: 200,
  }, 'user');
  store.mailbox.receive(worker.id, {
    id: 'feishu:u-2', chatId: 'oc_legacy', chatType: 'group', senderId: 'owner', text: '飞书补充说明', attachments: [], createdAt: 210,
  }, 'user');
  store.mailbox.receive(worker.id, {
    id: 'agent-msg:c-to-w', chatId: '', chatType: 'group', senderId: coord.id, text: '协调者派发上下文', attachments: [], createdAt: 220,
  }, 'source', {
    kind: 'agent_message', projectId: 'app', fromTaskId: coord.id, toTaskId: worker.id, requestId: 'msg-c-w', references: [], sources: [],
  });

  // Outgoing collaboration message: worker -> coordinator
  store.mailbox.receive(coord.id, {
    id: 'agent-msg:w-to-c', chatId: 'oc_coord', chatType: 'group', senderId: worker.id, text: 'Worker 汇报：索引分析已完成', attachments: [], createdAt: 230,
  }, 'source', {
    kind: 'agent_message', projectId: 'app', fromTaskId: worker.id, toTaskId: coord.id, requestId: 'msg-w-c', references: [], sources: [],
  });

  // Uncertain barrier and failed input on worker-barrier (no pending requests, so operational must surface attention!)
  store.mailbox.receive(workerBarrierOnly.id, {
    id: 'in-uncertain-1', chatId: '', chatType: 'group', senderId: 'owner', text: '可能未送达的指令', attachments: [], createdAt: 240,
  }, 'user');
  store.mailbox.markInput('in-uncertain-1', 'uncertain', 'RPC timeout during turn start');

  store.mailbox.receive(workerBarrierOnly.id, {
    id: 'in-failed-1', chatId: '', chatType: 'group', senderId: 'owner', text: '附件下载失败', attachments: [], createdAt: 245,
  }, 'user');
  store.mailbox.markInput('in-failed-1', 'failed', 'Attachment 404');

  // Outbox rows on no-group worker: worker_body + worker_ended dropped (no group), retired binding, explicit_group sent
  store.outbox.enqueueWorkerOutput(worker.id, '无群进度正文', 'turn-1:body', { chat_id: null, turn_key: 'turn-1', kind: 'body' });
  store.outbox.enqueueWorkerOutput(worker.id, '无群结束标记', 'turn-1:ended', { chat_id: null, turn_key: 'turn-1', kind: 'ended' });
  const retiredId = store.outbox.enqueueGroupMessage(worker.id, '旧群消息', {
    project_id: 'app', request_id: 'grp-old', chat_id: 'oc_old', generation: 0,
  });
  store.outbox.markOutput(retiredId, 'dropped', '任务群已失效');
  const sentGroupId = store.outbox.enqueueGroupMessage(worker.id, '正式群通知', {
    project_id: 'app', request_id: 'grp-ok', chat_id: 'oc_live', generation: 1,
  });
  store.outbox.markOutput(sentGroupId, 'sent');

  // Record a persisted execution event on idle worker to verify businessTaskDetail reads projection without waking upstream
  store.actors.recordExecutionEvent(worker.id, { backend: 'codex', node: 'local' }, {
    threadId: 'thr-w1', turnId: 'turn-w1', itemId: 'exec-1', kind: 'agent_message', label: '最终回答', text: '索引分析结论', createdAt: 260,
  });

  // Verify pure classifiers & audit directly
  const workerOutputs = store.outbox.outputs(worker.id);
  assert.equal(classifyOutboxDelivery(workerOutputs.find(o => o.kind === 'worker_body')!), 'filtered_no_group');
  assert.equal(classifyOutboxDelivery(workerOutputs.find(o => o.kind === 'worker_ended')!), 'filtered_no_group');
  assert.equal(classifyOutboxDelivery(workerOutputs.find(o => o.id === retiredId)!), 'retired_binding');
  assert.equal(classifyOutboxDelivery(workerOutputs.find(o => o.id === sentGroupId)!), 'sent');

  const barrierInputs = store.mailbox.inputs(workerBarrierOnly.id);
  assert.equal(classifyInboxDelivery(barrierInputs.find(i => i.id === 'in-uncertain-1')!), 'uncertain_barrier');
  assert.equal(classifyInboxDelivery(barrierInputs.find(i => i.id === 'in-failed-1')!), 'failed');

  const directAudit = buildDeliveryAudit(barrierInputs, workerOutputs);
  assert.equal(directAudit.filteredNoGroupCount, 2);
  assert.equal(directAudit.retiredBindingCount, 1);
  assert.equal(directAudit.uncertainBarrierCount, 1);
  assert.equal(directAudit.failedCount, 1);

  const barrierOp = deriveActorOperational({
    role: 'worker', status: 'idle', executionStatus: 'idle', formalCompletion: 'open',
    reason: null, requests: [], recovery: { attempts: 0, lastError: null }, chatId: null,
    uncertainBarrierCount: 1,
  });
  assert.equal(barrierOp.status, 'attention');
  assert.equal(barrierOp.guidance?.kind, 'uncertain_barrier');

  // Verify /api/snapshot includes pendingRequests, barrier/failed/filtered counts, and attention status
  const snap = await (await fetch(`${dashboard.url}/api/snapshot`)).json();
  const snapWorker = snap.tasks.find((item: { id: string }) => item.id === worker.id);
  assert.ok(snapWorker);
  assert.equal(snapWorker.filteredOutboxCount, 2);
  assert.equal(snapWorker.pendingRequests.length, 1);
  assert.deepEqual(snapWorker.pendingRequests[0], {
    id: 'req-approve-1',
    kind: 'approval',
    prompt: '允许执行迁移脚本？',
    threadId: 'thr-w1',
    turnId: 'turn-w1',
    connectionEpoch: 'ep-w1',
    isBlocking: true,
  });

  const snapBarrier = snap.tasks.find((item: { id: string }) => item.id === workerBarrierOnly.id);
  assert.ok(snapBarrier);
  assert.equal(snapBarrier.uncertainBarrierCount, 1);
  assert.equal(snapBarrier.failedInputCount, 1);
  assert.equal(snapBarrier.operational.status, 'attention');
  assert.equal(snapBarrier.operational.guidance?.kind, 'uncertain_barrier');

  // Verify /api/tasks/:workerId messages + deliveryAudit
  const detail = await (await fetch(`${dashboard.url}/api/tasks/${worker.id}`)).json();
  assert.equal(detail.deliveryAudit.filteredNoGroupCount, 2);
  assert.equal(detail.deliveryAudit.retiredBindingCount, 1);
  assert.equal(detail.deliveryAudit.failedCount, 0);

  const msgs = detail.messages as Array<{
    id: string; direction: string; kind: string; channel: string;
    fromActorId: string | null; toActorId: string | null; text: string; disposition: string;
  }>;
  const sentToCoord = msgs.find(m => m.id === 'agent-msg:w-to-c');
  assert.ok(sentToCoord, 'Worker -> Coordinator send_agent_message must appear in Worker messages');
  assert.equal(sentToCoord.direction, 'out');
  assert.equal(sentToCoord.kind, 'agent_message');
  assert.equal(sentToCoord.toActorId, coord.id);

  assert.equal(msgs.find(m => m.id === 'dashboard:u-1')?.channel, 'dashboard');
  assert.equal(msgs.find(m => m.id === 'feishu:u-2')?.channel, 'feishu');
  assert.ok(msgs.some(m => m.id === sentGroupId && m.kind === 'group_output'));
  assert.equal(msgs.some(m => m.disposition === 'filtered_no_group'), false, 'filtered_no_group rows must never pollute messages');
  assert.equal(msgs.some(m => m.text.includes('无群进度正文')), false);

  // Verify /api/business-tasks/:id aggregates both workers, deduplicates collaboration messages, and never wakes idle backends
  feed.reads.length = 0;
  const bizRes = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`);
  assert.equal(bizRes.status, 200);
  const bizDetail = await bizRes.json();
  assert.deepEqual(feed.reads, [], 'businessTaskDetail must not wake idle/historical backends');
  assert.equal(bizDetail.businessTask.id, biz.id);
  assert.equal(bizDetail.coordinator?.id, coord.id);
  assert.equal(bizDetail.workers.length, 2);
  assert.equal(bizDetail.deliveryAudit.filteredNoGroupCount, 2);
  assert.equal(bizDetail.deliveryAudit.uncertainBarrierCount, 1);
  assert.equal(bizDetail.deliveryAudit.failedCount, 1);

  const timeline = bizDetail.timeline as Array<{ id: string; kind: string; actorId: string; eventKind: string; text: string }>;
  assert.ok(timeline.some(e => e.kind === 'lifecycle' && e.eventKind === 'created'));
  assert.ok(timeline.some(e => e.kind === 'lifecycle' && e.eventKind === 'assigned'));
  assert.equal(timeline.filter(e => e.id === 'msg:agent-msg:w-to-c').length, 1, 'Worker -> Coordinator message appears once in business timeline');
  assert.ok(timeline.some(e => e.id === 'msg:agent-msg:c-to-w'));
  assert.ok(timeline.some(e => e.id === 'input:dashboard:u-1'));
  assert.ok(timeline.some(e => e.kind === 'execution' && e.actorId === worker.id && e.text.includes('索引分析结论')));
  assert.ok(timeline.some(e => e.kind === 'gate' && e.eventKind === 'approval' && e.actorId === worker.id));
  assert.ok(timeline.some(e => e.kind === 'gate' && e.eventKind === 'uncertain_barrier' && e.actorId === workerBarrierOnly.id));
});

test('/api/events?businessTaskId multiplexes coordinator, existing workers, and newly assigned workers and respects Last-Event-ID', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workbench-biz-sse-'));
  const store = new ControlPlaneStore(root);
  const execution = new LiveExecution(undefined, 8192, store);
  const dashboard = await startDashboard({ execution, dataDir: root, port: 0, host: '127.0.0.1' });
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await dashboard.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord', projectId: 'app', sourceId: 'coord:src', prompt: '协调者', contextDirectory: root, skillPath: null, createdAt: 1,
  });
  const w1 = store.actors.createWorker({
    id: 'w1', projectId: 'app', sourceId: 'w1:src', prompt: 'Worker 1',
    dispatchedAt: 2, dispatchRequestId: 'r1', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 2,
  });
  const w2 = store.actors.createWorker({
    id: 'w2', projectId: 'app', sourceId: 'w2:src', prompt: 'Worker 2',
    dispatchedAt: 3, dispatchRequestId: 'r2', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 3,
  });
  const outsider = store.actors.createWorker({
    id: 'w-other', projectId: 'app', sourceId: 'w-other:src', prompt: 'Outsider',
    dispatchedAt: 4, dispatchRequestId: 'r3', dispatchedByActorId: coord.id,
    contextDirectory: root, skillPath: null, execution: testExecution.worker, createdAt: 4,
  });

  const biz = store.projects.createBusinessTask('app', coord.id, {
    kind: 'coordinator-goal', coordinatorTaskId: coord.id, version: 1, key: 'multi', text: '多 Worker 联调', createdAt: 5,
  });
  store.projects.assignBusinessTask('app', biz.id, w1.id, coord.id);

  // Validation checks
  assert.equal((await fetch(`${dashboard.url}/api/events?businessTaskId=missing-biz`)).status, 404);
  assert.equal((await fetch(`${dashboard.url}/api/events?taskId=${w1.id}&businessTaskId=${encodeURIComponent(biz.id)}`)).status, 400);

  const initialCursor = execution.cursor;
  const res = await fetch(
    `${dashboard.url}/api/events?businessTaskId=${encodeURIComponent(biz.id)}&after=${encodeURIComponent(initialCursor)}`,
    { signal: abort.signal },
  );
  assert.equal(res.status, 200);
  const reader = res.body!.getReader();

  execution.publish(coord.id, { threadId: 't-c', turnId: 'u-c', itemId: 'c1', kind: 'agent_message', label: 'Agent', text: 'coord-update', createdAt: 10 });
  execution.publish(w1.id, { threadId: 't-1', turnId: 'u-1', itemId: 'm1', kind: 'agent_start', label: 'Agent', text: 'w1-chunk', createdAt: 11 });
  execution.publish(outsider.id, { threadId: 't-o', turnId: 'u-o', itemId: 'o1', kind: 'agent_message', label: 'Agent', text: 'outsider-secret', createdAt: 12 });

  // Assign w2 dynamically while SSE stream is open
  store.projects.assignBusinessTask('app', biz.id, w2.id, coord.id);
  execution.publish(w2.id, { threadId: 't-2', turnId: 'u-2', itemId: 'm2', kind: 'tool_start', label: '命令 · running', text: '$ npm test\nsecond line', createdAt: 13 });

  const firstRaw = await readSseUntil(reader, raw => raw.includes('$ npm test'));
  assert.equal(firstRaw.includes('outsider-secret'), false, 'Events from unrelated workers must not leak into businessTaskId SSE');

  const frames = parseSseFrames(firstRaw).filter(f => f.event === 'execution' && f.data);
  const parsed = frames.map(f => ({ id: f.id!, event: JSON.parse(f.data!) as { taskId: string; type: string; kind: string; text: string; key: string; seq: number } }));
  assert.deepEqual(
    parsed.map(p => [p.event.taskId, p.event.type, p.event.kind, p.event.text]),
    [
      [coord.id, 'NARRATIVE', 'agent_message', 'coord-update'],
      [w1.id, 'NARRATIVE', 'agent_delta', 'w1-chunk'],
      [w2.id, 'TOOL_CALL', 'tool_start', '$ npm test'],
    ],
  );

  // Resume with Last-Event-ID and confirm only newer events are delivered
  const resumeId = parsed.at(-1)!.id;
  execution.publish(w2.id, { threadId: 't-2', turnId: 'u-2', itemId: 'm2-final', kind: 'agent_message', label: '最终回答', text: 'w2-done', createdAt: 20 });

  const resumedRes = await fetch(`${dashboard.url}/api/events?businessTaskId=${encodeURIComponent(biz.id)}`, {
    headers: { 'Last-Event-ID': resumeId },
    signal: abort.signal,
  });
  assert.equal(resumedRes.status, 200);
  const resumedReader = resumedRes.body!.getReader();
  const resumedRaw = await readSseUntil(resumedReader, raw => raw.includes('w2-done'));
  const resumedFrames = parseSseFrames(resumedRaw)
    .filter(f => f.event === 'execution' && f.data)
    .map(f => JSON.parse(f.data!) as { taskId: string; type: string; text: string });
  assert.deepEqual(resumedFrames.map(e => [e.taskId, e.type, e.text]), [[w2.id, 'OUTPUT', 'w2-done']]);
});
