import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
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
