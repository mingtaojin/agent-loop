import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { z } from 'zod';
import { GitHubAdapter } from '../src/adapters/github.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  CURRENT_TOOL_CONTRACT_VERSION,
  SchemaVersionMismatchError,
  businessTaskIdSchema,
  businessTaskSchema,
  deriveWatchRemoteState,
  externalWatchRefInputSchema,
  projectConfigSchema,
  uniqueExternalWatchRefs,
} from '../src/domain.js';
import { GitHubRateLimitError } from '../src/ports.js';
import { ControlPlaneStore, SCHEMA_VERSION } from '../src/storage/index.js';
import { coordinatorToolCallSchema, manageBusinessTaskArgsSchema, manageWorkerArgsSchema } from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

function callCoordinatorTool(loop: ControlPlaneRuntime, coordId: string, raw: unknown): Promise<unknown> {
  return loop.projectCall(coordId, coordinatorToolCallSchema.parse(raw));
}

function watchEvents(store: ControlPlaneStore, coordinatorId: string) {
  return store.mailbox.inputs(coordinatorId).filter(
    item => item.provenance.kind === 'agent'
      && (item.provenance.category === 'github_watch_update' || item.provenance.category === 'github_watch_comment'),
  );
}

function intakeEvents(store: ControlPlaneStore, coordinatorId: string) {
  return store.mailbox.inputs(coordinatorId).filter(
    item => item.provenance.kind === 'agent'
      && (item.provenance.category === 'github_issue' || item.provenance.category === 'github_comment'),
  );
}

function parseEventPayload(text: string): Record<string, unknown> {
  const newline = text.indexOf('\n');
  assert.ok(newline > 0, `expected JSON payload after header line, got: ${text}`);
  return JSON.parse(text.slice(newline + 1)) as Record<string, unknown>;
}

test('schema v11 -> v13 migration creates watch tables, preserves existing tasks/issues/comments, and upgrades idle coordinator contract to current version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-v11-to-v12-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const initial = new ControlPlaneStore(dir);
  initial.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'p1',
    name: 'OpenTest',
    directory: join(dir, 'repo'),
    repositories: [{ name: 'example/project' }],
  }));
  const coord = initial.actors.createCoordinator({
    id: 'coord-1',
    projectId: 'p1',
    sourceId: 'project:p1',
    prompt: 'Coordinate OpenTest',
    contextDirectory: join(dir, 'coord'),
    skillPath: null,
    createdAt: 1_000,
  });
  initial.actors.saveTask({
    ...coord,
    status: 'idle',
    executionStatus: 'idle',
    threadId: 'thr-coord-v11',
    threadBackend: 'codex',
    threadNode: 'local',
    updatedAt: 1_100,
  });
  const trackedIssue = issue(55, { title: 'Tracked bug before v12' });
  initial.projects.issue('p1', trackedIssue);
  initial.projects.comment('p1', {
    id: 'ic-before-v12',
    sourceId: trackedIssue.id,
    url: `${trackedIssue.url}#issuecomment-1`,
    author: 'alice',
    body: 'Existing comment',
    createdAt: '2026-11-04T01:00:00Z',
    updatedAt: '2026-11-04T01:00:00Z',
  });
  const { businessTask: existingTask } = initial.projects.createBusinessTask({
    projectId: 'p1',
    coordinatorTaskId: coord.id,
    title: 'Existing v11 waiting task',
    status: 'waiting',
    waitingCategory: 'external',
    waitingSummary: '等上游修复',
    issueIds: [trackedIssue.id],
    source: { kind: 'manual', createdAt: 1_200 },
    now: 1_200,
  });
  initial.close();

  const raw = new DatabaseSync(join(dir, 'tasks.sqlite'));
  raw.exec('PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;');
  raw.exec('DROP TABLE project_watch_comments; DROP TABLE business_task_watches; DROP TABLE project_watch_targets;');
  raw.prepare('UPDATE actors SET tool_contract_version = 4 WHERE id = ?').run(coord.id);
  raw.exec('PRAGMA user_version = 11; COMMIT; PRAGMA foreign_keys = ON;');
  raw.close();

  assert.throws(
    () => new ControlPlaneStore(dir, { readOnly: true }),
    error => error instanceof SchemaVersionMismatchError
      && error.foundVersion === 11
      && error.expectedVersion === SCHEMA_VERSION,
  );

  const upgraded = new ControlPlaneStore(dir);
  t.after(() => upgraded.close());

  assert.equal((upgraded.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version, 13);
  assert.equal(SCHEMA_VERSION, 13);
  assert.equal(CURRENT_TOOL_CONTRACT_VERSION, 6);

  assert.equal(upgraded.actors.toolContractVersion(coord.id), CURRENT_TOOL_CONTRACT_VERSION);
  assert.equal(upgraded.actors.task(coord.id).threadId, null);

  const migratedTask = upgraded.projects.getBusinessTask('p1', existingTask.id);
  assert.equal(migratedTask.title, 'Existing v11 waiting task');
  assert.deepEqual(migratedTask.issueIds, [trackedIssue.id]);
  assert.deepEqual(migratedTask.watches, []);
  const projectState = upgraded.projects.project('p1');
  assert.equal(projectState?.issues.length, 1);
  assert.equal(projectState?.comments.length, 1);

  const withWatch = upgraded.projects.updateBusinessTask({
    projectId: 'p1',
    businessTaskId: existingTask.id,
    authorTaskId: coord.id,
    addWatchRefs: ['https://github.com/upstream/lib/pull/42'],
  });
  assert.equal(withWatch.watches.length, 1);
  assert.equal(withWatch.watches[0]?.ref, 'upstream/lib#42');
  assert.equal(withWatch.watches[0]?.kind, 'pull_request');
  assert.equal(withWatch.watches[0]?.syncStatus, 'pending');
});

test('boundary watch ref parsing, deduplication, state derivation, and tool contract mutual exclusion', () => {
  assert.deepEqual(
    externalWatchRefInputSchema.parse({ repository: 'crysound/OpenTest', number: 2052 }),
    { repository: 'crysound/OpenTest', number: 2052 },
  );
  assert.deepEqual(
    externalWatchRefInputSchema.parse('  crysound/OpenTest#2052  '),
    { repository: 'crysound/OpenTest', number: 2052 },
  );
  assert.deepEqual(
    externalWatchRefInputSchema.parse('https://github.com/crysound/OpenTest/issues/2052#issuecomment-99'),
    { repository: 'crysound/OpenTest', number: 2052, kindHint: 'issue' },
  );
  const parsedPrUrl = externalWatchRefInputSchema.parse('https://github.com/crysound/OpenTest/pull/1582/files?w=1#diff-123');
  assert.deepEqual(parsedPrUrl, { repository: 'crysound/OpenTest', number: 1582, kindHint: 'pull_request' });
  assert.deepEqual(externalWatchRefInputSchema.parse(parsedPrUrl), parsedPrUrl);

  const deduped = uniqueExternalWatchRefs([
    externalWatchRefInputSchema.parse('CrySound/OpenTest#2052'),
    externalWatchRefInputSchema.parse('https://github.com/crysound/opentest/issues/2052'),
    externalWatchRefInputSchema.parse('crysound/OpenTest#2053'),
  ]);
  assert.deepEqual(deduped.map(r => `${r.repository}#${r.number}`), [
    'CrySound/OpenTest#2052',
    'crysound/OpenTest#2053',
  ]);

  for (const invalid of [
    '',
    '   ',
    'owner/repo#0',
    'owner/repo#-5',
    'owner#12',
    'http://github.com/owner/repo/issues/1',
    'https://evil.com/owner/repo/issues/1',
    'https://github.com.evil.com/owner/repo/issues/1',
    'https://user:pass@github.com/owner/repo/issues/1',
    'https://github.com:444/owner/repo/issues/1',
    'https://github.com/owner/repo/releases/1',
    'https://github.com/owner/repo/pull/abc',
    { repository: 'bad repo', number: 1 },
    { repository: 'owner/repo', number: 0 },
    { repository: 'owner/repo', number: 1, extra: true },
  ]) {
    assert.equal(externalWatchRefInputSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }

  assert.deepEqual(deriveWatchRemoteState({ isPullRequest: false, state: 'open' }), { kind: 'issue', remoteState: 'open' });
  assert.deepEqual(deriveWatchRemoteState({ isPullRequest: false, state: 'closed' }), { kind: 'issue', remoteState: 'closed' });
  assert.deepEqual(deriveWatchRemoteState({ isPullRequest: true, state: 'open', draft: true, mergedAt: null }), { kind: 'pull_request', remoteState: 'draft' });
  assert.deepEqual(deriveWatchRemoteState({ isPullRequest: true, state: 'open', draft: false, mergedAt: null }), { kind: 'pull_request', remoteState: 'open' });
  assert.deepEqual(deriveWatchRemoteState({ isPullRequest: true, state: 'closed', draft: false, mergedAt: '2026-11-04T05:00:00Z' }), { kind: 'pull_request', remoteState: 'merged' });
  assert.deepEqual(deriveWatchRemoteState({ isPullRequest: true, state: 'closed', draft: false, mergedAt: null }), { kind: 'pull_request', remoteState: 'closed' });

  assert.equal(manageBusinessTaskArgsSchema.safeParse({
    action: 'update',
    requestId: 'u-bad-1',
    businessTaskId: 'business:1',
    watchRefs: ['owner/repo#1'],
    addWatchRefs: ['owner/repo#2'],
  }).success, false);
  assert.equal(manageBusinessTaskArgsSchema.safeParse({
    action: 'update',
    requestId: 'u-bad-2',
    businessTaskId: 'business:1',
    watchRefs: ['owner/repo#1'],
    removeWatchRefs: ['owner/repo#2'],
  }).success, false);
  assert.equal(manageWorkerArgsSchema.safeParse({
    action: 'finish',
    requestId: 'f-bad-1',
    workerTaskId: 'w-1',
    outcome: 'delivered',
    summary: 'done',
    taskUpdate: {
      watchRefs: ['owner/repo#1'],
      addWatchRefs: ['owner/repo#2'],
    },
  }).success, false);
});

test('external issue, PR (draft->open->merged and open->closed), cross-repo target, baseline hydration, terminal-at-baseline, closing comments, and noise filtering', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-ext-watch-lifecycle-'));
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'OpenTest',
      directory: repoDir,
      githubFilter: {
        ignoreAuthors: ['bot-ci'],
        ignoreCommentPatterns: ['^\\[auto-noise\\]'],
      },
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], assigneesAny: ['owner'], taskTypes: ['bug'] },
      }],
    }],
  });

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(() => loop.close());
  await loop.projects.ensure();
  const coordId = loop.store.projects.routing('proj')!.coordinatorTaskId;

  const colleagueIssue = issue(301, {
    id: 'ext-issue-301',
    repository: 'example/project',
    title: 'Upstream driver bug owned by colleague',
    assignees: ['colleague'],
    labels: ['bug'],
    updatedAt: '2026-11-04T01:00:00Z',
  });
  const draftPr = issue(302, {
    id: 'ext-pr-302',
    repository: 'example/project',
    url: 'https://github.com/example/project/pull/302',
    title: 'Batch release PR #302',
    isPullRequest: true,
    draft: true,
    mergedAt: null,
    assignees: ['release-mgr'],
    labels: ['release'],
    updatedAt: '2026-11-04T01:00:00Z',
  });
  const crossRepoPr = issue(77, {
    id: 'ext-cross-pr-77',
    repository: 'upstream/sdk',
    url: 'https://github.com/upstream/sdk/pull/77',
    title: 'Cross-repo SDK fix',
    isPullRequest: true,
    draft: false,
    mergedAt: null,
    assignees: [],
    labels: [],
    updatedAt: '2026-11-04T01:00:00Z',
  });
  const alreadyMergedPr = issue(88, {
    id: 'ext-merged-pr-88',
    repository: 'upstream/sdk',
    url: 'https://github.com/upstream/sdk/pull/88',
    title: 'Already merged upstream PR',
    isPullRequest: true,
    state: 'closed',
    draft: false,
    mergedAt: '2026-11-04T00:30:00Z',
    assignees: [],
    labels: [],
    updatedAt: '2026-11-04T00:30:00Z',
  });

  github.sources = [colleagueIssue, draftPr, crossRepoPr, alreadyMergedPr];
  github.sourceComments = [
    {
      id: 'hist-301-1',
      sourceId: colleagueIssue.id,
      url: `${colleagueIssue.url}#issuecomment-1`,
      author: 'colleague',
      body: 'Old historical discussion on #301',
      createdAt: '2026-11-04T00:10:00Z',
      updatedAt: '2026-11-04T00:10:00Z',
    },
    {
      id: 'hist-88-1',
      sourceId: alreadyMergedPr.id,
      url: `${alreadyMergedPr.url}#issuecomment-1`,
      author: 'maintainer',
      body: 'Old historical comment on already-merged PR #88',
      createdAt: '2026-11-04T00:25:00Z',
      updatedAt: '2026-11-04T00:25:00Z',
    },
  ];

  const created = z.object({ businessTask: businessTaskSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'create-watch-task',
      title: '等上游修复与发版合入',
      status: 'waiting',
      waitingCategory: 'external',
      waitingSummary: '等 #301/#302 与 upstream/sdk PR 落地',
      watchRefs: [
        'example/project#301',
        'https://github.com/example/project/pull/302/files',
        { repository: 'upstream/sdk', number: 77 },
        'https://github.com/upstream/sdk/pull/88',
      ],
      source: { kind: 'manual' },
    },
  }));
  const btId = created.businessTask.id;
  assert.equal(created.businessTask.watches.length, 4);
  assert.ok(created.businessTask.watches.every(w => w.syncStatus === 'pending'));

  await loop.collect();

  assert.equal(intakeEvents(loop.store, coordId).length, 0);
  const triageBoard = z.object({ total: z.number() }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'project_board',
    arguments: { view: 'triage_issues', offset: 0, limit: 20 },
  }));
  assert.equal(triageBoard.total, 0);

  const afterBaseline = watchEvents(loop.store, coordId);
  assert.equal(afterBaseline.length, 1);
  assert.equal(afterBaseline[0]?.provenance.kind === 'agent' ? afterBaseline[0].provenance.category : null, 'github_watch_update');
  const baselinePayload = parseEventPayload(afterBaseline[0]!.message.text);
  assert.equal(baselinePayload.watchRef, 'upstream/sdk#88');
  assert.equal(baselinePayload.baselineTerminal, true);
  assert.equal(baselinePayload.remoteState, 'merged');
  assert.deepEqual(baselinePayload.watchingBusinessTasks, [{
    id: btId,
    title: '等上游修复与发版合入',
    declaredStatus: 'waiting',
    waitingCategory: 'external',
    waitingSummary: '等 #301/#302 与 upstream/sdk PR 落地',
  }]);

  const afterPoll1Task = loop.store.projects.getBusinessTask('proj', btId);
  const byRef = new Map(afterPoll1Task.watches.map(w => [w.ref, w]));
  assert.equal(byRef.get('example/project#301')?.remoteState, 'open');
  assert.equal(byRef.get('example/project#301')?.syncStatus, 'active');
  assert.equal(byRef.get('example/project#302')?.remoteState, 'draft');
  assert.equal(byRef.get('example/project#302')?.kind, 'pull_request');
  assert.equal(byRef.get('upstream/sdk#77')?.remoteState, 'open');
  assert.equal(byRef.get('upstream/sdk#88')?.remoteState, 'merged');
  assert.equal(byRef.get('upstream/sdk#88')?.syncStatus, 'terminal');

  assert.equal(loop.store.projects.listWatchComments('proj', 'example/project', 301).length, 1);

  await loop.collect();
  assert.equal(watchEvents(loop.store, coordId).length, 1);

  github.sources[1] = issue(302, {
    ...draftPr,
    draft: false,
    updatedAt: '2026-11-04T02:00:00Z',
  });
  github.sources[0] = issue(301, {
    ...colleagueIssue,
    labels: ['bug', 'fixed-in-branch'],
    updatedAt: '2026-11-04T02:01:00Z',
  });
  github.sources[2] = issue(77, {
    ...crossRepoPr,
    state: 'closed',
    mergedAt: null,
    updatedAt: '2026-11-04T02:02:00Z',
  });
  github.sourceComments.push(
    {
      id: 'noise-author-1',
      sourceId: colleagueIssue.id,
      url: `${colleagueIssue.url}#issuecomment-noise-1`,
      author: 'bot-ci',
      body: 'CI passed',
      createdAt: '2026-11-04T02:01:05Z',
      updatedAt: '2026-11-04T02:01:05Z',
    },
    {
      id: 'noise-pattern-1',
      sourceId: colleagueIssue.id,
      url: `${colleagueIssue.url}#issuecomment-noise-2`,
      author: 'colleague',
      body: '[auto-noise] synced mirror',
      createdAt: '2026-11-04T02:01:06Z',
      updatedAt: '2026-11-04T02:01:06Z',
    },
    {
      id: 'real-301-2',
      sourceId: colleagueIssue.id,
      url: `${colleagueIssue.url}#issuecomment-2`,
      author: 'colleague',
      body: 'Fix pushed, ready for your regression test.',
      createdAt: '2026-11-04T02:01:10Z',
      updatedAt: '2026-11-04T02:01:10Z',
    },
    {
      id: 'closing-77-1',
      sourceId: crossRepoPr.id,
      url: `${crossRepoPr.url}#issuecomment-close`,
      author: 'sdk-owner',
      body: 'Closing in favor of PR #79.',
      createdAt: '2026-11-04T02:02:05Z',
      updatedAt: '2026-11-04T02:02:05Z',
    },
  );

  await loop.collect();

  const poll3Events = watchEvents(loop.store, coordId).slice(1);
  assert.equal(poll3Events.length, 5);
  const summaries = poll3Events.map(ev => {
    const category = ev.provenance.kind === 'agent' ? ev.provenance.category : '';
    const payload = parseEventPayload(ev.message.text);
    return {
      category,
      watchRef: payload.watchRef,
      previousRemoteState: payload.previousRemoteState,
      remoteState: payload.remoteState,
      commentId: (payload.comment as { id?: string } | undefined)?.id,
    };
  });
  assert.ok(summaries.some(s => s.category === 'github_watch_update' && s.watchRef === 'example/project#301'));
  assert.ok(summaries.some(s => s.category === 'github_watch_comment' && s.watchRef === 'example/project#301' && s.commentId === 'real-301-2'));
  assert.ok(summaries.some(s => s.category === 'github_watch_update' && s.watchRef === 'example/project#302' && s.previousRemoteState === 'draft' && s.remoteState === 'open'));
  assert.ok(summaries.some(s => s.category === 'github_watch_update' && s.watchRef === 'upstream/sdk#77' && s.previousRemoteState === 'open' && s.remoteState === 'closed'));
  assert.ok(summaries.some(s => s.category === 'github_watch_comment' && s.watchRef === 'upstream/sdk#77' && s.commentId === 'closing-77-1'));
  assert.equal(summaries.some(s => s.commentId === 'noise-author-1' || s.commentId === 'noise-pattern-1'), false);

  github.sources[1] = issue(302, {
    ...draftPr,
    draft: false,
    state: 'closed',
    mergedAt: '2026-11-04T03:00:00Z',
    updatedAt: '2026-11-04T03:00:00Z',
  });
  await loop.collect();
  const afterMerge = watchEvents(loop.store, coordId);
  assert.equal(afterMerge.length, 7);
  const mergePayload = parseEventPayload(afterMerge.at(-1)!.message.text);
  assert.equal(mergePayload.watchRef, 'example/project#302');
  assert.equal(mergePayload.previousRemoteState, 'open');
  assert.equal(mergePayload.remoteState, 'merged');

  const hotCtx = loop.projects.context(coordId);
  assert.match(hotCtx, /"ref":"example\/project#302","kind":"pull_request","status":"merged"/);
  assert.match(hotCtx, /"ref":"upstream\/sdk#77","kind":"pull_request","status":"closed"/);

  const activeBoard = z.object({
    triageIssueCount: z.number(),
    items: z.array(z.record(z.string(), z.unknown())),
  }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'project_board',
    arguments: { view: 'active', offset: 0, limit: 20 },
  }));
  assert.equal(activeBoard.triageIssueCount, 0);
  const boardItem = activeBoard.items.find(item => item.id === btId);
  assert.ok(boardItem && Array.isArray(boardItem.watches));
  assert.equal(boardItem.watches.length, 4);

  const detail = z.object({
    watches: z.array(z.object({
      ref: z.string(),
      remoteState: z.string().nullable(),
      recentComments: z.array(z.object({ commentId: z.string(), body: z.string() })),
    })),
  }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'project_board',
    arguments: { view: 'task_detail', businessTaskId: btId, offset: 0, limit: 20 },
  }));
  const detail301 = detail.watches.find(w => w.ref === 'example/project#301');
  assert.ok(detail301);
  assert.deepEqual(detail301.recentComments.map(c => c.commentId), ['hist-301-1', 'real-301-2']);
  const detail77 = detail.watches.find(w => w.ref === 'upstream/sdk#77');
  assert.equal(detail77?.remoteState, 'closed');
  assert.deepEqual(detail77?.recentComments.map(c => c.commentId), ['closing-77-1']);
});

test('watch deduplicates with intake-tracked issues/comments, stops polling when all watching tasks close, and resumes on reopen', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-ext-watch-dedupe-'));
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'OpenTest',
      directory: repoDir,
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], assigneesAny: ['owner'], taskTypes: ['bug'] },
      }],
    }],
  });

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(() => loop.close());
  await loop.projects.ensure();
  const coordId = loop.store.projects.routing('proj')!.coordinatorTaskId;

  const sharedIssue = issue(401, {
    id: 'issue-401',
    repository: 'example/project',
    assignees: ['colleague'],
    labels: ['bug'],
    updatedAt: '2026-11-04T01:00:00Z',
  });
  const extIssue = issue(501, {
    id: 'ext-501',
    repository: 'upstream/other',
    url: 'https://github.com/upstream/other/issues/501',
    assignees: [],
    labels: [],
    updatedAt: '2026-11-04T01:00:00Z',
  });
  github.sources = [sharedIssue, extIssue];

  const dispatched = z.object({ taskId: z.string(), businessTaskId: businessTaskIdSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-watch-1',
      title: '调研并跟进外部问题',
      prompt: 'Investigate #401 and upstream/other#501.',
      execution: testExecution.worker,
      newTask: {
        title: '跟进 #401 与 upstream/other#501',
        watchRefs: ['example/project#401', 'upstream/other#501'],
        source: { kind: 'manual' },
      },
    },
  }));
  const btId = dispatched.businessTaskId;

  await loop.collect();
  assert.equal(intakeEvents(loop.store, coordId).length, 0);
  assert.equal(watchEvents(loop.store, coordId).length, 0);

  github.sources[0] = issue(401, {
    ...sharedIssue,
    assignees: ['owner'],
    updatedAt: '2026-11-04T02:00:00Z',
  });
  github.sourceComments.push({
    id: 'shared-comment-1',
    sourceId: sharedIssue.id,
    url: `${sharedIssue.url}#issuecomment-shared-1`,
    author: 'owner',
    body: 'Taking ownership of #401.',
    createdAt: '2026-11-04T02:01:00Z',
    updatedAt: '2026-11-04T02:01:00Z',
  });

  await loop.collect();
  assert.equal(intakeEvents(loop.store, coordId).length, 2, 'intake emits github_issue + github_comment');
  assert.equal(watchEvents(loop.store, coordId).length, 0, 'watch MUST NOT duplicate intake-emitted issue or comment');
  const watch401 = loop.store.projects.getBusinessTask('proj', btId).watches.find(w => w.ref === 'example/project#401');
  assert.deepEqual(watch401?.assignees, ['owner'], 'watch snapshot still stays up-to-date');

  await callCoordinatorTool(loop, coordId, {
    tool: 'manage_worker',
    arguments: {
      action: 'finish',
      requestId: 'finish-watch-1',
      workerTaskId: dispatched.taskId,
      outcome: 'delivered',
      summary: '调研完成',
      deliverables: [],
      taskUpdate: {
        status: 'waiting',
        waitingCategory: 'external',
        waitingSummary: '等 upstream/other#501 修复',
        removeWatchRefs: ['example/project#401'],
      },
    },
  });
  assert.deepEqual(
    loop.store.projects.getBusinessTask('proj', btId).watches.map(w => w.ref),
    ['upstream/other#501'],
  );

  await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'close-watch-bt',
      businessTaskId: btId,
      outcome: 'delivered',
      summary: '暂时结单',
      autoFinishWorkers: false,
    },
  });
  const getCallsBeforeClosedPoll = github.getCalls.filter(c => c.repository === 'upstream/other').length;
  const commentCallsBeforeClosedPoll = github.commentCalls.filter(c => c.repository === 'upstream/other').length;
  github.sources[1] = issue(501, {
    ...extIssue,
    title: 'Changed while task closed',
    updatedAt: '2026-11-04T03:00:00Z',
  });
  await loop.collect();
  assert.equal(github.getCalls.filter(c => c.repository === 'upstream/other').length, getCallsBeforeClosedPoll);
  assert.equal(github.commentCalls.filter(c => c.repository === 'upstream/other').length, commentCallsBeforeClosedPoll);
  assert.equal(watchEvents(loop.store, coordId).length, 0);

  await loop.projectCall(coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'reopen',
      requestId: 'reopen-watch-bt',
      businessTaskId: btId,
      status: 'waiting',
      waitingCategory: 'external',
      waitingSummary: '继续跟进 upstream/other#501',
      summary: '重新打开继续监听',
    },
  });
  await loop.collect();
  assert.equal(github.getCalls.filter(c => c.repository === 'upstream/other').length, getCallsBeforeClosedPoll + 1);
  assert.equal(watchEvents(loop.store, coordId).length, 1);
  const resumedPayload = parseEventPayload(watchEvents(loop.store, coordId)[0]!.message.text);
  assert.equal(resumedPayload.watchRef, 'upstream/other#501');
});

test('watch error resilience: 404 records error without coordinator spam, backs off until retry interval, recovers, and rate limit short-circuits', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-ext-watch-errors-'));
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'OpenTest',
      directory: repoDir,
      repositories: [],
    }],
  });

  let nowMs = 1_700_000_000_000;
  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(
    config,
    { github, feishu: new FeishuFake(), codex: new CodexFake() },
    undefined,
    { now: () => nowMs, watchErrorRetryMs: 60_000 },
  );
  t.after(() => loop.close());
  await loop.projects.ensure();
  const coordId = loop.store.projects.routing('proj')!.coordinatorTaskId;

  const healthyTarget = issue(10, {
    id: 'ok-10',
    repository: 'ext/ok',
    url: 'https://github.com/ext/ok/issues/10',
    updatedAt: '2026-11-04T01:00:00Z',
  });
  github.sources = [healthyTarget];

  const created = z.object({ businessTask: businessTaskSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'create-err-watch',
      title: '测试错误容错监听',
      status: 'waiting',
      waitingCategory: 'external',
      waitingSummary: '等外部仓库 404 恢复',
      watchRefs: ['ext/missing#404', 'ext/ok#10'],
      source: { kind: 'manual' },
    },
  }));
  const btId = created.businessTask.id;

  await loop.collect();
  assert.equal(watchEvents(loop.store, coordId).length, 0, '404 must NOT spam coordinator mailbox');
  const afterErr = loop.store.projects.getBusinessTask('proj', btId);
  const w404 = afterErr.watches.find(w => w.ref === 'ext/missing#404');
  const wOk = afterErr.watches.find(w => w.ref === 'ext/ok#10');
  assert.equal(w404?.syncStatus, 'error');
  assert.match(w404?.lastError ?? '', /Issue unavailable/);
  assert.equal(wOk?.syncStatus, 'active');
  assert.equal(wOk?.remoteState, 'open');
  assert.ok(loop.store.diagnostics().some(d => d.scope === 'watch:proj:ext/missing#404'));

  nowMs += 30_000;
  const missingGetsBeforeBackoff = github.getCalls.filter(c => c.repository === 'ext/missing').length;
  await loop.collect();
  assert.equal(github.getCalls.filter(c => c.repository === 'ext/missing').length, missingGetsBeforeBackoff);

  nowMs += 31_000;
  github.sources.push(issue(404, {
    id: 'recovered-404',
    repository: 'ext/missing',
    url: 'https://github.com/ext/missing/issues/404',
    title: 'Recovered external issue',
    updatedAt: '2026-11-04T02:00:00Z',
  }));
  await loop.collect();
  assert.equal(github.getCalls.filter(c => c.repository === 'ext/missing').length, missingGetsBeforeBackoff + 1);
  const afterRecover = loop.store.projects.getBusinessTask('proj', btId).watches.find(w => w.ref === 'ext/missing#404');
  assert.equal(afterRecover?.syncStatus, 'active');
  assert.equal(afterRecover?.lastError, null);
  assert.equal(afterRecover?.title, 'Recovered external issue');

  const okGetsBeforeRateLimit = github.getCalls.filter(c => c.repository === 'ext/ok').length;
  github.getErrorFor = (repo) => (repo === 'ext/missing' ? new GitHubRateLimitError(429, nowMs + 60_000) : null);
  await loop.collect();
  assert.equal(github.getCalls.filter(c => c.repository === 'ext/ok').length, okGetsBeforeRateLimit);
});

test('GitHubAdapter parses draft and pull_request.merged_at in list() and get(), and collects PR comments', async () => {
  const rawDraftPr = {
    node_id: 'PR_draft_1',
    number: 11,
    html_url: 'https://github.com/owner/repo/pull/11',
    title: 'Draft PR',
    body: 'WIP',
    state: 'open',
    draft: true,
    assignees: [{ login: 'alice' }],
    labels: [{ name: 'wip' }],
    type: null,
    updated_at: '2026-11-04T01:00:00Z',
    pull_request: { merged_at: null },
  };
  const rawMergedPr = {
    ...rawDraftPr,
    node_id: 'PR_merged_2',
    number: 12,
    html_url: 'https://github.com/owner/repo/pull/12',
    title: 'Merged PR',
    state: 'closed',
    draft: false,
    pull_request: { merged_at: '2026-11-04T02:00:00Z' },
  };
  const rawComment = {
    node_id: 'IC_pr_1',
    html_url: 'https://github.com/owner/repo/pull/11#issuecomment-1',
    body: 'LGTM once tests pass',
    user: { login: 'reviewer' },
    created_at: '2026-11-04T01:05:00Z',
    updated_at: '2026-11-04T01:05:00Z',
  };

  const github = new GitHubAdapter({ token: 'test-token' }, async url => {
    const href = String(url);
    if (href.includes('/issues/11/comments')) return Response.json([rawComment]);
    if (href.endsWith('/issues/11')) return Response.json(rawDraftPr);
    if (href.endsWith('/issues/12')) return Response.json(rawMergedPr);
    if (href.includes('/issues?')) return Response.json([rawDraftPr, rawMergedPr]);
    return new Response('', { status: 404 });
  });

  const listed = [];
  for await (const item of github.list({
    name: 'owner/repo',
    criteria: {
      states: ['open', 'closed'],
      assigneesAny: [],
      taskTypes: null,
      labelsAll: [],
      labelsAny: [],
      labelsNone: [],
      nativeTypes: {},
      typeLabels: {},
      ignoreAuthors: [],
      ignoreCommentPatterns: [],
    },
  })) {
    listed.push(item);
  }
  assert.equal(listed.length, 2);
  assert.equal(listed[0]?.isPullRequest, true);
  assert.equal(listed[0]?.draft, true);
  assert.equal(listed[0]?.mergedAt, null);
  assert.equal(listed[1]?.isPullRequest, true);
  assert.equal(listed[1]?.draft, false);
  assert.equal(listed[1]?.mergedAt, '2026-11-04T02:00:00Z');

  const gotMerged = await github.get('owner/repo', 12);
  assert.equal(gotMerged.draft, false);
  assert.equal(gotMerged.mergedAt, '2026-11-04T02:00:00Z');
  assert.deepEqual(deriveWatchRemoteState(gotMerged), { kind: 'pull_request', remoteState: 'merged' });

  const commentsWithoutSourceId = [];
  for await (const c of github.comments('owner/repo', 11)) {
    commentsWithoutSourceId.push(c);
  }
  assert.equal(commentsWithoutSourceId.length, 1);
  assert.equal(commentsWithoutSourceId[0]?.sourceId, 'PR_draft_1');
  assert.equal(commentsWithoutSourceId[0]?.body, 'LGTM once tests pass');
});

test('self-linked tracked issues are omitted from watchRefs on create/update/reopen and hidden for legacy rows while preserving cross-task and external watches', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-watch-self-dedup-'));
  const repoDir = join(root, 'repo');
  await mkdir(repoDir, { recursive: true });
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'OpenTest',
      directory: repoDir,
      repositories: [{
        name: 'crysound/OpenTest',
        criteria: { states: ['open'], assigneesAny: ['owner'], taskTypes: ['bug'] },
      }],
    }],
  });

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(() => loop.close());
  await loop.projects.ensure();
  const coordId = loop.store.projects.routing('proj')!.coordinatorTaskId;

  const primary2199 = issue(2199, {
    id: 'gh-issue-2199',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2199',
    title: 'Primary tracked bug #2199',
    assignees: ['owner'],
    labels: ['bug'],
    updatedAt: '2026-12-28T01:00:00Z',
  });
  const tracked2051 = issue(2051, {
    id: 'gh-issue-2051',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/issues/2051',
    title: 'Other tracked bug #2051',
    assignees: ['owner'],
    labels: ['bug'],
    updatedAt: '2026-12-28T01:00:00Z',
  });
  const externalPr2180 = issue(2180, {
    id: 'gh-pr-2180',
    repository: 'crysound/OpenTest',
    url: 'https://github.com/crysound/OpenTest/pull/2180',
    title: 'External PR #2180',
    isPullRequest: true,
    draft: false,
    mergedAt: null,
    assignees: [],
    labels: [],
    updatedAt: '2026-12-28T01:00:00Z',
  });
  github.sources = [primary2199, tracked2051, externalPr2180];
  await loop.collect();

  const created = z.object({ businessTask: businessTaskSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'create-2199-self-watch',
      title: 'Fix #2199',
      status: 'open',
      source: { kind: 'issue', issueId: primary2199.id },
      watchRefs: ['crysound/OpenTest#2199', 'https://github.com/crysound/OpenTest/pull/2180', 'crysound/OpenTest#2051'],
    },
  }));
  assert.deepEqual(
    created.businessTask.watches.map(w => w.ref),
    ['crysound/OpenTest#2051', 'crysound/OpenTest#2180'],
    'self-linked tracked issue #2199 must be omitted while external PR #2180 and cross-task #2051 remain',
  );

  const afterAddSelf = z.object({ businessTask: businessTaskSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'update-add-self-2199',
      businessTaskId: created.businessTask.id,
      addWatchRefs: ['crysound/OpenTest#2199'],
    },
  }));
  assert.deepEqual(afterAddSelf.businessTask.watches.map(w => w.ref), ['crysound/OpenTest#2051', 'crysound/OpenTest#2180']);

  const afterLink2051 = z.object({ businessTask: businessTaskSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'update',
      requestId: 'update-link-2051',
      businessTaskId: created.businessTask.id,
      addIssueIds: [tracked2051.id],
    },
  }));
  assert.deepEqual(
    afterLink2051.businessTask.watches.map(w => w.ref),
    ['crysound/OpenTest#2180'],
    'linking tracked #2051 onto the task must prune its redundant watch row',
  );

  const otherTask = z.object({ businessTask: businessTaskSchema }).parse(await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'create',
      requestId: 'create-other-watching-2051',
      title: 'AutoTest waiting on #2051',
      status: 'waiting',
      waitingCategory: 'external',
      waitingSummary: '等 OpenTest#2051 修复',
      watchRefs: ['crysound/OpenTest#2051'],
      source: { kind: 'manual' },
    },
  }));
  assert.deepEqual(otherTask.businessTask.watches.map(w => w.ref), ['crysound/OpenTest#2051']);

  loop.store.db.prepare(`
    INSERT OR IGNORE INTO project_watch_targets (
      project_id, repository, repository_norm, number, github_node_id, kind, sync_status, remote_state,
      url, title, assignees_json, labels_json, updated_at, merged_at, content_hash, revision_seq,
      comments_hydrated, comments_since, last_synced_at, last_error, created_at, updated_local_at
    ) VALUES ('proj', 'crysound/OpenTest', 'crysound/opentest', 2199, 'gh-issue-2199', 'issue', 'active', 'open',
      'https://github.com/crysound/OpenTest/issues/2199', 'Primary tracked bug #2199', '["owner"]', '["bug"]',
      '2026-12-28T01:00:00Z', NULL, 'legacy-hash', 1, 1, NULL, 1000, NULL, 1000, 1000)
  `).run();
  loop.store.db.prepare(`
    INSERT OR IGNORE INTO business_task_watches (project_id, business_task_id, repository, repository_norm, number, created_at)
    VALUES ('proj', ?, 'crysound/OpenTest', 'crysound/opentest', 2199, 1000)
  `).run(created.businessTask.id);

  assert.deepEqual(
    loop.store.projects.getBusinessTask('proj', created.businessTask.id).watches.map(w => w.ref),
    ['crysound/OpenTest#2180'],
  );
  assert.deepEqual(
    loop.store.projects.listBusinessTasks('proj').find(bt => bt.id === created.businessTask.id)?.watches.map(w => w.ref),
    ['crysound/OpenTest#2180'],
  );
  assert.equal(
    loop.store.projects.activeWatchTargets('proj', Date.now(), 60_000).some(w => w.number === 2199),
    false,
    'legacy self-tracked watch #2199 must not be polled as an external watch target',
  );
  assert.deepEqual(
    loop.store.projects.watchingActiveBusinessTasks('proj', 'crysound/OpenTest', 2199),
    [],
  );

  const intakeBefore = intakeEvents(loop.store, coordId).length;
  github.sources[0] = issue(2199, {
    ...primary2199,
    assignees: ['colleague'],
    updatedAt: '2026-12-28T02:00:00Z',
  });
  await loop.collect();
  assert.equal(intakeEvents(loop.store, coordId).length, intakeBefore + 1);
  assert.equal(watchEvents(loop.store, coordId).some(ev => ev.message.text.includes('crysound/OpenTest#2199')), false);

  await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'close',
      requestId: 'close-2199',
      businessTaskId: created.businessTask.id,
      outcome: 'delivered',
      summary: 'Closed',
      autoFinishWorkers: false,
    },
  });
  await callCoordinatorTool(loop, coordId, {
    tool: 'manage_business_task',
    arguments: {
      action: 'reopen',
      requestId: 'reopen-2199',
      businessTaskId: created.businessTask.id,
      status: 'open',
      summary: 'Reopen for followup',
    },
  });
  const rawSelfRows = loop.store.db.prepare(
    'SELECT COUNT(*) AS cnt FROM business_task_watches WHERE business_task_id = ? AND number = 2199',
  ).get(created.businessTask.id) as { cnt: number };
  assert.equal(rawSelfRows.cnt, 0);
});
