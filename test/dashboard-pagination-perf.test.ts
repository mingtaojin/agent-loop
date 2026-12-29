import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { startDashboard } from '../src/dashboard/server.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { dashboardScript } from '../src/dashboard/page.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { MockNodeList } from './helpers/dom-node-list.js';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('actor 4-way reverse cursor pagination traverses full history without gaps or duplicates, supports attachments and rejects invalid cursors', async () => {
  const dataDir = createTempDir('agent-loop-dash-page-');
  const store = new ControlPlaneStore(dataDir);
  try {
    store.projects.ensureProjectRow({
      id: 'proj-a',
      name: 'Project A',
      directory: dataDir,
      repositories: [],
      instructions: '',
    });
    const coord = store.actors.createCoordinator({
      id: 'coord-a',
      projectId: 'proj-a',
      sourceId: 'project:proj-a:coordinator',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Coordinator A',
      createdAt: 1_000,
    });
    store.actors.saveTask({
      ...coord,
      threadId: 'thr-coord-a',
      threadBackend: 'agy',
      threadNode: 'local',
      chatId: 'chat-a',
      status: 'idle',
      executionStatus: 'idle',
      updatedAt: 1_000,
    });
    const worker = store.actors.createWorker({
      id: 'worker-1',
      projectId: 'proj-a',
      sourceId: 'dispatch:proj-a:w1',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Worker One',
      dispatchedAt: 1_050,
      dispatchRequestId: 'req-w1',
      dispatchedByActorId: 'coord-a',
      capability: { backend: 'agy', model: 'gemini', reasoningEffort: 'high' },
      placement: { kind: 'bound', node: 'local' },
      createdAt: 1_050,
    });
    store.actors.saveTask({
      ...worker,
      threadId: 'thr-w1',
      threadBackend: 'agy',
      threadNode: 'local',
      status: 'idle',
      executionStatus: 'idle',
      updatedAt: 1_050,
    });

    for (let i = 1; i <= 10; i++) {
      const ts = 2_000 + i * 100;
      store.mailbox.receive('coord-a', {
        id: `in-${i}`,
        chatId: 'chat-a',
        senderId: 'user-1',
        text: `User message ${i}`,
        attachments: i === 5 ? [{ key: 'att-5', kind: 'file', name: 'spec-v2.pdf' }] : [],
        createdAt: ts,
        chatType: 'group',
      }, 'user');
    }
    for (let i = 1; i <= 8; i++) {
      const ts = 2_050 + i * 100;
      store.mailbox.receive('worker-1', {
        id: `sent-${i}`,
        chatId: '',
        senderId: 'coord-a',
        text: `Dispatch note ${i}`,
        attachments: [],
        createdAt: ts,
        chatType: 'p2p',
      }, 'source', { kind: 'agent_message', projectId: 'proj-a', fromTaskId: 'coord-a', toTaskId: 'worker-1', requestId: `req-sent-${i}`, references: [], sources: [] });
    }
    for (let i = 1; i <= 8; i++) {
      store.outbox.enqueueGroupMessage('coord-a', `Group report ${i}`, {
        request_id: `grp-req-${i}`,
        project_id: 'proj-a',
        chat_id: 'chat-a',
        generation: 1,
      });
    }
    for (let i = 1; i <= 10; i++) {
      const ts = 2_025 + i * 100;
      store.actors.recordExecutionEvent('coord-a', { backend: 'agy', node: 'local' }, {
        threadId: 'thr-coord-a',
        turnId: `turn-${i}`,
        itemId: `item-${i}`,
        kind: 'agent_message',
        label: 'Agent',
        text: `Exec answer ${i}`,
        createdAt: ts,
      });
    }

    const dashboard = await startDashboard({ dataDir, host: '127.0.0.1', port: 0 });
    try {
      const badRes = await fetch(`${dashboard.url}/api/tasks/coord-a/history?before=not-valid-base64!!!`);
      assert.equal(badRes.status, 400);

      const firstRes = await fetch(`${dashboard.url}/api/tasks/coord-a`, {
        headers: { 'X-Dashboard-Limit': '7', 'X-Dashboard-Compact': '1' },
      });
      assert.equal(firstRes.status, 200);
      const firstPage = await firstRes.json() as any;
      assert.equal(firstPage.pageInfo.hasMore, true);
      assert.equal(typeof firstPage.pageInfo.nextCursor, 'string');
      assert.equal(firstPage.inputs.length, 0, 'compact=1 omits redundant inputs array');
      assert.equal(firstPage.outputs.length, 0, 'compact=1 omits redundant outputs array');

      const allMsgIds: string[] = firstPage.messages.map((m: any) => m.id);
      const allEvIds: string[] = firstPage.timeline.map((e: any) => e.id);
      const allMsgs: any[] = [...firstPage.messages];
      let cursor: string | null = firstPage.pageInfo.nextCursor;
      let pages = 1;

      while (cursor) {
        pages++;
        assert.ok(pages <= 20, 'pagination must terminate cleanly');
        const res = await fetch(`${dashboard.url}/api/tasks/coord-a/history?before=${encodeURIComponent(cursor)}&limit=7`);
        assert.equal(res.status, 200);
        const page = await res.json() as any;
        const pageMsgIds = page.messages.map((m: any) => m.id);
        const pageEvIds = page.timeline.map((e: any) => e.id);
        for (const id of pageMsgIds) assert.ok(!allMsgIds.includes(id), `duplicate message id across pages: ${id}`);
        for (const id of pageEvIds) assert.ok(!allEvIds.includes(id), `duplicate event id across pages: ${id}`);
        allMsgIds.unshift(...pageMsgIds);
        allEvIds.unshift(...pageEvIds);
        allMsgs.unshift(...page.messages);
        cursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      }

      assert.equal(allMsgIds.length, 26, 'all 10 inbound + 8 sent + 8 explicit_group messages traversed');
      assert.equal(allEvIds.length, 10, 'all 10 execution events traversed');

      const withAttachment = allMsgs.find(m => m.id === 'in-5');
      assert.ok(withAttachment, 'in-5 must be present');
      assert.deepEqual(withAttachment.attachments, [{ name: 'spec-v2.pdf', kind: 'file' }]);

      const fullRes = await fetch(`${dashboard.url}/api/tasks/coord-a`);
      const full = await fullRes.json() as any;
      const fullExecTimeline = full.timeline.filter((e: any) => e.type !== 'INPUT');
      assert.equal(full.messages.length, 26);
      assert.equal(fullExecTimeline.length, 10);
      assert.deepEqual(allMsgIds, full.messages.map((m: any) => m.id));
      assert.deepEqual(allEvIds, fullExecTimeline.map((e: any) => e.id));
      for (let i = 1; i < allMsgs.length; i++) {
        assert.ok(allMsgs[i]!.createdAt >= allMsgs[i - 1]!.createdAt, 'messages are monotonically ordered by createdAt');
      }
    } finally {
      await dashboard.close();
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('workbench snapshot view, ETag 304 caching, write invalidation, and business task history cursor pagination', async () => {
  const dataDir = createTempDir('agent-loop-dash-etag-');
  const store = new ControlPlaneStore(dataDir);
  try {
    store.projects.ensureProjectRow({
      id: 'proj-b',
      name: 'Project B',
      directory: dataDir,
      repositories: [],
      instructions: '',
    });
    const coordB = store.actors.createCoordinator({
      id: 'coord-b',
      projectId: 'proj-b',
      sourceId: 'project:proj-b:coordinator',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Coord B',
      createdAt: 1_000,
    });
    store.actors.saveTask({
      ...coordB,
      threadId: 'thr-cb',
      threadBackend: 'agy',
      threadNode: 'local',
      chatId: 'chat-b',
      status: 'idle',
      executionStatus: 'idle',
      updatedAt: 1_000,
    });
    const { businessTask: biz } = store.projects.createBusinessTask({
      projectId: 'proj-b',
      coordinatorTaskId: 'coord-b',
      title: 'Optimize dashboard pagination',
      source: { kind: 'manual', createdAt: 1_050 },
      now: 1_050,
    });
    const workerB = store.actors.createWorker({
      id: 'worker-b1',
      projectId: 'proj-b',
      sourceId: 'dispatch:proj-b:wb1',
      contextDirectory: dataDir,
      skillPath: '',
      prompt: 'Worker B1',
      dispatchedAt: 1_100,
      dispatchRequestId: 'req-wb1',
      dispatchedByActorId: 'coord-b',
      businessTaskId: biz.id,
      capability: { backend: 'agy', model: 'gemini', reasoningEffort: 'high' },
      placement: { kind: 'bound', node: 'local' },
      createdAt: 1_100,
    });
    store.actors.saveTask({
      ...workerB,
      threadId: 'thr-wb1',
      threadBackend: 'agy',
      threadNode: 'local',
      status: 'running',
      executionStatus: 'running',
      updatedAt: 1_100,
    });
    store.projects.assignBusinessTask('proj-b', biz.id, 'worker-b1', 'coord-b');

    for (let i = 1; i <= 15; i++) {
      store.actors.recordExecutionEvent('worker-b1', { backend: 'agy', node: 'local' }, {
        threadId: 'thr-wb1',
        turnId: 'turn-b1',
        itemId: `w-item-${i}`,
        kind: 'agent_message',
        label: 'Agent',
        text: `Worker progress #${i}`,
        createdAt: 2_000 + i * 50,
      });
    }

    const execution = new LiveExecution();
    let invalidatedWriteCount = 0;
    const dashboard = await startDashboard({
      dataDir,
      host: '127.0.0.1',
      port: 0,
      execution,
      commands: {
        async respondApproval() { throw new Error('unused'); },
        async controlActor() { throw new Error('unused'); },
        async setBusinessTaskLifecycle() { throw new Error('unused'); },
        async respondDecision() { throw new Error('unused'); },
        async sendWorkerMessage() { throw new Error('unused'); },
        async updateReasoningEffort() { throw new Error('unused'); },
        async upsertProjectRule() { throw new Error('unused'); },
        async archiveProjectRule() { throw new Error('unused'); },
        async sendCoordinatorMessage(input) {
          invalidatedWriteCount++;
          store.mailbox.receive('coord-b', {
            id: `dashboard:${invalidatedWriteCount}`,
            chatId: 'chat-b',
            senderId: 'dashboard',
            text: input.text,
            attachments: [],
            createdAt: Date.now(),
            chatType: 'group',
          }, 'user');
          return {
            accepted: true as const,
            duplicate: false,
            projectId: input.projectId,
            coordinatorTaskId: 'coord-b',
            businessTaskId: input.businessTaskId ?? null,
            inputId: `dashboard:${invalidatedWriteCount}`,
            status: 'accepted',
            interrupted: false,
            mirrored: false,
          };
        },
      },
    });
    try {
      const snap1 = await fetch(`${dashboard.url}/api/snapshot`, {
        headers: { 'X-Dashboard-View': 'workbench' },
      });
      assert.equal(snap1.status, 200);
      const etag1 = snap1.headers.get('etag');
      assert.ok(etag1 && etag1.includes('snap:workbench:'));
      assert.ok(Number(snap1.headers.get('x-dashboard-now')) > 0);
      const body1 = await snap1.json() as any;
      assert.equal(body1.projects.length, 1);
      assert.deepEqual(body1.projects[0].tasks, [], 'workbench view strips duplicated nested project.tasks');

      const snap304 = await fetch(`${dashboard.url}/api/snapshot`, {
        headers: { 'X-Dashboard-View': 'workbench', 'If-None-Match': etag1 },
      });
      assert.equal(snap304.status, 304);
      assert.equal(await snap304.text(), '');
      assert.ok(Number(snap304.headers.get('x-dashboard-now')) > 0);

      const postRes = await fetch(`${dashboard.url}/api/projects/proj-b/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'k-1' },
        body: JSON.stringify({ text: 'ping', mirrorToFeishu: false, interruptCurrentTurn: false }),
      });
      assert.equal(postRes.status, 200);
      const snapAfterWrite = await fetch(`${dashboard.url}/api/snapshot`, {
        headers: { 'X-Dashboard-View': 'workbench', 'If-None-Match': etag1 },
      });
      assert.equal(snapAfterWrite.status, 200);
      assert.notEqual(snapAfterWrite.headers.get('etag'), etag1);

      const badBizCursor = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}/history?before=bad`);
      assert.equal(badBizCursor.status, 400);

      const bizFirst = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`, {
        headers: { 'X-Dashboard-Limit': '6' },
      });
      assert.equal(bizFirst.status, 200);
      const bizDetail = await bizFirst.json() as any;
      assert.equal(bizDetail.timeline.length, 6);
      assert.equal(bizDetail.pageInfo.hasMore, true);

      const seenIds = new Set<string>(bizDetail.timeline.map((e: any) => e.id));
      let nextBizCursor: string | null = bizDetail.pageInfo.nextCursor;
      while (nextBizCursor) {
        const res = await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}/history?before=${encodeURIComponent(nextBizCursor)}&limit=6`);
        assert.equal(res.status, 200);
        const page = await res.json() as any;
        for (const item of page.timeline) {
          assert.ok(!seenIds.has(item.id), `duplicate business timeline entry: ${item.id}`);
          seenIds.add(item.id);
        }
        nextBizCursor = page.pageInfo.hasMore ? page.pageInfo.nextCursor : null;
      }

      const fullBiz = await (await fetch(`${dashboard.url}/api/business-tasks/${encodeURIComponent(biz.id)}`)).json() as any;
      assert.equal(seenIds.size, fullBiz.timeline.length, 'paginated traversal covers full business timeline');
    } finally {
      await dashboard.close();
    }
  } finally {
    store.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test('frontend UI supports upward history prepend without losing history on poll, AbortController stale-switch guard, lazy collapsed tool groups, ETag 304 polling, and archived pagination', async () => {
  class MockEl {
    private _children: MockEl[] = [];
    private _text = '';
    id = '';
    className = '';
    value = '';
    hidden = false;
    disabled = false;
    checked = true;
    open = false;
    type = '';
    href = '';
    target = '';
    rel = '';
    title = '';
    placeholder = '';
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
    private flatten(children: MockEl[]): MockEl[] {
      const out: MockEl[] = [];
      for (const child of children) {
        if (child.tagName === 'fragment') {
          out.push(...child._children);
          child._children = [];
        } else {
          out.push(child);
        }
      }
      return out;
    }
    get childNodes(): MockNodeList<MockEl> { return new MockNodeList(this._children); }
    get firstElementChild(): MockEl | null { return this._children[0] ?? null; }
    get lastElementChild(): MockEl | null { return this._children.at(-1) ?? null; }
    get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
    set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
    get innerText(): string { return this._children.length ? this._children.map(c => c.innerText).join('\n') : this._text; }
    append(...children: MockEl[]) { this._children.push(...this.flatten(children)); }
    prepend(...children: MockEl[]) {
      const flat = this.flatten(children);
      this._children.unshift(...flat);
      this.scrollHeight += flat.length * 100;
    }
    replaceChildren(...children: MockEl[]) { this._text = ''; this._children = this.flatten(children); }
    addEventListener(name: string, fn: (event?: unknown) => void) {
      const list = this.listeners.get(name) ?? [];
      list.push(fn);
      this.listeners.set(name, list);
    }
    dispatch(name: string, event: unknown = {}) {
      for (const fn of this.listeners.get(name) ?? []) fn(event);
    }
    click() { this.dispatch('click'); }
    setAttribute(k: string, v: string) { this.attributes.set(k, v); }
    removeAttribute(k: string) { this.attributes.delete(k); }
    scrollIntoView() {}
    focus() {}
    descendants(): MockEl[] {
      const out: MockEl[] = [];
      for (const c of this._children) { out.push(c, ...c.descendants()); }
      return out;
    }
    querySelectorAll(sel: string): MockNodeList<MockEl> {
      const all = this.descendants();
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return new MockNodeList(all.filter(el => el.classList.contains(cls)));
      }
      return new MockNodeList(all);
    }
  }

  const elements = new Map<string, MockEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) { el = new MockEl('div'); el.id = id; elements.set(id, el); }
    return el;
  };
  const streams: Array<{ url: string; close(): void; open(): void; emit(name: string, data: unknown): void }> = [];
  class MockEventSource {
    onopen = () => {};
    onerror = () => {};
    listeners = new Map<string, (ev: { data: string; lastEventId?: string }) => void>();
    constructor(readonly url: string) { streams.push(this); }
    close() {}
    open() { this.onopen(); }
    addEventListener(name: string, fn: (ev: { data: string; lastEventId?: string }) => void) { this.listeners.set(name, fn); }
    emit(name: string, data: unknown) { this.listeners.get(name)?.({ data: JSON.stringify(data) }); }
  }

  const coordA = { id: 'coord-a', projectId: 'proj-a', role: 'coordinator', title: 'Coord A', status: 'running', executionStatus: 'running', threadId: 'thr-a', updatedAt: 5_000, pendingRequests: [], uncertainBarrierCount: 0 };
  const coordB = { id: 'coord-b', projectId: 'proj-b', role: 'coordinator', title: 'Coord B', status: 'idle', executionStatus: 'idle', threadId: 'thr-b', updatedAt: 4_000, pendingRequests: [], uncertainBarrierCount: 0 };
  const archivedBiz = Array.from({ length: 45 }, (_, idx) => ({
    id: `biz-arch-${idx + 1}`,
    projectId: 'proj-a',
    title: `Archived task ${idx + 1}`,
    goal: '',
    version: 1,
    updatedAt: 1_000 + idx,
    declaredStatus: 'closed',
    derivedSubStatus: null,
    closureOutcome: 'delivered',
    statusNote: '',
    summary: '',
    deliverables: [],
    issueIds: [],
    dependencies: [],
    statusUpdatedAt: 1_000 + idx,
    statusAuthorTaskId: 'coord-a',
    source: { kind: 'manual', createdAt: 1_000 + idx },
    owner: { taskId: 'coord-a', title: 'Coord A' },
    workers: [],
    openDecisions: [],
    rollup: { status: 'completed', subLabel: '已交付', rank: 1, counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: 1 } },
  }));

  let snapshotCalls = 0;
  let abortedCoordBCount = 0;
  let resolveSlowCoordB: (() => void) | null = null;
  let serverNow = 10_000;

  const fetchMock = async (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => {
    const headers = init?.headers ?? {};
    if (url.startsWith('/api/snapshot')) {
      snapshotCalls++;
      if (headers['if-none-match'] === '"etag-v1"' || headers['If-None-Match'] === '"etag-v1"') {
        serverNow += 2_000;
        return {
          ok: true,
          status: 304,
          headers: new Map([['etag', '"etag-v1"'], ['x-dashboard-now', String(serverNow)]]),
          json: async () => { throw new Error('304 has no body'); },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map([['etag', '"etag-v1"'], ['x-dashboard-now', String(serverNow)]]),
        json: async () => ({
          now: serverNow,
          dataDir: '/test',
          interactive: false,
          runtime: { pid: 42, lastSeenAt: serverNow - 500, intervalMs: 5_000, status: 'running' },
          tasks: [coordA, coordB],
          projects: [
            { id: 'proj-a', name: 'Project A', directory: '/a', coordinatorTaskId: 'coord-a', members: [], tasks: [] },
            { id: 'proj-b', name: 'Project B', directory: '/b', coordinatorTaskId: 'coord-b', members: [], tasks: [] },
          ],
          businessTasks: archivedBiz,
          unassociatedWorkers: [],
          decisions: [],
        }),
      };
    }

    if (url.startsWith('/api/tasks/coord-a/history?')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          messages: [
            { id: 'msg-old', seq: 10, direction: 'in', kind: 'user_input', channel: 'feishu', disposition: 'delivered', fromActorId: null, fromActorTitle: null, toActorId: 'coord-a', toActorTitle: 'Coord A', status: 'delivered', error: null, createdAt: 1_000, text: 'Earlier question' },
          ],
          timeline: [
            { id: 'event:old-1', seq: 0, taskId: 'coord-a', threadId: 'thr-a', turnId: 'turn-0', kind: 'agent_message', label: 'Agent', text: 'Earlier answer', createdAt: 1_010 },
          ],
          pageInfo: { hasMore: false, nextCursor: null, limit: 80 },
        }),
      };
    }

    if (url.startsWith('/api/tasks/coord-a')) {
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          task: coordA,
          threadId: 'thr-a',
          cursor: 'epoch:10',
          history: { kind: 'available' },
          pageInfo: { hasMore: true, nextCursor: 'cursor-page-1', limit: 80 },
          messages: [
            { id: 'msg-new', seq: 20, direction: 'in', kind: 'user_input', channel: 'feishu', disposition: 'delivered', fromActorId: null, fromActorTitle: null, toActorId: 'coord-a', toActorTitle: 'Coord A', status: 'delivered', error: null, createdAt: 2_000, text: 'Latest question', attachments: [{ name: 'log.txt', kind: 'file' }] },
          ],
          timeline: [
            { id: 'event:t1', seq: 1, taskId: 'coord-a', threadId: 'thr-a', turnId: 'turn-1', type: 'TOOL_CALL', kind: 'tool_end', label: '命令 · completed', text: '$ npm test', createdAt: 2_010 },
            { id: 'event:t2', seq: 2, taskId: 'coord-a', threadId: 'thr-a', turnId: 'turn-1', type: 'TOOL_CALL', kind: 'tool_end', label: '命令 · completed', text: '$ npm run check', createdAt: 2_020 },
            { id: 'event:a1', seq: 3, taskId: 'coord-a', threadId: 'thr-a', turnId: 'turn-1', type: 'NARRATIVE', kind: 'agent_message', label: 'Agent', text: 'Newest answer', createdAt: 2_030 },
          ],
          inputs: [],
          outputs: [],
          decisions: [],
          milestones: [],
          taskRecords: [],
          diagnostics: [],
        }),
      };
    }

    if (url.startsWith('/api/tasks/coord-b')) {
      await new Promise<void>((resolve, reject) => {
        if (init?.signal?.aborted) {
          abortedCoordBCount++;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        init?.signal?.addEventListener('abort', () => {
          abortedCoordBCount++;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        }, { once: true });
        resolveSlowCoordB = resolve;
      });
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        json: async () => ({
          task: coordB,
          threadId: 'thr-b',
          cursor: 'epoch:1',
          history: { kind: 'available' },
          pageInfo: { hasMore: false, nextCursor: null, limit: 80 },
          messages: [],
          timeline: [{ id: 'event:b1', seq: 1, taskId: 'coord-b', threadId: 'thr-b', turnId: 'turn-b', kind: 'agent_message', label: 'Agent', text: 'Coord B answer', createdAt: 3_000 }],
          inputs: [],
          outputs: [],
          decisions: [],
          diagnostics: [],
        }),
      };
    }

    throw new Error(`Unexpected fetch URL: ${url}`);
  };

  const context = createContext({
    document: {
      documentElement: new MockEl('html'),
      hidden: false,
      getElementById: getEl,
      createElement: (tag = '') => new MockEl(tag),
      createDocumentFragment: () => new MockEl('fragment'),
      querySelectorAll: () => new MockNodeList<MockEl>(),
      addEventListener() {},
    },
    window: { addEventListener() {}, setInterval() {}, setTimeout() {} },
    localStorage: { getItem: () => null, setItem() {} },
    AbortController,
    EventSource: MockEventSource,
    fetch: fetchMock,
    URLSearchParams,
    Date,
    console,
    setTimeout,
    clearTimeout,
  });

  runInContext(dashboardScript, context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  // L1 archived section defaults to collapsed, expands 30 rows, then loads remaining 15 rows
  const toggleArch = getEl('board-host').descendants().find(el => el.classList.contains('archived-toggle'));
  assert.ok(toggleArch);
  toggleArch.click();
  const initialArchivedRows = getEl('board-host').descendants().filter(el => el.classList.contains('m-item-wrap'));
  assert.equal(initialArchivedRows.length, 30, 'archived section initially renders 30 rows');
  const loadMoreArch = getEl('board-host').descendants().find(el => el.classList.contains('archived-more'));
  assert.ok(loadMoreArch, 'expand more archived button shown');
  loadMoreArch.click();
  const expandedArchivedRows = getEl('board-host').descendants().filter(el => el.classList.contains('m-item-wrap'));
  assert.equal(expandedArchivedRows.length, 45, 'clicking expand more renders remaining archived rows');

  // Open L3 diagnostics drawer for coord-a -> lazy tool group mount + reverse-cursor pagination + 304 skip + abort on switch
  runInContext('openActorDrawer("coord-a", "diagnostics")', context);
  await new Promise<void>(resolve => setImmediate(resolve));
  await new Promise<void>(resolve => setImmediate(resolve));

  const drBody = getEl('dr-body');
  assert.match(drBody.innerText, /Latest question/);
  assert.match(drBody.innerText, /Newest answer/);
  const toolGroups = drBody.descendants().filter(el => el.classList.contains('tool-group'));
  assert.equal(toolGroups.length, 1);
  assert.equal(toolGroups[0]!.open, false);
  assert.equal(toolGroups[0]!.descendants().filter(el => el.classList.contains('tool-item')).length, 0, 'collapsed tool group defers child DOM creation');
  toolGroups[0]!.open = true;
  toolGroups[0]!.dispatch('toggle');
  assert.equal(toolGroups[0]!.descendants().filter(el => el.classList.contains('tool-item')).length, 2, 'opening tool group lazily mounts its items');

  await runInContext('loadOlderL3History()', context);
  const textAfterPage = drBody.innerText;
  assert.match(textAfterPage, /Earlier question/);
  assert.match(textAfterPage, /Earlier answer/);
  assert.match(textAfterPage, /Latest question/);
  assert.ok(textAfterPage.indexOf('Earlier question') < textAfterPage.indexOf('Latest question'), 'older history prepended before newer items');

  const boardChildrenBefore304 = Array.from(getEl('board-host').childNodes);
  await runInContext('refreshSnapshot(false)', context);
  assert.equal(snapshotCalls, 2);
  assert.deepEqual(Array.from(getEl('board-host').childNodes), boardChildrenBefore304, '304 response skips DOM rebuild');

  runInContext('openActorDrawer("coord-b", "diagnostics")', context);
  await new Promise<void>(resolve => setImmediate(resolve));
  runInContext('openActorDrawer("coord-a", "diagnostics")', context);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(abortedCoordBCount, 1, 'switching away aborts in-flight detail request');
  assert.equal(resolveSlowCoordB !== null, true);
  assert.match(getEl('dr-body').innerText, /Latest question/, 'cached coord-a restored immediately without stale coord-b overwrite');
  assert.doesNotMatch(getEl('dr-body').innerText, /Coord B answer/);
});
