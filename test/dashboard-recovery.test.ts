import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardScript } from '../src/dashboard/page.js';
import { MockNodeList } from './helpers/dom-node-list.js';

class Element {
  private _children: Element[] = [];
  private _text = '';
  className = '';
  value = '';
  hidden = false;
  checked = false;
  open = false;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  classList = {
    toggle: (name: string, force?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = force !== undefined ? force : !s.has(name);
      if (next) s.add(name); else s.delete(name);
      this.className = [...s].join(' ');
    },
    add: (name: string) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      s.add(name);
      this.className = [...s].join(' ');
    },
  };
  constructor(readonly tagName = '') {}
  private flatten(children: Element[]): Element[] {
    const result: Element[] = [];
    for (const child of children) {
      if (child.tagName === 'fragment') {
        result.push(...child._children);
        child._children = [];
      } else {
        result.push(child);
      }
    }
    return result;
  }
  get childNodes(): MockNodeList<Element> {
    return new MockNodeList(this._children);
  }
  get textContent(): string {
    return this._children.length ? this._children.map(child => child.textContent).join('') : this._text;
  }
  set textContent(value: string) {
    this._text = String(value ?? '');
    this._children = [];
  }
  append(...children: Element[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: Element[]) { this._text = ''; this._children = this.flatten(children); }
  addEventListener() {}
  setAttribute() {}
  removeAttribute() {}
  scrollIntoView() {}
  get innerText(): string {
    return this._children.length ? this._children.map(child => child.innerText).join('\n') : this._text;
  }
}

async function browser(options: { threadId: string | null; unavailable?: boolean; beforeDetail?: () => Promise<void>; runtime?: { pid: number; lastSeenAt: number; intervalMs: number; status: 'running' | 'stopped' } }) {
  const elements = new Map<string, Element>();
  const element = (id: string) => { let result = elements.get(id); if (!result) { result = new Element(); elements.set(id, result); } return result; };
  const requests: string[] = [];
  const streams: Stream[] = [];
  const controlStreams: Stream[] = [];
  class Stream {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = Stream.CONNECTING;
    closed = false;
    onopen = () => {};
    onerror = () => {};
    listeners = new Map<string, (message: { data: string }) => void>();
    constructor(readonly url: string) {
      if (url.includes('taskId=')) streams.push(this);
      else controlStreams.push(this);
    }
    close() { this.closed = true; this.readyState = Stream.CLOSED; }
    open() { this.readyState = Stream.OPEN; this.onopen(); }
    disconnect() { this.readyState = Stream.CONNECTING; this.onerror(); }
    addEventListener(name: string, listener: (message: { data: string }) => void) { this.listeners.set(name, listener); }
    emit(name: string, value: unknown = {}) { this.listeners.get(name)?.({ data: JSON.stringify(value) }); }
  }
  let now = 0, unavailable = options.unavailable ?? false, snapshotUnavailable = false;
  const task = { id: 'task', title: 'Task', threadId: options.threadId, status: 'running', role: 'worker', updatedAt: 0, latestReport: { text: 'Business report', createdAt: 0 } };
  const context = createContext({
    document: { getElementById: element, createElement: (tag = '') => new Element(tag), createDocumentFragment: () => new Element('fragment'), querySelectorAll: () => new MockNodeList<Element>() },
    EventSource: Stream,
    Date: class extends Date { static override now() { return now; } },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {} },
    fetch: async (url: string) => {
      requests.push(url);
      if (url === '/api/snapshot' && snapshotUnavailable) throw new Error('Snapshot unavailable');
      if (url !== '/api/snapshot') await options.beforeDetail?.();
      return { ok: true, status: 200, json: async () => url === '/api/snapshot'
        ? { tasks: [task], projects: [], now, runtime: options.runtime ?? null, dataDir: '/test' }
        : { task, threadId: task.threadId, cursor: 'epoch:0', history: { kind: unavailable ? 'unavailable' : 'available' }, timeline: unavailable ? [] : [{ id: 'historical', kind: 'agent_message', text: 'Recovered answer', createdAt: 0 }], inputs: [{ text: 'Business input' }], outputs: [{ text: 'Business output' }], diagnostics: [] } };
    },
  });
  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  return {
    streams, controlStreams, requests, element,
    async select() { await runInContext('selectTask("task")', context); },
    failSnapshot() { snapshotUnavailable = true; },
    recoverSnapshot() { snapshotUnavailable = false; },
    recover() { unavailable = false; },
    degrade() { unavailable = true; },
    rebind(threadId: string) { task.threadId = threadId; unavailable = true; },
    async refresh(elapsed = 0) { now += elapsed; await runInContext('refresh()', context); },
  };
}

test('the selected bound task retries unavailable history with backoff and recovers without another selection', async () => {
  const page = await browser({ threadId: 'thread', unavailable: true });
  await page.select();
  const reads = () => page.requests.filter(url => url === '/api/tasks/task').length;
  assert.equal(reads(), 1);
  await page.refresh(500); assert.equal(reads(), 1);
  await page.refresh(500); assert.equal(reads(), 2);
  await page.refresh(1000); assert.equal(reads(), 2);
  page.recover();
  await page.refresh(1000); assert.equal(reads(), 3);
  assert.equal(page.element('page-error').hidden, true);
  assert.equal(page.element('event-count').textContent, '1 条事件');
  await page.refresh(60000); assert.equal(reads(), 3);
});

test('reset notifications do not create an immediate detail subscription loop for an unbound task', async () => {
  const page = await browser({ threadId: null });
  await page.select();
  assert.equal(page.streams.length, 1);
  const first = page.streams[0]!;
  assert.match(first.url, /threadId=$/);
  first.emit('reset'); first.emit('reset');
  await page.refresh(999);
  assert.equal(page.streams.length, 1);
  await page.refresh(1);
  assert.equal(page.streams.length, 2);
  assert.equal(first.closed, true);
  await page.refresh(60000);
  assert.equal(page.streams.length, 2);
});

test('reset retains visible timeline and business messages during silent same-thread resync', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.select();
  const first = page.streams[0]!;
  first.open();
  assert.match(page.element('stream-status').textContent, /实时同步中/);
  assert.match(page.element('output').innerText, /Recovered answer/);
  first.emit('reset');
  await page.refresh(500);
  assert.match(page.element('history').innerText, /Business input/);
  assert.match(page.element('history').innerText, /Business output/);
  assert.equal(page.element('event-count').textContent, '1 条事件');
  assert.match(page.element('output').innerText, /Recovered answer/);
  assert.equal(page.element('page-error').hidden, true);
  assert.match(page.element('connection-text').textContent, /重连|重新读取/);
  assert.match(page.element('stream-status').textContent, /重连中/);
  assert.equal(first.closed, true);
  assert.equal(page.streams.length, 1);
  assert.equal(page.requests.filter(url => url === '/api/tasks/task').length, 1);

  first.onopen();
  assert.match(page.element('stream-status').textContent, /重连中/);
  first.onerror();
  first.emit('execution', { taskId: 'task', threadId: 'thread', key: 'late', turnId: 'turn', kind: 'agent_message', text: 'Closed stream answer', createdAt: 1 });
  assert.equal(page.element('event-count').textContent, '1 条事件');
  assert.doesNotMatch(page.element('output').innerText, /Closed stream answer/);
  assert.match(page.element('stream-status').textContent, /重连中/);

  await page.refresh(500);
  assert.equal(page.streams.length, 2);
  page.streams[1]!.open();
  assert.equal(page.element('page-error').hidden, true);
  assert.match(page.element('stream-status').textContent, /实时同步中/);
  assert.match(page.element('output').innerText, /Recovered answer/);
  assert.doesNotMatch(page.element('output').innerText, /Closed stream answer/);

  // When the retry detail reload actually returns unavailable, surface degraded guidance while retaining messages
  page.degrade();
  page.streams[1]!.emit('reset');
  await page.refresh(1000);
  assert.equal(page.element('page-error').hidden, false);
  assert.match(page.element('drawer-guidance-slot').innerText, /业务消息与诊断仍可查阅/);
  assert.match(page.element('output').innerText, /Recovered answer/);
  assert.match(page.element('history').innerText, /Business input/);
});

test('Thread rebind during reset recovery retains business facts while the new detail is loading', async () => {
  let detailReady = Promise.resolve(), releaseDetail = () => {};
  const page = await browser({ threadId: 'thread-a', beforeDetail: () => detailReady });
  await page.select();
  const first = page.streams[0]!;
  first.open();
  first.emit('reset');
  detailReady = new Promise<void>(resolve => { releaseDetail = resolve; });
  page.rebind('thread-b');
  const refresh = page.refresh(500);
  await new Promise<void>(resolve => setImmediate(resolve));
  try {
    assert.match(page.element('history').innerText, /Business input/);
    assert.match(page.element('history').innerText, /Business output/);
    assert.match(page.element('drawer-guidance-slot').innerText, /业务消息与诊断仍可查阅/);
    assert.equal(page.element('event-count').textContent, '0 条事件');
    assert.doesNotMatch(page.element('output').innerText, /Recovered answer/);
    assert.equal(page.element('page-error').hidden, false);
    assert.match(page.element('page-error').textContent, /重新读取/);
    first.onopen();
    first.emit('execution', { taskId: 'task', threadId: 'thread-a', key: 'late', turnId: 'turn', kind: 'agent_message', text: 'Previous Thread answer', createdAt: 1 });
    assert.equal(page.element('event-count').textContent, '0 条事件');
    assert.match(page.element('stream-status').textContent, /重连中/);
  } finally {
    releaseDetail();
    await refresh;
  }
  assert.match(page.streams[1]!.url, /threadId=thread-b/);
  assert.equal(page.element('event-count').textContent, '0 条事件');
  assert.match(page.element('history').innerText, /Business input/);
  page.recover();
  await page.refresh(1000);
  assert.equal(page.streams.length, 2);
  await page.refresh(1000);
  page.streams[2]!.open();
  assert.equal(page.element('page-error').hidden, true);
  assert.match(page.element('stream-status').textContent, /实时同步中/);
  assert.doesNotMatch(page.element('output').innerText, /Previous Thread answer/);
});

test('live item upserts retain at most five hundred visible timeline entries', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.select();
  const stream = page.streams[0]!;
  for (let index = 0; index < 510; index++) stream.emit('execution', { taskId: 'task', threadId: 'thread', key: String(index), turnId: 'turn', kind: 'agent_message', text: 'Message ' + index, createdAt: index });
  assert.equal(page.element('event-count').textContent, '500 条事件');
  stream.emit('execution', { taskId: 'task', threadId: 'thread', key: '509', turnId: 'turn', kind: 'agent_message', text: 'Updated message', createdAt: 509 });
  assert.equal(page.element('event-count').textContent, '500 条事件');
});

test('unavailable history after Thread rebind does not preserve the previous Thread timeline', async () => {
  const page = await browser({ threadId: 'thread-a' });
  await page.select();
  assert.equal(page.element('event-count').textContent, '1 条事件');
  page.rebind('thread-b');
  await page.refresh(1000);
  assert.equal(page.element('event-count').textContent, '0 条事件');
  assert.equal(page.element('page-error').hidden, false);
});

test('overview polling reads no task history before explicit task selection', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.refresh(1000);
  await page.refresh(1000);
  assert.deepEqual(page.requests, ['/api/snapshot', '/api/snapshot', '/api/snapshot']);
  assert.equal(page.streams.length, 0);
  assert.equal(page.controlStreams.length, 1);
  await page.select();
  assert.equal(page.requests.filter(url => url === '/api/tasks/task').length, 1);
  await page.refresh(1000);
  assert.equal(page.requests.filter(url => url === '/api/tasks/task').length, 1);
});

test('snapshot failures mark task status as last known while heartbeat age keeps advancing', async () => {
  const page = await browser({ threadId: 'thread', runtime: { pid: 10, status: 'running', lastSeenAt: 0, intervalMs: 1000 } });
  await page.select();
  assert.equal(page.element('runtime-status').textContent, '服务心跳正常');
  page.failSnapshot();
  await page.refresh(16000);
  assert.match(page.element('runtime-status').textContent, /服务心跳已过期/);
  assert.match(page.element('task-badge').textContent, /最后已知/);
  assert.match(page.element('page-error').textContent, /最后已知状态/);
  page.recoverSnapshot(); await page.refresh(1000);
  assert.doesNotMatch(page.element('task-badge').textContent, /最后已知/);
  assert.equal(page.element('page-error').hidden, true);
});

test('snapshot recovery restores the live connection indicator without reopening the selected Worker stream', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.select();
  const stream = page.streams[0]!;
  stream.open();
  page.failSnapshot();
  await page.refresh(1000);
  assert.match(page.element('connection-text').textContent, /数据不可用.*最后已知状态/);
  assert.match(page.element('connection-dot').className, /amber/);
  assert.match(page.element('task-badge').textContent, /最后已知/);
  assert.equal(page.element('page-error').hidden, false);
  assert.match(page.element('stream-status').textContent, /实时同步中/);

  page.recoverSnapshot();
  await page.refresh(1000);
  assert.equal(page.element('connection-text').textContent, '实时连接已建立');
  assert.match(page.element('connection-dot').className, /green/);
  assert.doesNotMatch(page.element('task-badge').textContent, /最后已知/);
  assert.equal(page.element('page-error').hidden, true);
  assert.equal(page.element('task-id').textContent, 'task');
  assert.match(page.element('output').innerText, /Recovered answer/);
  assert.match(page.element('stream-status').textContent, /实时同步中/);
  assert.equal(page.streams.length, 1);
  assert.equal(stream.closed, false);
  await page.refresh(1000);
  assert.equal(page.element('connection-text').textContent, '实时连接已建立');
});

test('SSE open and error events retain the stale snapshot warning until snapshot polling recovers', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.select();
  const stream = page.streams[0]!;
  page.failSnapshot();
  await page.refresh(1000);
  stream.open();
  assert.match(page.element('connection-text').textContent, /数据不可用.*最后已知状态/);
  assert.match(page.element('connection-dot').className, /amber/);
  assert.match(page.element('task-badge').textContent, /最后已知/);
  assert.equal(page.element('page-error').hidden, false);
  assert.match(page.element('stream-status').textContent, /实时同步中/);
  stream.disconnect();
  assert.match(page.element('connection-text').textContent, /数据不可用.*最后已知状态/);
  assert.match(page.element('stream-status').textContent, /重连中/);
  stream.open();
  assert.match(page.element('connection-text').textContent, /数据不可用.*最后已知状态/);

  page.recoverSnapshot();
  await page.refresh(1000);
  assert.equal(page.element('connection-text').textContent, '实时连接已建立');
  assert.equal(page.element('page-error').hidden, true);
});

test('successful snapshot polling keeps a reconnecting selected Worker amber until its SSE opens', async () => {
  const page = await browser({ threadId: 'thread' });
  await page.select();
  const stream = page.streams[0]!;
  stream.open();
  stream.disconnect();
  assert.match(page.element('stream-status').textContent, /重连中/);
  page.failSnapshot();
  await page.refresh(1000);
  page.recoverSnapshot();
  await page.refresh(1000);
  assert.match(page.element('connection-text').textContent, /正在重连/);
  assert.match(page.element('connection-dot').className, /amber/);
  assert.match(page.element('stream-status').textContent, /重连中/);
  assert.equal(page.element('page-error').hidden, true);
  assert.doesNotMatch(page.element('task-badge').textContent, /最后已知/);
  assert.equal(page.element('task-id').textContent, 'task');
  assert.equal(page.streams.length, 1);

  stream.open();
  assert.equal(page.element('connection-text').textContent, '实时连接已建立');
  assert.match(page.element('connection-dot').className, /green/);
  assert.match(page.element('stream-status').textContent, /实时同步中/);
  await page.refresh(1000);
  assert.equal(page.element('connection-text').textContent, '实时连接已建立');
});

test('selected detail ignores an execution event from a different Thread', async () => {
  const page = await browser({ threadId: 'thread' }); await page.select();
  const stream = page.streams[0]!;
  stream.emit('execution', { taskId: 'task', threadId: 'previous-thread', key: 'old', turnId: 'turn', kind: 'agent_message', text: 'Old Thread', createdAt: 1 });
  assert.equal(page.element('event-count').textContent, '1 条事件');
  stream.emit('execution', { taskId: 'task', threadId: 'thread', key: 'new', turnId: 'turn', kind: 'agent_message', text: 'Current Thread', createdAt: 2 });
  assert.equal(page.element('event-count').textContent, '2 条事件');
});
