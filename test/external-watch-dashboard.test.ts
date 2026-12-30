import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ProjectDashboardReader, dashboardEvent, summarizeExternalWatch } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import { projectConfigSchema } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import { issue } from './fakes.js';
import { testExecution } from './test-config.js';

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
    capability: testExecution.worker,
    placement: { kind: 'bound', node: 'local' },
    createdAt: 1_050,
  });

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

  store.projects.recordWatchTargetSync('opentest', issue(2073, {
    id: 'gh-2073',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2073',
    title: '实时采集偶发断连',
    state: 'open',
    isPullRequest: false,
    updatedAt: '2026-12-28T01:00:00Z',
  }), { now: 1_200 });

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

  store.projects.recordWatchTargetSync('opentest', issue(2080, {
    id: 'gh-2080',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2080',
    title: '已关闭的历史问题',
    state: 'closed',
    isPullRequest: false,
    updatedAt: '2026-12-28T01:15:00Z',
  }), { now: 1_230 });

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

  assert.deepEqual(detail.businessTask.watches.map(summarizeExternalWatch), bizItem.watches);

  const standaloneItem = overview.supervisory.items.find(it => it.kind === 'standalone_worker');
  assert.ok(standaloneItem);
  assert.deepEqual(standaloneItem.watches, []);
  const coordItem = overview.supervisory.items.find(it => it.kind === 'coordinator_item');
  assert.ok(coordItem);
  assert.deepEqual(coordItem.watches, []);

  const coordTimeline = reader.timeline(coord.id);
  const updateEntry = coordTimeline.find(e => e.id === 'input:watch-ev-update');
  const commentEntry = coordTimeline.find(e => e.id === 'input:watch-ev-comment');
  assert.equal(updateEntry?.label, '外部监听状态变更');
  assert.equal(commentEntry?.label, '外部监听新评论');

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

test('dashboard HTTP endpoints expose external watch states, errors, and business task detail watches', async t => {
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

});
