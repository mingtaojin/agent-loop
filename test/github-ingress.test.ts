import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { GitHubRateLimitError } from '../src/ports.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

test('GitHubIngress records filtered issues, persists tracked issues/comments and unified revisions, wakes only Coordinator, and deduplicates unchanged polls', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-ingress-'));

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
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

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

test('GitHubIngress uses incremental since, skips unchanged closed issues, re-syncs on closed-issue comment updates, and pauses on rate limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-opt-'));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 1 },
    projects: [{
      id: 'proj',
      name: 'GitHub Ingress Opt',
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
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  const openIssue = issue(201, { title: 'Open bug', updatedAt: '2026-12-18T10:00:00Z' });
  const closingIssue = issue(202, { title: 'Closing bug', updatedAt: '2026-12-18T10:00:00Z' });
  github.sources = [openIssue, closingIssue];

  // Poll 1: full list (no since), both issues open -> comments fetched with sourceId; stale historical HTTP 403 rollups cleared automatically
  loop.store.db.prepare(
    'INSERT INTO diagnostic_rollups (scope, fingerprint, first_created_at, last_created_at, count, message) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('project:proj:issue-old-closed', 'fp-stale-403', 1000, 1000, 500, 'GitHub request failed with HTTP 403');
  loop.store.db.prepare(
    'INSERT INTO diagnostic_rollups (scope, fingerprint, first_created_at, last_created_at, count, message) VALUES (?, ?, ?, ?, ?, ?)',
  ).run('github:example/project', 'fp-repo-403', 1000, 1000, 900, 'GitHub request failed with HTTP 403');
  await loop.collect();
  assert.equal(loop.store.diagnostics().filter(d => d.message.includes('HTTP 403')).length, 0, 'Stale historical 403 rollups must clear after healthy sync');
  assert.equal(github.listCalls.length, 1);
  assert.equal(github.listCalls[0]?.since, undefined);
  assert.deepEqual(
    github.commentCalls.map(c => ({ number: c.number, sourceId: c.sourceId })),
    [{ number: 201, sourceId: 'issue-201' }, { number: 202, sourceId: 'issue-202' }],
  );

  // Close issue 202 and poll 2 -> uses since, syncs closing transition once
  github.sources[1] = issue(202, { title: 'Closing bug', state: 'closed', updatedAt: '2026-12-18T10:05:00Z' });
  github.commentCalls.length = 0;
  await loop.collect();
  assert.equal(github.listCalls.length, 2);
  assert.ok(github.listCalls[1]?.since, 'Second poll must pass incremental since watermark');
  assert.deepEqual(github.commentCalls.map(c => c.number), [201, 202]);

  // Poll 3: issue 202 remains closed with unchanged updatedAt -> skipped! Only open issue 201 polls comments.
  github.commentCalls.length = 0;
  await loop.collect();
  assert.deepEqual(github.commentCalls.map(c => c.number), [201]);

  // Poll 4: someone posts a new comment on closed issue 202 (bumping updatedAt) -> immediately re-synced!
  github.sources[1] = issue(202, { title: 'Closing bug', state: 'closed', updatedAt: '2026-12-18T10:15:00Z' });
  github.sourceComments.push({
    id: 'comment-202-reopen-note',
    sourceId: 'issue-202',
    url: 'https://github.com/example/project/issues/202#issuecomment-1',
    author: 'qa',
    body: 'Reproduced again after close.',
    createdAt: '2026-12-18T10:15:00Z',
    updatedAt: '2026-12-18T10:15:00Z',
  });
  github.commentCalls.length = 0;
  await loop.collect();
  assert.deepEqual(github.commentCalls.map(c => c.number), [201, 202]);
  const storedComments = loop.store.db.prepare('SELECT comment_id FROM project_comments WHERE project_id = ?').all('proj') as Array<{ comment_id: string }>;
  assert.deepEqual(storedComments.map(r => r.comment_id), ['comment-202-reopen-note']);

  // Poll 5: simulate rate limit during comment refresh -> aborts immediately with single github:rate_limit diagnostic and cools down next poll
  github.sources.push(issue(203, { title: 'Third open bug', updatedAt: '2026-12-18T10:20:00Z' }));
  github.commentsError = new GitHubRateLimitError(403, Date.now() + 120_000, 'rate limit exceeded');
  github.commentCalls.length = 0;
  const listCallsBeforeLimit = github.listCalls.length;
  await loop.collect();
  assert.equal(github.commentCalls.length, 1, 'Must abort comment loop immediately on first rate-limit error');
  assert.ok(loop.store.diagnostics().some(d => d.scope === 'github:rate_limit' && d.message.includes('HTTP 403')));
  assert.equal(
    loop.store.diagnostics().filter(d => d.scope.startsWith('project:proj:')).length,
    0,
    'Rate limit must not spam per-issue 403 diagnostics',
  );

  // Poll 6 during cooldown -> zero GitHub calls made
  await loop.collect();
  assert.equal(github.listCalls.length, listCallsBeforeLimit + 1, 'Cooldown must skip list() calls');
  assert.equal(github.commentCalls.length, 1, 'Cooldown must skip comments() calls');
});
