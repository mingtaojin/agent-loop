import { testExecution } from './test-config.js';
import { SurfaceCodex, testProject, restoreSurface } from './coordinated-surfaces.js';
import { dispatchWorker } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Script, createContext, runInContext } from 'node:vm';
import { networkInterfaces } from 'node:os';
import { request } from 'node:http';
import { createConnection } from 'node:net';
import { test } from 'node:test';
import { z } from 'zod';
import { startDashboard } from '../src/dashboard/server.js';
import { dashboardCss, dashboardHtml, dashboardScript } from '../src/dashboard/page.js';
import { deriveActorOperational } from '../src/dashboard/view-model.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { configSchema } from '../src/config.js';
import { CodexAppServer } from './helpers/codex.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { executionEventSchema } from '../src/execution-events.js';
import { codexExecutionEvent } from '../src/adapters/codex-events.js';
import { FeishuFake, GitHubFake } from './fakes.js';

test('dashboard projects configured project coordinator and worker actors cleanly', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-project-'));
  const projectDir = join(root, 'projects', 'local'); await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({ execution: testExecution, dataDir: join(root, 'data'), projects: [testProject(projectDir)], feishu: { userOpenId: 'owner' } });
  const codex = new SurfaceCodex();
  const loop = new ControlPlaneRuntime(config, { codex, feishu: new FeishuFake(), github: new GitHubFake() });
  const dashboard = await startDashboard({ execution: loop.execution, dataDir: config.dataDir, port: 0 });
  t.after(async () => { await dashboard.close(); await loop.close(); await rm(root, { recursive: true, force: true }); });
  await restoreSurface(loop, { id: 'dashboard-project-input', chatId: 'private', chatType: 'p2p', senderId: 'owner',
    text: 'Inspect the local project', attachments: [], createdAt: Date.now() });
  const worker = loop.tasks().find(task => task.source.kind === 'dispatch'); assert.ok(worker);
  const response = await fetch(dashboard.url + '/api/snapshot'); assert.equal(response.status, 200);
  const snapshot = await response.json();
  const card = snapshot.tasks.find((item: { id: string }) => item.id === worker.id);
  assert.ok(card);
  assert.equal(card.threadId, worker.threadId);
  assert.equal(card.role, 'worker');
});

test('dashboard serves a read-only local page before the runtime database exists', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-empty-'));
  const dashboard = await startDashboard({ dataDir: join(root, 'not-created'), port: 0 });
  t.after(async () => { await dashboard.close(); await rm(root, { recursive: true, force: true }); });
  const page = await fetch(dashboard.url);
  const pageHtml = await page.text();
  assert.equal(page.status, 200); assert.match(pageHtml, /实时输出/);
  assert.match(pageHtml, /<meta\s+name="agent-loop-local-token"\s+content="[0-9a-f]{64}">/);
  assert.match(page.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  const data = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.deepEqual(data.tasks, []); assert.equal(data.runtime, null);
  assert.deepEqual(data.openDecisions, []);
  const emptyInbox = await (await fetch(dashboard.url + '/api/v1/inbox')).json();
  assert.deepEqual(emptyInbox, {
    access: { writable: true, channel: 'local_web' },
    openDecisions: [],
    recentDecisions: [],
    pendingNativeApprovals: [],
    businessTasks: [],
  });
  await assert.rejects(access(join(root, 'not-created')));
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { method: 'POST' })).status, 405);
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { headers: { origin: 'https://unrelated.example' } })).status, 403);
  const foreignHostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const call = request(dashboard.url + '/api/snapshot', { headers: { host: 'unrelated.example' } }, response => { response.resume(); resolve(response.statusCode); });
    call.on('error', reject); call.end();
  });
  assert.equal(foreignHostStatus, 403);
  assert.equal((await fetch(dashboard.url + '/api/tasks/missing')).status, 404);
  assert.equal((await fetch(dashboard.url + '/api/events?taskId=missing&after=NaN')).status, 400);
  assert.equal((await fetch(dashboard.url + '/app.css')).status, 200);
  assert.match((await fetch(dashboard.url + '/app.js')).headers.get('content-type') ?? '', /javascript/);
  assert.doesNotThrow(() => new Script(dashboardScript));
});

test('Scheme B UI ships read-only production markup, guards stale switches, preserves collapsed tool groups, and manages live-tail auto-follow', async () => {
  assert.doesNotMatch(dashboardScript, /innerHTML|outerHTML|insertAdjacentHTML/);
  assert.doesNotMatch(dashboardHtml, /\bstyle\s*=/);
  assert.doesNotMatch(dashboardHtml + dashboardScript, /btn-scheme|btn-live-sim|btn-stale-sim|btn-push-sample-log/);

  class DomElement {
    private _children: DomElement[] = [];
    private _text = '';
    className = '';
    value = '';
    hidden = false;
    open = false;
    type = '';
    href = '';
    target = '';
    rel = '';
    title = '';
    scrollTop = 0;
    scrollHeight = 600;
    clientHeight = 200;
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    attributes = new Map<string, string>();
    listeners = new Map<string, ((event?: unknown) => void)[]>();
    classList = {
      add: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(name); this.className = [...s].join(' '); },
      remove: (name: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(name); this.className = [...s].join(' '); },
      toggle: (name: string, force?: boolean) => {
        const s = new Set(this.className.split(/\s+/).filter(Boolean));
        const next = force !== undefined ? force : !s.has(name);
        if (next) s.add(name); else s.delete(name);
        this.className = [...s].join(' ');
      },
      contains: (name: string) => this.className.split(/\s+/).filter(Boolean).includes(name),
    };
    constructor(readonly tagName = '') {}
    private flatten(children: DomElement[]): DomElement[] {
      const result: DomElement[] = [];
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
    get childNodes(): MockNodeList<DomElement> {
      return new MockNodeList(this._children);
    }
    get textContent(): string {
      return this._children.length ? this._children.map(child => child.textContent).join('') : this._text;
    }
    set textContent(value: string) {
      this._text = String(value ?? '');
      this._children = [];
    }
    get innerText(): string {
      return this._children.length ? this._children.map(child => child.innerText).join('\n') : this._text;
    }
    append(...children: DomElement[]) { this._children.push(...this.flatten(children)); }
    replaceChildren(...children: DomElement[]) { this._text = ''; this._children = this.flatten(children); }
    setAttribute(name: string, value: string) { this.attributes.set(name, value); }
    getAttribute(name: string) { return this.attributes.get(name) ?? null; }
    removeAttribute(name: string) { this.attributes.delete(name); if (name === 'href') this.href = ''; }
    addEventListener(name: string, listener: (event?: unknown) => void) {
      const list = this.listeners.get(name) ?? [];
      list.push(listener);
      this.listeners.set(name, list);
    }
    dispatch(name: string, event?: unknown) {
      for (const listener of this.listeners.get(name) ?? []) listener(event);
    }
    scrollTo(opts: { top: number }) { this.scrollTop = opts.top; }
    descendants(): DomElement[] { return this._children.flatMap(child => [child, ...child.descendants()]); }
  }

  class FakeStream {
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readyState = 0;
    closed = false;
    onopen = () => {};
    onerror = () => {};
    listeners = new Map<string, (message: { data: string }) => void>();
    constructor(readonly url: string) { streams.push(this); }
    close() { this.closed = true; this.readyState = FakeStream.CLOSED; }
    open() { this.readyState = FakeStream.OPEN; this.onopen(); }
    addEventListener(name: string, listener: (message: { data: string }) => void) { this.listeners.set(name, listener); }
    emit(name: string, value: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(value) }); }
  }

  const streams: FakeStream[] = [];
  const elements = new Map<string, DomElement>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new DomElement('div'); elements.set(id, el); }
    return el;
  };

  const attentionOp = deriveActorOperational({
    role: 'worker',
    status: 'paused',
    executionStatus: 'interrupted',
    formalCompletion: 'open',
    reason: null,
    requests: [{ kind: 'approval', prompt: 'Approve DDL staging migration' }],
    recovery: { attempts: 0, lastError: null },
    chatId: 'oc_task_a',
    sourceUrl: 'https://github.com/org/repo/issues/42',
    interruptCards: [{ id: 'native:a', requestId: 'req-1', chatId: 'oc_task_a', cardId: 'IC-8821', status: 'pending', expiresAt: 1_900_000_000_000 }],
  });
  const runningOp = deriveActorOperational({
    role: 'worker',
    status: 'running',
    executionStatus: 'running',
    formalCompletion: 'open',
    reason: null,
    requests: [],
    recovery: { attempts: 0, lastError: null },
    chatId: 'oc_task_b',
  });

  const taskA = { id: 'worker-a', projectId: 'proj', role: 'worker', title: 'Worker A', status: 'paused', executionStatus: 'interrupted', threadId: 'thr-a', updatedAt: 100, operational: attentionOp, execution: { backend: 'codex', model: 'gpt-5.4', reasoningEffort: 'high' } };
  const taskB = { id: 'worker-b', projectId: 'proj', role: 'worker', title: 'Worker B', status: 'running', executionStatus: 'running', threadId: 'thr-b', updatedAt: 200, operational: runningOp, execution: { backend: 'agy', model: 'gemini-4-neon', reasoningEffort: 'high' } };

  let releaseA!: () => void;
  const gateA = new Promise<void>(resolve => { releaseA = resolve; });

  const context = createContext({
    document: {
      getElementById: getEl,
      createElement: (tag: string) => new DomElement(tag),
      createDocumentFragment: () => new DomElement('fragment'),
      querySelectorAll: () => new MockNodeList<DomElement>(),
      addEventListener() {},
      activeElement: null,
    },
    window: { addEventListener() {}, removeEventListener() {}, setInterval() {}, setTimeout() {}, clearTimeout() {}, innerWidth: 1440 },
    EventSource: FakeStream,
    fetch: async (url: string) => {
      if (url === '/api/snapshot') {
        return { ok: true, status: 200, json: async () => ({ tasks: [taskA, taskB], projects: [{ id: 'proj', name: 'App', directory: '/app', coordinatorTaskId: 'coord', members: [], tasks: [taskA, taskB] }], businessTasks: [], unassociatedWorkers: [taskA, taskB], now: 500, runtime: null, dataDir: '/data' }) };
      }
      if (url === '/api/tasks/worker-a') {
        await gateA;
        return { ok: true, status: 200, json: async () => ({ task: taskA, threadId: 'thr-a', cursor: 'ep:1', history: { kind: 'available' }, timeline: [{ id: 'ev-a', seq: 1, taskId: 'worker-a', threadId: 'thr-a', turnId: 'turn-a', type: 'NARRATIVE', label: 'Agent', text: 'Stale response from A', createdAt: 100 }], inputs: [], outputs: [], diagnostics: [] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          task: taskB,
          threadId: 'thr-b',
          cursor: 'ep:2',
          history: { kind: 'available' },
          timeline: [
            { id: 'ev-p1', seq: 0, taskId: 'worker-b', threadId: 'thr-b', turnId: 'turn-b1', type: 'PHASE', label: '本轮开始', text: 'inProgress', createdAt: 200 },
            { id: 'ev-b1', seq: 1, taskId: 'worker-b', threadId: 'thr-b', turnId: 'turn-b1', type: 'TOOL_CALL', label: '命令 · completed', text: '$ npm test', createdAt: 201 },
            { id: 'ev-b2', seq: 2, taskId: 'worker-b', threadId: 'thr-b', turnId: 'turn-b1', type: 'TOOL_CALL', label: '命令 · completed', text: '$ npm run check', createdAt: 202 },
            { id: 'ev-b3', seq: 3, taskId: 'worker-b', threadId: 'thr-b', turnId: 'turn-b1', type: 'NARRATIVE', label: 'AI 叙述', text: 'Checks passed for B', createdAt: 203 },
          ],
          inputs: [],
          outputs: [],
          diagnostics: [],
        }),
      };
    },
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));

  const firstSelect = runInContext('selectTask("worker-a")', context);
  await runInContext('selectTask("worker-b")', context);
  releaseA();
  await firstSelect;

  assert.equal(getEl('task-id').textContent, 'worker-b');
  assert.match(getEl('output').innerText, /Checks passed for B/);
  assert.match(getEl('output').innerText, /第 1 轮执行/);
  assert.match(getEl('output').innerText, /本轮执行中/);
  assert.doesNotMatch(getEl('output').innerText, /inProgress/);
  assert.doesNotMatch(getEl('output').innerText, /Stale response from A/);

  // Progressive disclosure debug panel defaults to hidden; turn debug ID hidden until toggled
  assert.equal(getEl('drawer-debug-panel').hidden, true);
  assert.equal(getEl('drawer-debug-toggle-btn').getAttribute('aria-expanded'), 'false');
  const turnDebugSpans = getEl('output').descendants().filter(el => el.classList.contains('turn-debug-id'));
  assert.ok(turnDebugSpans.length >= 1);
  assert.equal(turnDebugSpans.every(el => el.hidden), true);

  getEl('drawer-debug-toggle-btn').dispatch('click');
  assert.equal(getEl('drawer-debug-panel').hidden, false);
  assert.equal(getEl('drawer-debug-toggle-btn').getAttribute('aria-expanded'), 'true');
  assert.equal(turnDebugSpans.every(el => el.hidden === false), true);
  assert.match(getEl('debug-turn-chip').textContent, /turn-b1/);
  assert.match(getEl('debug-state-chip').textContent, /inProgress/);
  getEl('drawer-debug-toggle-btn').dispatch('click');
  assert.equal(getEl('drawer-debug-panel').hidden, true);

  assert.match(dashboardCss, /\.tool-sum-label\s*\{[^}]*white-space:\s*nowrap;[^}]*flex-shrink:\s*0;/s);
  const toolGroupsBefore = getEl('output').descendants().filter(el => el.classList.contains('tool-group'));
  assert.equal(toolGroupsBefore.length, 1);
  assert.equal(toolGroupsBefore[0]!.open, false);
  const toolSumLabel = toolGroupsBefore[0]!.descendants().find(el => el.classList.contains('tool-sum-label'));
  assert.ok(toolSumLabel);
  assert.equal(toolSumLabel.textContent, '已折叠 2 次工具调用');
  toolGroupsBefore[0]!.open = true;
  toolGroupsBefore[0]!.dispatch('toggle');

  const activeStream = streams.at(-1)!;
  activeStream.open();

  const outputEl = getEl('output');
  outputEl.scrollHeight = 800;
  outputEl.clientHeight = 200;
  outputEl.scrollTop = 100;
  outputEl.dispatch('scroll');
  assert.equal(getEl('jump-latest-btn').hidden, false);
  assert.match(getEl('follow-pill').textContent, /已暂停跟底/);

  activeStream.emit('execution', { taskId: 'worker-b', threadId: 'thr-b', key: 'live-1', turnId: 'turn-b1', kind: 'agent_message', label: 'Agent', text: 'Streaming line 1', createdAt: 204 });
  activeStream.emit('execution', { taskId: 'worker-b', threadId: 'thr-b', key: 'live-2', turnId: 'turn-b1', kind: 'agent_message', text: 'Streaming line 2', createdAt: 205 });

  assert.equal(getEl('jump-latest-count').hidden, false);
  assert.equal(getEl('jump-latest-count').textContent, '2 条新输出');
  const toolGroupsAfter = getEl('output').descendants().filter(el => el.classList.contains('tool-group'));
  assert.equal(toolGroupsAfter.length, 1);
  assert.equal(toolGroupsAfter[0]!.open, true);

  activeStream.emit('execution', { taskId: 'worker-b', threadId: 'thr-b', key: 'live-1', turnId: 'turn-b1', kind: 'agent_message', label: 'Agent', text: 'Streaming line 1 revised', createdAt: 204 });
  assert.match(getEl('output').innerText, /Streaming line 1 revised/);

  const outputChildrenBeforePoll = Array.from(outputEl.childNodes);
  await runInContext('refresh()', context);
  assert.deepEqual(Array.from(outputEl.childNodes), outputChildrenBeforePoll);

  getEl('jump-latest-btn').dispatch('click');
  assert.equal(getEl('jump-latest-btn').hidden, true);
  assert.equal(getEl('jump-latest-count').hidden, true);
  assert.match(getEl('follow-pill').textContent, /粘底追踪中/);
  assert.equal(outputEl.scrollTop, outputEl.scrollHeight);

  await runInContext('selectTask("worker-a")', context);
  const guidanceSlot = getEl('drawer-guidance-slot');
  assert.match(guidanceSlot.innerText, /Approve DDL staging migration/);
  assert.match(guidanceSlot.innerText, /IC-8821/);
  assert.match(guidanceSlot.innerText, /只读边界/);
  const buttons = guidanceSlot.descendants().filter(el => el.tagName === 'button').map(el => el.textContent);
  assert.ok(buttons.every(label => !/批准|驳回|派发|重试/.test(label)));
  const links = guidanceSlot.descendants().filter(el => el.tagName === 'a').map(el => el.href);
  assert.ok(links.includes('https://applink.feishu.cn/client/chat/open?openChatId=oc_task_a'));
  assert.ok(links.includes('https://github.com/org/repo/issues/42'));
});

test('group and dashboard titles share normalization while persisted dispatch prompt stays original', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-title-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const feishu = new FeishuFake();
  const groupTitles = new Map<string, string>();
  const ensureGroup = feishu.ensureGroup.bind(feishu);
  feishu.ensureGroup = async input => { groupTitles.set(input.taskId, input.title); return ensureGroup(input); };
  const loop = new ControlPlaneRuntime(config, { codex: new SurfaceCodex(), feishu, github: new GitHubFake() });
  const dashboard = await startDashboard({ dataDir: root, port: 0 });
  t.after(async () => { await dashboard.close(); await loop.close(); await rm(root, { recursive: true, force: true }); });
  const cases = [
    { text: ' \nAnalyze the recording  ', title: 'Analyze the recording' },
    { text: 'First line\nSecond line', title: 'First line Second line' },
    { text: 'x'.repeat(220), title: 'x'.repeat(220) },
  ];
  const created = [];
  for (const [index, input] of cases.entries()) {
    const worker = await dispatchWorker(loop, input.text, { requestId: `title-${index}`, openGroup: true });
    created.push({ worker, input });
  }
  const response = await fetch(dashboard.url + '/api/snapshot'); assert.equal(response.status, 200);
  const snapshot = await response.json();
  for (const { worker, input } of created) {
    const task = loop.store.actors.task(worker.id); assert.equal(task.source.kind, 'dispatch');
    if (task.source.kind === 'dispatch') assert.equal(task.source.prompt, input.text);
    assert.equal(groupTitles.get(task.id), input.title.slice(0, 100));
    const projected = snapshot.tasks.find((item: { id: string }) => item.id === task.id); assert.ok(projected);
    assert.equal(projected.title, input.title.slice(0, 200));
  }
});

test('real adapter through transient feed to SSE streams partial text, tools and capacity errors, resumes and isolates tasks', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-live-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const codex = new CodexAppServer({ command: [process.execPath, resolve('test/fixtures/debug-codex.mjs')], approvalPolicy: 'never', sandbox: 'read-only', requestTimeoutMs: 2000 });
  const feishu = new FeishuFake();
  const loop = new ControlPlaneRuntime(config, { codex, feishu, github: new GitHubFake() });
  const dashboard = await startDashboard({ execution: loop.execution, dataDir: root, port: 0 });
  const abort = new AbortController();
  t.after(async () => { abort.abort(); await dashboard.close(); await loop.close(); await rm(root, { recursive: true, force: true }); });
  const message = (id: string, text: string, chatId = 'private', chatType: 'p2p' | 'group' = 'p2p') => ({ id, text, chatId, chatType, senderId: 'owner', attachments: [], createdAt: Date.now() });
  const initialCursor = loop.execution.cursor;
  await restoreSurface(loop, message('one', 'First task')); await loop.tick();
  await restoreSurface(loop, message('two', '<img src=x onerror=alert(1)>')); await loop.tick();
  const [first, second] = loop.tasks().filter(task => task.source.kind === 'dispatch'); assert.ok(first?.threadId && first.chatId && second?.threadId);
  assert.throws(() => new ControlPlaneStore(root), /已有 Agent Loop/);
  const initial = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(initial.tasks.length, 3);
  const response = await fetch(dashboard.url + '/api/events?taskId=' + first.id + '&after=' + encodeURIComponent(initialCursor), { signal: abort.signal });
  assert.equal(response.status, 200); assert.ok(response.body);
  const reader = response.body.getReader();
  const chunk = await reader.read();
  const raw = new TextDecoder().decode(chunk.value);
  assert.match(raw, /agent_delta/); assert.match(raw, /tool_start/); assert.doesNotMatch(raw, /tool_output/); assert.match(raw, /Selected model is at capacity/);
  assert.doesNotMatch(raw, /private reasoning/);
  assert.ok(!raw.includes(second.threadId));
  const before = loop.execution.current(first.id);
  assert.equal(before.some(event => event.kind === 'agent_message'), false);
  assert.equal(before.some(event => event.kind === 'turn_end'), false);
  assert.equal(loop.store.actors.task(first.id).status, 'running');
  const resumeCursor = loop.execution.cursor;
  await restoreSurface(loop, message('finish', 'finish', first.chatId, 'group')); await loop.tick();
  const events = loop.execution.current(first.id);
  assert.equal(events.filter(event => event.kind === 'agent_message').length, 1);
  assert.equal(events.at(-1)?.kind, 'turn_end');
  assert.equal(events.find(event => event.kind === 'agent_message')?.text, '正在检查运行状态，校验已完成。');
  assert.equal(feishu.sent.some(item => item.text.includes('Selected model is at capacity')), false);
  const cursor = before.at(-1)?.seq; assert.ok(cursor);
  const resumed = await fetch(dashboard.url + '/api/events?taskId=' + first.id, { headers: { 'Last-Event-ID': resumeCursor }, signal: abort.signal });
  assert.ok(resumed.body);
  const resumedChunk = await resumed.body.getReader().read();
  const resumedRaw = new TextDecoder().decode(resumedChunk.value);
  const resumedEvents = resumedRaw.split('\n').filter(line => line.startsWith('data: ')).map(line => executionEventSchema.extend({ seq: z.number(), taskId: z.string() }).parse(JSON.parse(line.slice(6))));
  assert.ok(resumedEvents.length > 0);
  assert.ok(resumedEvents.every(event => event.seq > cursor && event.taskId === first.id));
  assert.equal(resumedEvents.at(-1)?.kind, 'turn_end');
  assert.equal((await (await fetch(dashboard.url + '/api/tasks/' + first.id)).json()).outputs.some((row: { text: string }) => row.text === '正在检查运行状态，校验已完成。'), true);
  assert.equal(loop.store.actors.task(second.id).status, 'running');
});

test('debug event projection excludes untrusted protocol configuration and private reasoning', () => {
  assert.equal(codexExecutionEvent('thread/started', { thread: { developerInstructions: 'secret' } }), null);
  assert.equal(codexExecutionEvent('item/reasoning/textDelta', { threadId: 't', turnId: 'u', delta: 'private' }), null);
  assert.equal(codexExecutionEvent('item/agentMessage/delta', { threadId: 't', turnId: 'u', delta: 42 }), null);
  const value = codexExecutionEvent('error', { threadId: 't', turnId: 'u', willRetry: false, error: { message: 'capacity', sensitiveField: 'secret' }, secret: 'not exported' });
  assert.ok(value); assert.equal(value.kind, 'error');
  assert.doesNotMatch(JSON.stringify(value), /secret/);
  assert.equal(configSchema.parse({ execution: testExecution, feishu: { userOpenId: 'owner' } }).dashboard.port, 8787);
  assert.equal(configSchema.parse({ execution: testExecution, feishu: { userOpenId: 'owner' } }).dashboard.host, '0.0.0.0');
  assert.equal(z.number().parse(value.createdAt) > 0, true);
});

test('dashboard close is idempotent and terminates active SSE and incomplete HTTP connections', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-close-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const loop = new ControlPlaneRuntime(config, { codex: new SurfaceCodex(), feishu: new FeishuFake(), github: new GitHubFake() });
  const dashboard = await startDashboard({ dataDir: root, port: 0 });
  t.after(async () => { await dashboard.close(); await loop.close(); await rm(root, { recursive: true, force: true }); });
  await restoreSurface(loop, { id: 'shutdown-task', chatId: 'private', chatType: 'p2p', senderId: 'owner', text: 'Inspect shutdown', attachments: [], createdAt: Date.now() });
  const task = loop.tasks()[0]; assert.ok(task);
  const response = await new Promise<import('node:http').IncomingMessage>((done, reject) => {
    const call = request(dashboard.url + '/api/events?taskId=' + task.id, done);
    call.on('error', reject); call.end();
  });
  assert.equal(response.statusCode, 200); response.resume();
  const streamClosed = once(response, 'close');
  const socket = createConnection({ host: '127.0.0.1', port: Number(new URL(dashboard.url).port) });
  t.after(() => socket.destroy());
  await once(socket, 'connect');
  socket.write('GET / HTTP/1.1\r\n');
  const socketClosed = new Promise<void>((done, reject) => {
    socket.once('close', () => done());
    socket.once('error', error => { if (!('code' in error && error.code === 'ECONNRESET')) reject(error); });
  });
  const closing = dashboard.close();
  assert.equal(dashboard.close(), closing);
  await closing; await streamClosed; await socketClosed;
  assert.equal(dashboard.close(), closing); await dashboard.close();
  const restarted = await startDashboard({ dataDir: root, port: Number(new URL(dashboard.url).port) });
  try { assert.equal((await fetch(restarted.url + '/api/snapshot')).status, 200); }
  finally { await restarted.close(); }
});

test('wildcard dashboard binding accepts interface addresses and still rejects unrelated origins and hosts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-network-'));
  const dashboard = await startDashboard({ dataDir: root, port: 0, host: '0.0.0.0' });
  t.after(async () => { await dashboard.close(); await rm(root, { recursive: true, force: true }); });
  assert.match(dashboard.listenAddress, /^0\.0\.0\.0:/);
  const port = new URL(dashboard.url).port;
  assert.equal((await fetch(dashboard.url)).status, 200);
  const address = Object.values(networkInterfaces()).flatMap(addresses => addresses ?? []).find(item => item.family === 'IPv4' && !item.internal);
  if (address) {
    const networkUrl = 'http://' + address.address + ':' + port;
    const lanHtml = await (await fetch(networkUrl + '/')).text();
    assert.doesNotMatch(lanHtml, /agent-loop-local-token/);
    const lanInbox = await (await fetch(networkUrl + '/api/v1/inbox')).json();
    assert.deepEqual(lanInbox.access, { writable: false, channel: null });
    assert.equal((await fetch(networkUrl + '/api/snapshot', { headers: { origin: networkUrl } })).status, 200);
    assert.ok(dashboard.networkUrls.includes(networkUrl));
  }
  assert.equal((await fetch(dashboard.url + '/api/snapshot', { headers: { origin: 'http://unrelated.example' } })).status, 403);
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const call = request(dashboard.url, { headers: { host: 'unrelated.example:' + port } }, response => { response.resume(); resolve(response.statusCode); });
    call.on('error', reject); call.end();
  });
  assert.equal(status, 403);
});

test('SSE stream resets only the task that suffered a gap and leaves other open task streams connected', { timeout: 5000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-dashboard-sse-iso-'));
  const config = configSchema.parse({ execution: testExecution, dataDir: root, projects: [testProject(root)], feishu: { userOpenId: 'owner' } });
  const loop = new ControlPlaneRuntime(config, { codex: new SurfaceCodex(), feishu: new FeishuFake(), github: new GitHubFake() });
  const dashboard = await startDashboard({ execution: loop.execution, dataDir: root, port: 0 });
  t.after(async () => { await dashboard.close(); await loop.close(); await rm(root, { recursive: true, force: true }); });
  await restoreSurface(loop, { id: 'm1', chatId: 'private', chatType: 'p2p', senderId: 'owner', text: 'Task one', attachments: [], createdAt: Date.now() });
  await loop.tick();
  const [taskA, taskB] = loop.tasks();
  assert.ok(taskA?.threadId && taskB?.threadId);

  const cursor = loop.execution.cursor;
  let rawA = '';
  let closedA = false;
  const reqA = request(`${dashboard.url}/api/events?taskId=${encodeURIComponent(taskA.id)}&after=${encodeURIComponent(cursor)}&threadId=${encodeURIComponent(taskA.threadId)}`);
  t.after(() => reqA.destroy());
  const resA = await new Promise<import('node:http').IncomingMessage>((done, reject) => {
    reqA.once('response', done); reqA.once('error', reject); reqA.end();
  });
  resA.setEncoding('utf8');
  resA.on('data', chunk => { rawA += chunk; });
  resA.on('end', () => { closedA = true; });
  await new Promise<void>(done => {
    const check = () => (rawA.includes('retry:') ? done() : setTimeout(check, 5));
    check();
  });

  // A gap on taskB must NOT reset or close taskA's stream
  loop.execution.publish(taskB.id, { threadId: taskB.threadId, turnId: 'turn-b', itemId: 'item-b', kind: 'agent_delta', label: 'Agent', text: 'orphan', createdAt: Date.now() });
  loop.execution.publish(taskA.id, { threadId: taskA.threadId, turnId: 'turn-a', itemId: 'item-a', kind: 'agent_message', label: 'Agent', text: 'still alive', createdAt: Date.now() });
  await new Promise<void>(done => {
    const deadline = Date.now() + 1000;
    const check = () => (rawA.includes('still alive') || closedA || Date.now() > deadline ? done() : setTimeout(check, 5));
    check();
  });
  assert.equal(closedA, false, 'taskB gap must not close taskA SSE stream');
  assert.doesNotMatch(rawA, /event: reset/);
  assert.match(rawA, /still alive/);

  // A gap on taskA itself MUST reset and close taskA's stream
  const endedA = once(resA, 'end');
  loop.execution.publish(taskA.id, { threadId: taskA.threadId, turnId: 'turn-a', itemId: 'item-a2', kind: 'agent_delta', label: 'Agent', text: 'orphan-a', createdAt: Date.now() });
  await endedA;
  assert.match(rawA, /event: reset/);
});
