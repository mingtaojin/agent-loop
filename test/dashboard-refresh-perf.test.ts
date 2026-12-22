import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LiveExecution, type ControlPlaneEvent } from '../src/dashboard/live-execution.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

function seedCoordinator(store: ControlPlaneStore, root: string) {
  store.projects.ensureProjectRow({ id: 'app', name: 'App', directory: root, repositories: [], instructions: '' });
  const coord = store.actors.createCoordinator({
    id: 'coord',
    projectId: 'app',
    sourceId: 'coord:source',
    prompt: 'Coordinate app',
    contextDirectory: root,
    skillPath: null,
    createdAt: 1,
  });
  store.actors.saveTask({ ...coord, chatId: 'chat-coord', threadId: 'thread-coord', threadBackend: 'codex', status: 'idle', executionStatus: 'idle' });
  return store.actors.task('coord');
}

test('afterCommit fires once after outer commit and never on savepoint or outer rollback', async t => {
  const root = await mkdtemp(join(tmpdir(), 'al-after-commit-'));
  const store = new ControlPlaneStore(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  const order: string[] = [];
  store.transaction(() => {
    store.db.afterCommit(() => order.push('outer'));
    store.transaction(() => {
      store.db.afterCommit(() => order.push('inner-committed'));
    });
    assert.throws(() => store.transaction(() => {
      store.db.afterCommit(() => order.push('inner-rolled-back'));
      throw new Error('abort-sp');
    }), /abort-sp/);
    assert.deepEqual(order, []);
  });
  assert.deepEqual(order, ['outer', 'inner-committed']);

  const aborted: string[] = [];
  assert.throws(() => store.transaction(() => {
    store.db.afterCommit(() => aborted.push('never'));
    throw new Error('abort-outer');
  }), /abort-outer/);
  assert.deepEqual(aborted, []);
});

test('runtime emits message_queued for Feishu/outbox inserts (ignoring duplicates and dropped worker bodies) and once for web sends', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'al-msg-notify-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{ id: 'app', name: 'App', directory: projectDir, repositories: [], instructions: '' }],
  });
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const runtime = new ControlPlaneRuntime(config, { github: new GitHubFake(), feishu, codex });
  t.after(async () => { await runtime.close(); await rm(root, { recursive: true, force: true }); });
  await runtime.projects.ensure();
  const coordId = runtime.store.actors.coordinatorIdForProject('app')!;
  const coord = runtime.store.actors.task(coordId);
  runtime.store.actors.saveTask({ ...coord, chatId: 'oc_group', status: 'paused' });

  const events: ControlPlaneEvent[] = [];
  runtime.execution.subscribeControlEvents(event => {
    if (event.kind === 'message_queued') events.push(event);
  });

  // Feishu message and duplicate replay
  const incoming = { id: 'om_1', chatId: 'oc_group', senderId: 'ou_owner', chatType: 'group' as const, text: 'progress?', attachments: [], createdAt: 100 };
  await runtime.receive(incoming);
  await runtime.receive(incoming);
  assert.equal(events.filter(e => e.taskId === coordId).length, 1);

  // Explicit group reply
  runtime.store.outbox.enqueueGroupMessage(coordId, 'reply text', { project_id: 'app', request_id: 'req-1', chat_id: 'oc_group', generation: 1 });
  runtime.store.outbox.enqueueGroupMessage(coordId, 'reply text', { project_id: 'app', request_id: 'req-1', chat_id: 'oc_group', generation: 1 });
  assert.equal(events.filter(e => e.taskId === coordId).length, 2);

  // Dropped groupless worker output does not emit message_queued
  const worker = runtime.store.actors.createWorker({
    id: 'worker-1', projectId: 'app', sourceId: 'w:1', prompt: 'work',
    dispatchedAt: 10, dispatchRequestId: 'd:1', dispatchedByActorId: coordId,
    contextDirectory: projectDir, skillPath: null, execution: testExecution.worker, createdAt: 10,
  });
  runtime.store.outbox.enqueueWorkerOutput(worker.id, '', 'turn:1:body', { kind: 'body', chat_id: null, turn_key: 'turn:1' });
  assert.equal(events.filter(e => e.taskId === worker.id).length, 0);

  // Non-dropped worker output emits once
  runtime.store.outbox.enqueueWorkerOutput(worker.id, 'hi', 'turn:2:body', { kind: 'body', chat_id: 'oc_w', turn_key: 'turn:2' });
  assert.equal(events.filter(e => e.taskId === worker.id).length, 1);

  // Web UI sendActorMessage emits exactly once (no double emit)
  const beforeWeb = events.filter(e => e.taskId === coordId).length;
  await runtime.commandPort().sendActorMessage!({ taskId: coordId, text: 'from web', channel: 'local_web', actorIdentity: 'local:owner' });
  assert.equal(events.filter(e => e.taskId === coordId).length, beforeWeb + 1);
});

test('/api/snapshot returns 304 across heartbeat updates with fresh runtime headers, and 200 on real mutations including same-timestamp reason changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'al-snap-etag-'));
  const store = new ControlPlaneStore(root);
  const coord = seedCoordinator(store, root);
  store.saveHeartbeat('running', 2000);
  const execution = new LiveExecution(undefined, 4096, store);
  const reader = new ProjectDashboardReader(store, execution, root);
  const dashboard = await startDashboard({ dataDir: root, execution, port: 0, host: '127.0.0.1' });
  t.after(async () => { await dashboard.close(); store.close(); await rm(root, { recursive: true, force: true }); });

  const ov1 = reader.overview();
  const res1 = await fetch(dashboard.url + '/api/snapshot');
  assert.equal(res1.status, 200);
  const etag1 = res1.headers.get('etag');
  assert.ok(etag1);
  const body1 = await res1.json();
  assert.equal(body1.tasks.length, 1);
  assert.equal(body1.projects[0].tasks.length, 1);

  // Heartbeat-only write must keep ETag and ProjectDashboardReader cache intact
  await new Promise(resolve => setTimeout(resolve, 15));
  store.saveHeartbeat('running', 2000);
  const ov2 = reader.overview();
  assert.equal(ov2, ov1);
  const res2 = await fetch(dashboard.url + '/api/snapshot', { headers: { 'If-None-Match': etag1 } });
  assert.equal(res2.status, 304);
  assert.equal((await res2.text()), '');
  const hbHeader = JSON.parse(res2.headers.get('x-runtime-heartbeat') || 'null');
  assert.ok(hbHeader && hbHeader.lastSeenAt >= body1.runtime.lastSeenAt);

  // Unconditional GET without If-None-Match still returns fresh runtime JSON
  const res2Full = await fetch(dashboard.url + '/api/snapshot');
  assert.equal(res2Full.status, 200);
  assert.equal((await res2Full.json()).runtime.lastSeenAt, hbHeader.lastSeenAt);

  // Same-timestamp actor mutation must invalidate ETag and return 200
  store.actors.saveTask({ ...coord, reason: 'updated-same-ms' });
  const res3 = await fetch(dashboard.url + '/api/snapshot', { headers: { 'If-None-Match': etag1 } });
  assert.equal(res3.status, 200);
  const etag3 = res3.headers.get('etag');
  assert.notEqual(etag3, etag1);
  assert.equal((await res3.json()).tasks[0].reason, 'updated-same-ms');

  // Diagnostic update must invalidate ETag
  store.diagnostic('coord', 'something broke');
  const res4 = await fetch(dashboard.url + '/api/snapshot', { headers: { 'If-None-Match': etag3! } });
  assert.equal(res4.status, 200);
  assert.equal((await res4.json()).diagnostics.length, 1);
});

test('dashboard UI sends If-None-Match, reloads detail on message_queued even during 304 and backoff, and pauses polling when hidden', async () => {
  class MockNodeList<T> extends Array<T> {}
  class Element {
    tagName: string;
    className = '';
    textContent = '';
    hidden = false;
    disabled = false;
    value = '';
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    childNodes: unknown[] = [];
    children: Element[] = [];
    classList = {
      add: () => {},
      remove: () => {},
      toggle: () => false,
      contains: () => false,
    };
    constructor(tag = 'div') { this.tagName = tag.toUpperCase(); }
    append(...items: unknown[]) { this.childNodes.push(...items); }
    replaceChildren(...items: unknown[]) { this.childNodes = [...items]; }
    addEventListener() {}
    setAttribute() {}
    removeAttribute() {}
    querySelector() { return null; }
    querySelectorAll() { return new MockNodeList<Element>(); }
    get innerText() { return this.textContent; }
  }
  const elements = new Map<string, Element>();
  const element = (id: string) => { let el = elements.get(id); if (!el) { el = new Element(); elements.set(id, el); } return el; };
  const controlStreams: Stream[] = [];
  class Stream {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = Stream.OPEN;
    listeners = new Map<string, (msg: { data: string }) => void>();
    constructor(readonly url: string) { if (!url.includes('taskId=')) controlStreams.push(this); }
    close() { this.readyState = Stream.CLOSED; }
    addEventListener(name: string, fn: (msg: { data: string }) => void) { this.listeners.set(name, fn); }
    emit(name: string, value: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(value) }); }
  }

  let now = 1000;
  let detailUnavailable = true;
  const intervals: Array<() => void> = [];
  const docListeners = new Map<string, () => void>();
  const doc = {
    hidden: false,
    getElementById: element,
    createElement: (tag = 'div') => new Element(tag),
    createDocumentFragment: () => new Element('fragment'),
    querySelectorAll: () => new MockNodeList<Element>(),
    addEventListener: (name: string, fn: () => void) => { docListeners.set(name, fn); },
  };
  const snapshotHeadersSeen: Array<string | undefined> = [];
  let detailCalls = 0;
  const task = { id: 'task', title: 'Task', threadId: 'thread', status: 'running', role: 'coordinator', updatedAt: 1 };

  const ctx = createContext({
    document: doc,
    EventSource: Stream,
    Date: class extends Date { static override now() { return now; } },
    window: {
      addEventListener() {},
      setInterval(fn: () => void) { intervals.push(fn); },
      clearTimeout() {},
      setTimeout(fn: () => void) { fn(); return 1; },
    },
    fetch: async (url: string, init?: { headers?: Record<string, string> }) => {
      if (url === '/api/snapshot') {
        const inm = init?.headers?.['If-None-Match'];
        snapshotHeadersSeen.push(inm);
        if (inm === '"e1"') {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ 'x-dashboard-now': String(now), 'x-runtime-heartbeat': JSON.stringify({ pid: 1, status: 'running', lastSeenAt: now, intervalMs: 2000 }) }),
            json: async () => { throw new Error('must not parse JSON on 304'); },
          };
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ etag: '"e1"' }),
          json: async () => ({ tasks: [task], projects: [], now, runtime: { pid: 1, status: 'running', lastSeenAt: 1000, intervalMs: 2000 }, dataDir: '/d' }),
        };
      }
      detailCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task, threadId: 'thread', cursor: 'ep:0',
          history: detailUnavailable ? { kind: 'unavailable', reason: 'gap' } : { kind: 'available' },
          timeline: detailUnavailable ? [] : [{ id: 'input:om_1', type: 'INPUT', label: '用户输入', text: 'hello', createdAt: now }],
          inputs: detailUnavailable ? [] : [{ id: 'om_1', text: 'hello', origin: 'user', createdAt: now }],
          outputs: [], diagnostics: [],
        }),
      };
    },
  });
  runInContext(dashboardScript, ctx);
  await new Promise<void>(r => setImmediate(r));
  await runInContext('selectTask("task")', ctx);
  assert.equal(detailCalls, 1);
  // Detail is now in 1000ms retry backoff (detailRetryAt = 2000). Advance only 100ms.
  now = 1100;
  detailUnavailable = false;
  await runInContext('refresh()', ctx);
  assert.equal(snapshotHeadersSeen.at(-1), '"e1"');
  assert.equal(detailCalls, 1);

  // Incoming Feishu message_queued must clear backoff and reload detail even when /api/snapshot returns 304
  controlStreams[0]!.emit('control', { kind: 'message_queued', projectId: 'app', taskId: 'task', at: now });
  await new Promise<void>(r => setImmediate(r));
  await new Promise<void>(r => setImmediate(r));
  assert.equal(detailCalls, 2);

  // Hidden tab skips interval polls, visibilitychange triggers immediate refresh when visible again
  const countBeforeHide = snapshotHeadersSeen.length;
  doc.hidden = true;
  for (const fn of intervals) fn();
  await new Promise<void>(r => setImmediate(r));
  assert.equal(snapshotHeadersSeen.length, countBeforeHide);
  doc.hidden = false;
  docListeners.get('visibilitychange')?.();
  await new Promise<void>(r => setImmediate(r));
  assert.equal(snapshotHeadersSeen.length, countBeforeHide + 1);
});

test('LiveExecution.latestPublished skips SQLite when store is null and tracks latest event in O(1)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'al-live-latest-'));
  const store = new ControlPlaneStore(root);
  seedCoordinator(store, root);
  store.actors.recordExecutionEvent('coord', { backend: 'codex', node: 'local' }, {
    threadId: 'thread-coord', turnId: 't1', itemId: 'i1', kind: 'agent_message', label: 'Agent', text: 'persisted', createdAt: 1,
  });
  const exec = new LiveExecution(undefined, 4096, store);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });

  assert.equal(exec.latestPublished('coord', 'thread-coord', null), null);
  assert.equal(exec.latestPublished('coord', 'thread-coord')?.text, 'persisted');
  exec.publish('coord', { threadId: 'thread-coord', turnId: 't2', itemId: 'i2', kind: 'agent_message', label: 'Agent', text: 'live', createdAt: 2 });
  assert.equal(exec.latestPublished('coord', 'thread-coord', null)?.text, 'live');
  exec.reset();
  assert.equal(exec.latestPublished('coord', 'thread-coord', null), null);
});
