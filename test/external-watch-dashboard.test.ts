import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';
import { dashboardScript } from '../src/dashboard/page.js';
import { ProjectDashboardReader, dashboardEvent, summarizeExternalWatch } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { projectConfigSchema } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { issue } from './fakes.js';
import { MockNodeList } from './helpers/dom-node-list.js';
import { testExecution } from './test-config.js';

class DomEl {
  private _children: DomEl[] = [];
  private _text = '';
  id = '';
  className = '';
  value = '';
  hidden = false;
  disabled = false;
  checked = true;
  open = false;
  type = '';
  title = '';
  href = '';
  target = '';
  rel = '';
  placeholder = '';
  rows = 2;
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attributes = new Map<string, string>();
  listeners = new Map<string, ((ev?: unknown) => void)[]>();
  classList = {
    add: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.add(n); this.className = [...s].join(' '); },
    remove: (n: string) => { const s = new Set(this.className.split(/\s+/).filter(Boolean)); s.delete(n); this.className = [...s].join(' '); },
    toggle: (n: string, f?: boolean) => {
      const s = new Set(this.className.split(/\s+/).filter(Boolean));
      const next = f !== undefined ? f : !s.has(n);
      if (next) s.add(n); else s.delete(n);
      this.className = [...s].join(' ');
    },
    contains: (n: string) => this.className.split(/\s+/).filter(Boolean).includes(n),
  };
  constructor(readonly tagName = '') {}
  private flatten(children: DomEl[]): DomEl[] {
    const out: DomEl[] = [];
    for (const c of children) {
      if (c.tagName === 'fragment') { out.push(...c._children); c._children = []; }
      else out.push(c);
    }
    return out;
  }
  get childNodes(): MockNodeList<DomEl> { return new MockNodeList(this._children); }
  get textContent(): string { return this._children.length ? this._children.map(c => c.textContent).join('') : this._text; }
  set textContent(v: string) { this._text = String(v ?? ''); this._children = []; }
  append(...children: DomEl[]) { this._children.push(...this.flatten(children)); }
  replaceChildren(...children: DomEl[]) { this._text = ''; this._children = this.flatten(children); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  removeAttribute(k: string) { this.attributes.delete(k); }
  addEventListener(name: string, fn: (ev?: unknown) => void) {
    const list = this.listeners.get(name) ?? [];
    list.push(fn);
    this.listeners.set(name, list);
  }
  focus() {}
  click(ev: unknown = { stopPropagation() {} }) {
    for (const fn of this.listeners.get('click') ?? []) fn(ev);
  }
  dispatch(name: string, ev: unknown = {}) {
    for (const fn of this.listeners.get(name) ?? []) fn(ev);
  }
  contains(target: DomEl): boolean { return target === this || this._children.some(c => c.contains(target)); }
  descendants(): DomEl[] { return this._children.flatMap(c => [c, ...c.descendants()]); }
}

async function flush(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await new Promise<void>(r => setImmediate(r));
  }
}

test('reader projects all external watch states (pending/open/draft/merged/closed/error) and formats host tool & timeline labels', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-watch-reader-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  store.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'opentest',
    name: 'OpenTest',
    directory: join(dir, 'repo'),
    repositories: [],
  }));
  const coord = store.actors.createCoordinator({
    id: 'coord-ot',
    projectId: 'opentest',
    sourceId: 'project:opentest',
    prompt: 'Coordinate OpenTest',
    contextDirectory: join(dir, 'coord'),
    skillPath: null,
    createdAt: 1_000,
  });

  // Standalone worker (unassociated with any business task)
  store.actors.createWorker({
    id: 'worker-standalone',
    projectId: 'opentest',
    sourceId: 'dispatch:worker-standalone',
    contextDirectory: join(dir, 'repo'),
    skillPath: null,
    displayTitle: '独立巡检脚本',
    prompt: 'Inspect logs',
    dispatchedAt: 1_050,
    dispatchRequestId: 'req-standalone',
    dispatchedByActorId: coord.id,
    execution: testExecution.worker,
    createdAt: 1_050,
  });

  // Coordinator project-level open decision (creates coordinator_item)
  store.projects.createDecision({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    businessTaskId: null,
    requestId: 'dec-release-window',
    title: '确认本周发版窗口',
    summary: '需要确认是否在周五合流',
    options: [{ id: 'opt-1', label: '周五合流', description: '按计划在周五合流发版' }],
    now: 1_060,
  });

  const { businessTask } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: '覆盖全部 6 种外部监听状态',
    status: 'waiting',
    waitingCategory: 'external',
    waitingSummary: '等外部 Issue 与 PR 全部收敛',
    watchRefs: [
      'crysound/OpenTest#2070',
      'https://github.com/crysound/OpenTest/issues/2073',
      'https://github.com/crysound/OpenTest/pull/2178',
      'https://github.com/crysound/OpenTest/pull/2179',
      'https://github.com/crysound/OpenTest/issues/2080',
      'https://github.com/upstream/sdk/pull/99',
    ],
    source: { kind: 'manual', createdAt: 1_100 },
    now: 1_100,
  });

  // Leave #2070 as pending (unsynced)
  // Sync #2073 as open Issue
  store.projects.recordWatchTargetSync('opentest', issue(2073, {
    id: 'gh-2073',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2073',
    title: '实时采集偶发断连',
    state: 'open',
    isPullRequest: false,
    updatedAt: '2026-12-28T01:00:00Z',
  }), { now: 1_200 });

  // Sync #2178 as draft PR
  store.projects.recordWatchTargetSync('opentest', issue(2178, {
    id: 'gh-2178',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/pull/2178',
    title: '第 11 批合流修复 PR',
    state: 'open',
    isPullRequest: true,
    draft: true,
    mergedAt: null,
    updatedAt: '2026-12-28T01:05:00Z',
  }), { now: 1_210 });

  // Sync #2179 as merged PR
  store.projects.recordWatchTargetSync('opentest', issue(2179, {
    id: 'gh-2179',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/pull/2179',
    title: '已合入的基础修复 PR',
    state: 'closed',
    isPullRequest: true,
    draft: false,
    mergedAt: '2026-12-28T01:10:00Z',
    updatedAt: '2026-12-28T01:10:00Z',
  }), { now: 1_220 });

  // Sync #2080 as closed Issue
  store.projects.recordWatchTargetSync('opentest', issue(2080, {
    id: 'gh-2080',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2080',
    title: '已关闭的历史问题',
    state: 'closed',
    isPullRequest: false,
    updatedAt: '2026-12-28T01:15:00Z',
  }), { now: 1_230 });

  // Sync upstream/sdk#99 then record sync error (syncStatus='error' must win over remoteState='open')
  store.projects.recordWatchTargetSync('opentest', issue(99, {
    id: 'gh-sdk-99',
    repository: 'upstream/sdk',
    url: 'https://github.com/upstream/sdk/pull/99',
    title: 'SDK 兼容修复',
    state: 'open',
    isPullRequest: true,
    draft: false,
    mergedAt: null,
    updatedAt: '2026-12-28T01:20:00Z',
  }), { now: 1_240 });
  store.projects.recordWatchTargetError('opentest', 'upstream/sdk', 99, 'HTTP 403 Forbidden (rate limit)', 1_250);

  // Enqueue coordinator watch update/comment inbox events to verify timeline labels
  store.mailbox.receive(coord.id, {
    id: 'watch-ev-update',
    chatId: 'project:opentest',
    chatType: 'group',
    senderId: coord.id,
    text: 'Watched external GitHub PR state update',
    attachments: [],
    createdAt: 1_300,
  }, 'source', { kind: 'agent', projectId: 'opentest', taskId: coord.id, eventId: 'watch-ev-update', category: 'github_watch_update' });
  store.mailbox.receive(coord.id, {
    id: 'watch-ev-comment',
    chatId: 'project:opentest',
    chatType: 'group',
    senderId: coord.id,
    text: 'Watched external GitHub Issue comment',
    attachments: [],
    createdAt: 1_310,
  }, 'source', { kind: 'agent', projectId: 'opentest', taskId: coord.id, eventId: 'watch-ev-comment', category: 'github_watch_comment' });

  const reader = new ProjectDashboardReader(store, undefined, undefined, undefined, testExecution.coordinator);
  const overview = reader.workbenchOverview();
  const detail = await reader.businessTaskDetail(businessTask.id);
  assert.ok(detail);
  assert.equal(detail.businessTask.watches.length, 6);

  const bizItem = overview.supervisory.items.find(it => it.businessTaskId === businessTask.id);
  assert.ok(bizItem);
  assert.equal(bizItem.watches.length, 6);

  const byRef = new Map(bizItem.watches.map(w => [w.ref, w]));

  assert.deepEqual(byRef.get('crysound/OpenTest#2070'), {
    ref: 'crysound/OpenTest#2070',
    shortLabel: 'OpenTest#2070',
    repository: 'crysound/OpenTest',
    number: 2070,
    kind: 'unknown',
    syncStatus: 'pending',
    remoteState: null,
    stateLabel: '待同步',
    tone: 'warn',
    url: 'https://github.com/crysound/OpenTest/issues/2070',
    title: '',
    lastSyncedAt: null,
    lastError: null,
  });

  assert.deepEqual(byRef.get('crysound/OpenTest#2073'), {
    ref: 'crysound/OpenTest#2073',
    shortLabel: 'OpenTest#2073',
    repository: 'crysound/OpenTest',
    number: 2073,
    kind: 'issue',
    syncStatus: 'active',
    remoteState: 'open',
    stateLabel: '开启',
    tone: 'info',
    url: 'https://github.com/crysound/OpenTest/issues/2073',
    title: '实时采集偶发断连',
    lastSyncedAt: 1_200,
    lastError: null,
  });

  assert.deepEqual(byRef.get('crysound/OpenTest#2178'), {
    ref: 'crysound/OpenTest#2178',
    shortLabel: 'OpenTest#2178',
    repository: 'crysound/OpenTest',
    number: 2178,
    kind: 'pull_request',
    syncStatus: 'active',
    remoteState: 'draft',
    stateLabel: '草稿',
    tone: 'calm',
    url: 'https://github.com/crysound/OpenTest/pull/2178',
    title: '第 11 批合流修复 PR',
    lastSyncedAt: 1_210,
    lastError: null,
  });

  assert.deepEqual(byRef.get('crysound/OpenTest#2179'), {
    ref: 'crysound/OpenTest#2179',
    shortLabel: 'OpenTest#2179',
    repository: 'crysound/OpenTest',
    number: 2179,
    kind: 'pull_request',
    syncStatus: 'terminal',
    remoteState: 'merged',
    stateLabel: '已合并',
    tone: 'ok',
    url: 'https://github.com/crysound/OpenTest/pull/2179',
    title: '已合入的基础修复 PR',
    lastSyncedAt: 1_220,
    lastError: null,
  });

  assert.deepEqual(byRef.get('crysound/OpenTest#2080'), {
    ref: 'crysound/OpenTest#2080',
    shortLabel: 'OpenTest#2080',
    repository: 'crysound/OpenTest',
    number: 2080,
    kind: 'issue',
    syncStatus: 'terminal',
    remoteState: 'closed',
    stateLabel: '已关闭',
    tone: 'ok',
    url: 'https://github.com/crysound/OpenTest/issues/2080',
    title: '已关闭的历史问题',
    lastSyncedAt: 1_230,
    lastError: null,
  });

  assert.deepEqual(byRef.get('upstream/sdk#99'), {
    ref: 'upstream/sdk#99',
    shortLabel: 'sdk#99',
    repository: 'upstream/sdk',
    number: 99,
    kind: 'pull_request',
    syncStatus: 'error',
    remoteState: 'open',
    stateLabel: '同步异常',
    tone: 'err',
    url: 'https://github.com/upstream/sdk/pull/99',
    title: 'SDK 兼容修复',
    lastSyncedAt: 1_250,
    lastError: 'HTTP 403 Forbidden (rate limit)',
  });

  // summarizeExternalWatch matches detail.businessTask.watches projection
  assert.deepEqual(detail.businessTask.watches.map(summarizeExternalWatch), bizItem.watches);

  // Standalone worker and coordinator items always project empty watches
  const standaloneItem = overview.supervisory.items.find(it => it.kind === 'standalone_worker');
  assert.ok(standaloneItem);
  assert.deepEqual(standaloneItem.watches, []);
  const coordItem = overview.supervisory.items.find(it => it.kind === 'coordinator_item');
  assert.ok(coordItem);
  assert.deepEqual(coordItem.watches, []);

  // Coordinator timeline labels github_watch_update / github_watch_comment cleanly
  const coordTimeline = reader.timeline(coord.id);
  const updateEntry = coordTimeline.find(e => e.id === 'input:watch-ev-update');
  const commentEntry = coordTimeline.find(e => e.id === 'input:watch-ev-comment');
  assert.equal(updateEntry?.label, '外部监听状态变更');
  assert.equal(commentEntry?.label, '外部监听新评论');

  // Host tool trace summaries format watchRefs / addWatchRefs / removeWatchRefs cleanly
  const createTrace = dashboardEvent({
    key: 'trace-watch-create',
    seq: 1,
    taskId: coord.id,
    threadId: 'thr-1',
    turnId: 'turn-1',
    itemId: 'host-tool:mcp:w-create',
    kind: 'tool_end',
    label: 'manage_business_task.create · completed',
    text: JSON.stringify({
      ok: true,
      tool: 'manage_business_task',
      action: 'create',
      args: {
        action: 'create',
        title: '等上游修复落地',
        status: 'waiting',
        waitingCategory: 'external',
        waitingSummary: '等 OpenTest#2073 修复',
        watchRefs: ['crysound/OpenTest#2073'],
      },
    }),
    createdAt: 2_000,
  });
  assert.match(createTrace?.text ?? '', /监听：OpenTest#2073/);

  const updateTrace = dashboardEvent({
    key: 'trace-watch-update',
    seq: 2,
    taskId: coord.id,
    threadId: 'thr-1',
    turnId: 'turn-1',
    itemId: 'host-tool:mcp:w-update',
    kind: 'tool_end',
    label: 'manage_business_task.update · completed',
    text: JSON.stringify({
      ok: true,
      tool: 'manage_business_task',
      action: 'update',
      args: {
        action: 'update',
        addWatchRefs: ['https://github.com/crysound/OpenTest/pull/2178'],
        removeWatchRefs: [{ repository: 'crysound/OpenTest', number: 2073 }],
      },
      result: { businessTask: { title: '等上游修复落地' } },
    }),
    createdAt: 2_100,
  });
  assert.match(updateTrace?.text ?? '', /\+监听：OpenTest#2178/);
  assert.match(updateTrace?.text ?? '', /-监听：OpenTest#2073/);

  const finishTrace = dashboardEvent({
    key: 'trace-watch-finish',
    seq: 3,
    taskId: coord.id,
    threadId: 'thr-1',
    turnId: 'turn-1',
    itemId: 'host-tool:mcp:w-finish',
    kind: 'tool_end',
    label: 'manage_worker.finish · completed',
    text: JSON.stringify({
      ok: true,
      tool: 'manage_worker',
      action: 'finish',
      args: {
        action: 'finish',
        outcome: 'delivered',
        summary: 'PR 已提交等待合入',
        taskUpdate: {
          status: 'waiting',
          waitingCategory: 'merge_batch',
          waitingSummary: '等 PR 合入',
          addWatchRefs: ['https://github.com/crysound/OpenTest/pull/2178'],
        },
      },
    }),
    createdAt: 2_200,
  });
  assert.match(finishTrace?.text ?? '', /\+监听：OpenTest#2178/);
});

test('dashboard HTTP endpoints and VM UI render watch micro-tags, overflow pill, drawer external watch strip, search, and live poll transition open -> merged', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-watch-ui-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new ControlPlaneStore(dir);
  t.after(() => store.close());

  store.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'opentest',
    name: 'OpenTest',
    directory: join(dir, 'repo'),
    repositories: [],
  }));
  const coord = store.actors.createCoordinator({
    id: 'coord-ot',
    projectId: 'opentest',
    sourceId: 'project:opentest',
    prompt: 'Coordinate OpenTest',
    contextDirectory: join(dir, 'coord'),
    skillPath: null,
    createdAt: 1_000,
  });

  // Task A: 3 external watches (verifies 2 visible micro-tags + "+1" overflow, PR open -> merged live transition, and error tooltip)
  const { businessTask: taskWatched } = store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: 'AutoTest#952 计权标签等待上游合流',
    status: 'waiting',
    waitingCategory: 'merge_batch',
    waitingSummary: '等合流 PR 与上游缺陷落地',
    watchRefs: [
      'https://github.com/crysound/OpenTest/pull/2178',
      'https://github.com/crysound/OpenTest/issues/2073',
      'upstream/sdk#404',
    ],
    source: { kind: 'manual', createdAt: 1_100 },
    now: 1_100,
  });

  store.projects.recordWatchTargetSync('opentest', issue(2178, {
    id: 'gh-pr-2178',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/pull/2178',
    title: '修复计权标签与导出状态',
    state: 'open',
    isPullRequest: true,
    draft: false,
    mergedAt: null,
    updatedAt: '2026-12-28T02:00:00Z',
  }), { now: 1_200 });

  store.projects.recordWatchTargetSync('opentest', issue(2073, {
    id: 'gh-issue-2073',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2073',
    title: '频谱导出异常回归',
    state: 'open',
    isPullRequest: false,
    updatedAt: '2026-12-28T02:01:00Z',
  }), { now: 1_210 });

  store.projects.recordWatchTargetError('opentest', 'upstream/sdk', 404, 'HTTP 404 Not Found', 1_220);

  // Task B: No external watches (used to verify search narrows results accurately)
  store.projects.createBusinessTask({
    projectId: 'opentest',
    coordinatorTaskId: coord.id,
    title: '独立本地文档整理任务',
    status: 'open',
    source: { kind: 'manual', createdAt: 1_150 },
    now: 1_150,
  });

  const server = await startDashboard({ dataDir: dir, port: 0, host: '127.0.0.1' });
  t.after(() => server.close());

  // Verify live HTTP endpoints directly
  const workbenchRes = await fetch(`${server.url}/api/snapshot?view=workbench`);
  assert.equal(workbenchRes.status, 200);
  const workbenchJson = await workbenchRes.json() as {
    supervisory: { items: Array<{ businessTaskId: string | null; watches: Array<{ ref: string; stateLabel: string; tone: string }> }> };
    businessTasks: Array<{ id: string; watches: Array<{ ref: string; syncStatus: string; remoteState: string | null }> }>;
  };
  const apiSupItem = workbenchJson.supervisory.items.find(it => it.businessTaskId === taskWatched.id);
  assert.ok(apiSupItem);
  assert.equal(apiSupItem.watches.length, 3);
  const apiWatchesByRef = new Map(apiSupItem.watches.map(w => [w.ref, w]));
  assert.equal(apiWatchesByRef.get('crysound/OpenTest#2073')?.stateLabel, '开启');
  assert.equal(apiWatchesByRef.get('crysound/OpenTest#2073')?.tone, 'info');
  assert.equal(apiWatchesByRef.get('crysound/OpenTest#2178')?.stateLabel, '开启');
  assert.equal(apiWatchesByRef.get('crysound/OpenTest#2178')?.tone, 'info');
  assert.equal(apiWatchesByRef.get('upstream/sdk#404')?.stateLabel, '同步异常');
  assert.equal(apiWatchesByRef.get('upstream/sdk#404')?.tone, 'err');

  const detailRes = await fetch(`${server.url}/api/business-tasks/${encodeURIComponent(taskWatched.id)}`);
  assert.equal(detailRes.status, 200);
  const detailJson = await detailRes.json() as {
    businessTask: { watches: Array<{ ref: string; kind: string; title: string; lastError: string | null }> };
  };
  assert.equal(detailJson.businessTask.watches.length, 3);
  const detailWatchesByRef = new Map(detailJson.businessTask.watches.map(w => [w.ref, w]));
  assert.equal(detailWatchesByRef.get('crysound/OpenTest#2178')?.kind, 'pull_request');
  assert.equal(detailWatchesByRef.get('upstream/sdk#404')?.lastError, 'HTTP 404 Not Found');

  // Boot real dashboardScript in VM DOM wired directly to the live HTTP server
  const elements = new Map<string, DomEl>();
  const getEl = (id: string) => {
    let el = elements.get(id);
    if (!el) {
      el = new DomEl(id.includes('input') ? 'input' : 'div');
      el.id = id;
      elements.set(id, el);
    }
    return el;
  };
  const docRoot = new DomEl('html');
  const storage = new Map<string, string>();
  const intervals: Array<() => void> = [];

  const ctx = createContext({
    console,
    Date,
    Math,
    JSON,
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Promise,
    Error,
    URLSearchParams,
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 1,
    clearTimeout: () => {},
    setInterval: (fn: () => void) => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {},
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    navigator: { clipboard: { writeText: async () => {} } },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, v); },
    },
    location: { search: '', pathname: '/', hash: '' },
    history: { replaceState: () => {} },
    EventSource: class { close() {} },
    document: {
      documentElement: docRoot,
      activeElement: null,
      hidden: false,
      getElementById: (id: string) => getEl(id),
      createElement: (tag: string) => new DomEl(tag),
      createDocumentFragment: () => new DomEl('fragment'),
      addEventListener: () => {},
    },
    window: {
      innerWidth: 1440,
      addEventListener: () => {},
      setInterval: (fn: () => void) => {
        intervals.push(fn);
        return intervals.length;
      },
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    },
    fetch: (url: string, init?: RequestInit) => fetch(new URL(url, server.url), init),
  });
  runInContext(dashboardScript, ctx);
  await flush(12);

  const boardHost = getEl('board-host');
  const watchedRow = boardHost.descendants().find(el => el.dataset.itemId === `biz:${taskWatched.id}`);
  assert.ok(watchedRow, 'expected watched business task row to render');

  // 1. Row renders 2 clickable watch micro-tags + "+1" overflow pill
  const watchMicroTags = watchedRow.descendants().filter(el => el.className.includes('micro-tag watch'));
  assert.equal(watchMicroTags.length, 3);

  const issueMicroTag = watchMicroTags.find(el => el.dataset.watchRef === 'crysound/OpenTest#2073');
  assert.ok(issueMicroTag);
  assert.equal(issueMicroTag.tagName, 'a');
  assert.equal(issueMicroTag.textContent, '监听 OpenTest#2073 · 开启');
  assert.equal(issueMicroTag.href, 'https://github.com/crysound/OpenTest/issues/2073');
  assert.equal(issueMicroTag.target, '_blank');
  assert.equal(issueMicroTag.rel, 'noopener noreferrer');

  const prMicroTag = watchMicroTags.find(el => el.dataset.watchRef === 'crysound/OpenTest#2178');
  assert.ok(prMicroTag);
  assert.equal(prMicroTag.tagName, 'a');
  assert.equal(prMicroTag.textContent, '监听 OpenTest#2178 · 开启');
  assert.equal(prMicroTag.href, 'https://github.com/crysound/OpenTest/pull/2178');
  assert.equal(prMicroTag.target, '_blank');
  assert.equal(prMicroTag.rel, 'noopener noreferrer');
  assert.ok(prMicroTag.className.includes('tone-info'));
  assert.match(prMicroTag.title, /crysound\/OpenTest#2178 — 修复计权标签与导出状态（开启）/);

  // Clicking watch micro-tag calls stopPropagation so row drawer does not open
  let stopped = false;
  prMicroTag.click({ stopPropagation: () => { stopped = true; } });
  assert.equal(stopped, true);

  const overflowTag = watchMicroTags[2]!;
  assert.equal(overflowTag.tagName, 'span');
  assert.equal(overflowTag.textContent, '+1');
  assert.ok(overflowTag.className.includes('tone-calm'));
  assert.match(overflowTag.title, /upstream\/sdk#404.*同步异常：HTTP 404 Not Found/);

  // 2. Open detail drawer and verify [data-section="external-watches"] strip & chips
  const detailBtn = watchedRow.descendants().find(el => el.tagName === 'button' && el.textContent === '详情');
  assert.ok(detailBtn);
  detailBtn.click();
  await flush(12);

  const drawerBody = getEl('dr-body');
  const watchStrip = drawerBody.descendants().find(el => el.dataset.section === 'external-watches');
  assert.ok(watchStrip, 'expected [data-section="external-watches"] in detail drawer');
  assert.match(watchStrip.textContent, /外部监听/);

  const watchChips = watchStrip.descendants().filter(el => el.classList.contains('watch-chip'));
  assert.equal(watchChips.length, 3);

  const prChip = watchChips.find(el => el.dataset.watchRef === 'crysound/OpenTest#2178');
  assert.ok(prChip);
  assert.equal(prChip.tagName, 'a');
  assert.equal(prChip.href, 'https://github.com/crysound/OpenTest/pull/2178');
  assert.equal(prChip.target, '_blank');
  assert.equal(prChip.rel, 'noopener noreferrer');
  assert.ok(prChip.className.includes('tone-info'));
  assert.match(prChip.textContent, /PR OpenTest#2178/);
  assert.match(prChip.textContent, /修复计权标签与导出状态/);
  assert.match(prChip.textContent, /开启/);

  const issueChip = watchChips.find(el => el.dataset.watchRef === 'crysound/OpenTest#2073');
  assert.ok(issueChip);
  assert.equal(issueChip.tagName, 'a');
  assert.match(issueChip.textContent, /Issue OpenTest#2073/);
  assert.match(issueChip.textContent, /频谱导出异常回归/);

  const errChip = watchChips.find(el => el.dataset.watchRef === 'upstream/sdk#404');
  assert.ok(errChip);
  assert.equal(errChip.tagName, 'a');
  assert.ok(errChip.className.includes('tone-err'));
  assert.match(errChip.textContent, /sdk#404/);
  assert.match(errChip.textContent, /同步异常/);
  assert.match(errChip.title, /HTTP 404 Not Found/);

  // 3. Search filter matches watched refs (#2073, OpenTest#2178) and watched PR title
  const searchInput = getEl('search-input');
  searchInput.value = '#2073';
  searchInput.dispatch('input');
  await flush(4);
  assert.match(boardHost.textContent, /AutoTest#952 计权标签等待上游合流/);
  assert.doesNotMatch(boardHost.textContent, /独立本地文档整理任务/);

  searchInput.value = 'OpenTest#2178';
  searchInput.dispatch('input');
  await flush(4);
  assert.match(boardHost.textContent, /AutoTest#952 计权标签等待上游合流/);
  assert.doesNotMatch(boardHost.textContent, /独立本地文档整理任务/);

  searchInput.value = '修复计权标签';
  searchInput.dispatch('input');
  await flush(4);
  assert.match(boardHost.textContent, /AutoTest#952 计权标签等待上游合流/);
  assert.doesNotMatch(boardHost.textContent, /独立本地文档整理任务/);

  searchInput.value = '';
  searchInput.dispatch('input');
  await flush(4);

  // 4. Transition watched PR open -> merged in SQLite, then trigger dashboard poll -> row re-renders immediately
  store.projects.recordWatchTargetSync('opentest', issue(2178, {
    id: 'gh-pr-2178',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/pull/2178',
    title: '修复计权标签与导出状态',
    state: 'closed',
    isPullRequest: true,
    draft: false,
    mergedAt: '2026-12-28T03:00:00Z',
    updatedAt: '2026-12-28T03:00:00Z',
  }), { now: 1_500 });

  assert.ok(intervals.length > 0, 'expected dashboard polling interval to be registered');
  for (const tick of intervals) tick();
  await flush(12);

  const updatedRow = boardHost.descendants().find(el => el.dataset.itemId === `biz:${taskWatched.id}`);
  assert.ok(updatedRow);
  const updatedPrTag = updatedRow.descendants().find(el => el.dataset.watchRef === 'crysound/OpenTest#2178');
  assert.ok(updatedPrTag);
  assert.equal(updatedPrTag.textContent, '监听 OpenTest#2178 · 已合并');
  assert.ok(updatedPrTag.className.includes('tone-ok'));
});
