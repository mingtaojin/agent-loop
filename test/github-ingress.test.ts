import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { businessTaskSchema } from '../src/domain.js';
import * as ports from '../src/ports.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

test('GitHubIngress records filtered issues, persists tracked issues/comments and unified revisions, wakes only Coordinator, and deduplicates unchanged polls', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-ingress-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'proj',
      name: 'GitHub Ingress Project',
      directory: root,
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], taskTypes: ['bug'] },
      }],
    }],
  });

  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(() => loop.close());

  const trackedIssue = issue(101, { title: 'Crash on startup', nativeType: 'Bug', labels: ['bug'] });
  const filteredPr = issue(102, { title: 'Refactor PR', isPullRequest: true, nativeType: 'Bug' });
  const filteredType = issue(103, { title: 'Feature wish', nativeType: 'Feature', labels: ['enhancement'] });
  github.sources = [trackedIssue, filteredPr, filteredType];
  github.sourceComments = [{
    id: 'comment-1',
    sourceId: trackedIssue.id,
    url: 'https://github.com/example/project/issues/101#issuecomment-1',
    author: 'reporter',
    body: 'Reproduced on macOS 15.',
    createdAt: '2026-11-04T01:00:00Z',
    updatedAt: '2026-11-04T01:00:00Z',
  }];

  await loop.collect();

  const projectState = loop.store.projects.project('proj');
  assert.ok(projectState);
  const coordinatorId = projectState.coordinatorTaskId;

  const issueRows = loop.store.db.prepare(
    'SELECT issue_id, match_status, match_reason, revision_seq FROM project_issues WHERE project_id = ? ORDER BY issue_id',
  ).all('proj') as Array<{ issue_id: string; match_status: string; match_reason: string; revision_seq: number }>;
  assert.deepEqual(
    issueRows.map(row => ({ id: row.issue_id, status: row.match_status })),
    [
      { id: 'issue-101', status: 'tracked' },
      { id: 'issue-102', status: 'filtered' },
      { id: 'issue-103', status: 'filtered' },
    ],
  );
  assert.ok(issueRows.every(row => row.match_reason.length > 0));

  const revisionRows = (loop.store.db.prepare(
    'SELECT object_kind, object_id, revision_seq FROM github_revisions WHERE project_id = ? ORDER BY object_kind, object_id, revision_seq',
  ).all('proj') as Array<{ object_kind: string; object_id: string; revision_seq: number }>).map(row => ({ ...row }));
  assert.deepEqual(revisionRows, [
    { object_kind: 'comment', object_id: 'comment-1', revision_seq: 1 },
    { object_kind: 'issue', object_id: 'issue-101', revision_seq: 1 },
  ]);

  const workers = loop.tasks().filter(task => loop.store.actors.membership(task.id)?.role === 'worker');
  assert.equal(workers.length, 0, 'GitHub polling must never auto-dispatch workers');

  const mailboxAfterFirst = loop.store.mailbox.inputs(coordinatorId);
  assert.equal(mailboxAfterFirst.filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue').length, 1);
  assert.equal(mailboxAfterFirst.filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_comment').length, 1);

  await loop.collect();

  const revisionsAfterSecond = loop.store.db.prepare(
    'SELECT COUNT(*) AS count FROM github_revisions WHERE project_id = ?',
  ).get('proj') as { count: number };
  assert.equal(revisionsAfterSecond.count, 2);
  assert.equal(loop.store.mailbox.inputs(coordinatorId).length, mailboxAfterFirst.length);

  github.sources[0] = issue(101, { title: 'Crash on startup (updated)', body: 'New details', updatedAt: '2026-11-04T02:00:00Z' });
  await loop.collect();

  const revisionsAfterEdit = (loop.store.db.prepare(
    'SELECT object_kind, object_id, revision_seq FROM github_revisions WHERE project_id = ? AND object_kind = ? ORDER BY revision_seq',
  ).all('proj', 'issue') as Array<{ object_kind: string; object_id: string; revision_seq: number }>).map(row => ({ ...row }));
  assert.deepEqual(revisionsAfterEdit, [
    { object_kind: 'issue', object_id: 'issue-101', revision_seq: 1 },
    { object_kind: 'issue', object_id: 'issue-101', revision_seq: 2 },
  ]);
  assert.equal(loop.store.mailbox.inputs(coordinatorId).length, mailboxAfterFirst.length + 1);
});

test('GitHubIngress switches to incremental list and repository-level comment polling after first sync without per-issue get or comment loops', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-incremental-'));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'proj',
      name: 'Incremental Project',
      directory: root,
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], taskTypes: ['bug'] },
      }],
    }],
  });

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  const issue101 = issue(101, { updatedAt: '2026-11-04T00:10:00Z' });
  const issue102 = issue(102, { updatedAt: '2026-11-04T00:20:00Z' });
  const untrackedIssue = issue(999, { nativeType: 'Feature', labels: ['enhancement'], updatedAt: '2026-11-04T00:05:00Z' });
  github.sources = [issue101, issue102, untrackedIssue];
  github.sourceComments = [{
    id: 'comment-101-1',
    sourceId: issue101.id,
    url: `${issue101.url}#issuecomment-1`,
    author: 'alice',
    body: 'Initial report.',
    createdAt: '2026-11-04T00:25:00Z',
    updatedAt: '2026-11-04T00:25:00Z',
  }];

  const projectReadSpy = t.mock.method(loop.store.projects, 'project');

  await loop.collect();

  assert.equal(github.listCalls.length, 1);
  assert.equal(github.listCalls[0]?.since, undefined);
  assert.equal(github.getCalls.length, 0);
  assert.deepEqual(
    github.commentCalls.map(call => ({ number: call.number, sourceId: call.sourceId })),
    [
      { number: 101, sourceId: 'issue-101' },
      { number: 102, sourceId: 'issue-102' },
    ],
  );
  assert.equal(github.repositoryCommentCalls.length, 0);

  await loop.collect();

  assert.equal(github.listCalls.length, 2);
  assert.equal(github.listCalls[1]?.since, '2026-11-04T00:19:58.000Z');
  assert.equal(github.getCalls.length, 0);
  assert.equal(github.commentCalls.length, 2);
  assert.equal(github.repositoryCommentCalls.length, 1);
  assert.equal(github.repositoryCommentCalls[0]?.repository, 'example/project');
  assert.equal(github.repositoryCommentCalls[0]?.since, '2026-11-04T00:24:00.000Z');

  await loop.collect();

  assert.equal(github.listCalls.length, 3);
  assert.equal(github.listCalls[2]?.since, github.listCalls[1]?.since);
  assert.equal(github.getCalls.length, 0);
  assert.equal(github.commentCalls.length, 2);
  assert.equal(github.repositoryCommentCalls.length, 2);
  assert.equal(github.repositoryCommentCalls[1]?.since, github.repositoryCommentCalls[0]?.since);

  github.sourceComments.push(
    {
      id: 'comment-999-1',
      sourceId: untrackedIssue.id,
      url: `${untrackedIssue.url}#issuecomment-999`,
      author: 'outsider',
      body: 'Untracked noise.',
      createdAt: '2026-11-04T00:30:00Z',
      updatedAt: '2026-11-04T00:30:00Z',
    },
    {
      id: 'comment-102-1',
      sourceId: issue102.id,
      url: `${issue102.url}#issuecomment-2`,
      author: 'bob',
      body: 'New comment on tracked issue.',
      createdAt: '2026-11-04T00:31:00Z',
      updatedAt: '2026-11-04T00:31:00Z',
    },
  );

  await loop.collect();
  await loop.collect();

  assert.equal(github.getCalls.length, 0);
  assert.equal(github.commentCalls.length, 2);
  assert.equal(github.repositoryCommentCalls.length, 4);
  assert.equal(github.repositoryCommentCalls[3]?.since, '2026-11-04T00:30:58.000Z');
  assert.equal(projectReadSpy.mock.callCount(), 0);

  const state = loop.store.projects.project('proj');
  assert.ok(state);
  assert.deepEqual(state.comments.map(item => item.id), ['comment-101-1', 'comment-102-1']);
});

test('GitHubIngress skips closed and historical archived issues during comment sync and re-hydrates when reopened or reactivated', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-active-filter-'));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'proj',
      name: 'Active Filter Project',
      directory: root,
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], taskTypes: ['bug'] },
      }],
    }],
  });

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  const issue201 = issue(201, { updatedAt: '2026-11-04T01:00:00Z' });
  const issue202 = issue(202, { updatedAt: '2026-11-04T01:01:00Z' });
  const issue203 = issue(203, { updatedAt: '2026-11-04T01:02:00Z' });
  github.sources = [issue201, issue202, issue203];

  await loop.collect();
  const coordinatorId = loop.store.projects.routing('proj')!.coordinatorTaskId;
  assert.deepEqual(
    loop.store.projects.activeTrackedIssues('proj').map(item => item.id),
    ['issue-201', 'issue-202', 'issue-203'],
  );
  assert.equal(github.commentCalls.length, 3);

  const dispatched = z.object({ businessTaskId: businessTaskSchema.shape.id }).parse(await loop.projectAction(coordinatorId, {
    action: 'dispatch',
    requestId: 'biz-203',
    source: { kind: 'issue', issueId: 'issue-203' },
    role: 'worker',
    prompt: 'Fix issue 203.',
    execution: testExecution.worker,
  }));
  const businessTask = loop.store.projects.getBusinessTask('proj', dispatched.businessTaskId);
  await loop.projectAction(coordinatorId, {
    action: 'set_business_task_lifecycle',
    requestId: 'archive-203',
    businessTaskId: businessTask.id,
    expectedVersion: businessTask.version,
    lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Completed and archived.' },
  });

  github.sources[1] = issue(202, { state: 'closed', updatedAt: '2026-11-04T01:05:00Z' });
  github.sourceComments.push(
    {
      id: 'comment-202-closed',
      sourceId: 'issue-202',
      url: `${issue202.url}#issuecomment-closed`,
      author: 'reporter',
      body: 'Comment while closed.',
      createdAt: '2026-11-04T01:06:00Z',
      updatedAt: '2026-11-04T01:06:00Z',
    },
    {
      id: 'comment-203-archived',
      sourceId: 'issue-203',
      url: `${issue203.url}#issuecomment-archived`,
      author: 'reporter',
      body: 'Comment while archived.',
      createdAt: '2026-11-04T01:07:00Z',
      updatedAt: '2026-11-04T01:07:00Z',
    },
    {
      id: 'comment-201-active',
      sourceId: 'issue-201',
      url: `${issue201.url}#issuecomment-active`,
      author: 'reporter',
      body: 'Comment on active issue.',
      createdAt: '2026-11-04T01:08:00Z',
      updatedAt: '2026-11-04T01:08:00Z',
    },
  );

  await loop.collect();

  assert.deepEqual(
    loop.store.projects.activeTrackedIssues('proj').map(item => item.id),
    ['issue-201'],
  );
  assert.equal(github.commentCalls.length, 3);
  assert.deepEqual(loop.store.projects.project('proj')?.comments.map(item => item.id), ['comment-201-active']);

  github.sources[1] = issue(202, { state: 'open', updatedAt: '2026-11-04T01:15:00Z' });
  const archivedTask = loop.store.projects.getBusinessTask('proj', businessTask.id);
  await loop.projectAction(coordinatorId, {
    action: 'set_business_task_lifecycle',
    requestId: 'reopen-203',
    businessTaskId: archivedTask.id,
    expectedVersion: archivedTask.version,
    lifecycle: { kind: 'active', summary: 'Reopened for follow-up.' },
  });

  await loop.collect();

  assert.deepEqual(
    loop.store.projects.activeTrackedIssues('proj').map(item => item.id),
    ['issue-201', 'issue-202', 'issue-203'],
  );
  assert.deepEqual(
    github.commentCalls.slice(3).map(call => ({ number: call.number, sourceId: call.sourceId })),
    [
      { number: 202, sourceId: 'issue-202' },
      { number: 203, sourceId: 'issue-203' },
    ],
  );
  assert.deepEqual(
    loop.store.projects.project('proj')?.comments.map(item => item.id).sort(),
    ['comment-201-active', 'comment-202-closed', 'comment-203-archived'],
  );
});

test('GitHubIngress does not advance since after failed list and short-circuits immediately on GitHubRateLimitError', async t => {
  assert.equal(typeof ports.GitHubRateLimitError, 'function');
  const RateLimitError = ports.GitHubRateLimitError;

  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-ratelimit-'));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'proj',
      name: 'Rate Limit Project',
      directory: root,
      repositories: [
        { name: 'example/repo-a', criteria: { states: ['open'], taskTypes: ['bug'] } },
        { name: 'example/repo-b', criteria: { states: ['open'], taskTypes: ['bug'] } },
      ],
    }],
  });

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  github.sources = [
    issue(1, { id: 'a-1', repository: 'example/repo-a', updatedAt: '2026-11-04T02:00:00Z' }),
    issue(2, { id: 'a-2', repository: 'example/repo-a', updatedAt: '2026-11-04T02:01:00Z' }),
    issue(3, { id: 'b-3', repository: 'example/repo-b', updatedAt: '2026-11-04T02:02:00Z' }),
  ];

  github.listFailureAfter = 1;
  await loop.collect();
  github.listFailureAfter = null;
  await loop.collect();

  const repoAListCalls = github.listCalls.filter(call => call.repository === 'example/repo-a');
  assert.equal(repoAListCalls.length, 2);
  assert.equal(repoAListCalls[0]?.since, undefined);
  assert.equal(repoAListCalls[1]?.since, undefined);
  assert.equal(loop.store.projects.activeTrackedIssues('proj').length, 3);

  const listCountBefore = github.listCalls.length;
  const getCountBefore = github.getCalls.length;
  const commentCountBefore = github.commentCalls.length;
  const repoCommentCountBefore = github.repositoryCommentCalls.length;
  const diagnosticsBefore = loop.store.diagnostics().length;

  github.listError = new RateLimitError(429, Date.now() + 60_000);
  await loop.collect();

  assert.equal(github.listCalls.length, listCountBefore + 1);
  assert.equal(github.getCalls.length, getCountBefore);
  assert.equal(github.commentCalls.length, commentCountBefore);
  assert.equal(github.repositoryCommentCalls.length, repoCommentCountBefore);
  assert.equal(loop.store.diagnostics().length, diagnosticsBefore + 1);

  github.listError = null;
  github.repositoryCommentsError = new RateLimitError(403, Date.now() + 60_000);
  const repoCommentsBeforeSecond = github.repositoryCommentCalls.length;
  const diagnosticsBeforeSecond = loop.store.diagnostics().length;
  await loop.collect();

  assert.equal(github.repositoryCommentCalls.length, repoCommentsBeforeSecond + 1);
  assert.equal(loop.store.diagnostics().length, diagnosticsBeforeSecond + 1);
});
