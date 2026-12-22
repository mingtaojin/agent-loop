import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { configSchema, ExecutionConfigWatcher, loadConfig } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { GITHUB_COMMENT_FILTER_SCAN_CHARS, validateSafeCommentPattern } from '../src/github-filter.js';
import type { GitHubFilteredCommentAuditEntry } from '../src/ingress/github-ingress.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

test('backward compatibility: legacy config without ignoreAuthors/ignoreCommentPatterns/githubFilter defaults cleanly and delivers all comments', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-legacy-'));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'Legacy Project',
      directory: root,
      repositories: [{
        name: 'example/project',
        criteria: { states: ['open'], taskTypes: ['bug'] },
      }],
    }],
  });

  assert.deepEqual(config.projects[0]?.repositories[0]?.criteria.ignoreAuthors, []);
  assert.deepEqual(config.projects[0]?.repositories[0]?.criteria.ignoreCommentPatterns, []);
  assert.equal(config.projects[0]?.githubFilter, undefined);

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  github.sources = [issue(10, { updatedAt: '2026-11-05T00:00:00Z' })];
  github.sourceComments = [{
    id: 'c-bot-1',
    sourceId: 'issue-10',
    url: 'https://github.com/example/project/issues/10#issuecomment-1',
    author: 'codecov[bot]',
    body: 'Coverage 98%',
    createdAt: '2026-11-05T00:01:00Z',
    updatedAt: '2026-11-05T00:01:00Z',
  }];

  await loop.collect();

  const coordinatorId = loop.store.projects.routing('proj')!.coordinatorTaskId;
  const commentInputs = loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_comment');
  assert.equal(commentInputs.length, 1);
  assert.equal(loop.githubNoiseFilterStats().totalFiltered, 0);
});

test('GitHub L1 filter drops bot authors case-insensitively and bounded comment patterns across hydration and incremental sync without enqueueing coordinator mailbox', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-l1-filter-'));

  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'Filtered Project',
      directory: root,
      githubFilter: {
        ignoreAuthors: ['  Codecov[bot]  '],
        ignoreCommentPatterns: ['^<!--\\s*coverage-report\\s*-->'],
      },
      repositories: [{
        name: 'example/project',
        criteria: {
          states: ['open'],
          taskTypes: ['bug'],
          ignoreAuthors: ['github-actions[bot]'],
          ignoreCommentPatterns: [
            '^deploy preview for .+ ready',
            'this (?:pr|issue) has been automatically marked as stale',
          ],
        },
      }],
    }],
  });

  const auditLog: GitHubFilteredCommentAuditEntry[] = [];
  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(
    config,
    { github, feishu: new FeishuFake(), codex: new CodexFake() },
    undefined,
    { onFilteredGitHubComment: entry => auditLog.push(entry) },
  );
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });

  github.sources = [issue(50, { updatedAt: '2026-11-05T01:00:00Z' })];
  github.sourceComments = [
    {
      id: 'c-bot-codecov',
      sourceId: 'issue-50',
      url: 'https://github.com/example/project/issues/50#issuecomment-1',
      author: 'CODECOV[BOT]',
      body: 'Report generated.',
      createdAt: '2026-11-05T01:01:00Z',
      updatedAt: '2026-11-05T01:01:00Z',
    },
    {
      id: 'c-pattern-stale',
      sourceId: 'issue-50',
      url: 'https://github.com/example/project/issues/50#issuecomment-2',
      author: 'stale-helper',
      body: 'This issue has been automatically marked as stale due to inactivity.',
      createdAt: '2026-11-05T01:02:00Z',
      updatedAt: '2026-11-05T01:02:00Z',
    },
    {
      id: 'c-human-1',
      sourceId: 'issue-50',
      url: 'https://github.com/example/project/issues/50#issuecomment-3',
      author: 'alice',
      body: 'Still reproducible on Node 24.',
      createdAt: '2026-11-05T01:03:00Z',
      updatedAt: '2026-11-05T01:03:00Z',
    },
  ];

  // First sync: per-issue hydration
  await loop.collect();

  const coordinatorId = loop.store.projects.routing('proj')!.coordinatorTaskId;
  const commentInputsAfterFirst = () => loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_comment');

  assert.equal(commentInputsAfterFirst().length, 1);
  assert.match(commentInputsAfterFirst()[0]!.message.text, /Still reproducible on Node 24/);
  assert.deepEqual(loop.store.projects.project('proj')?.comments.map(c => c.id), ['c-human-1']);
  assert.equal(loop.store.diagnostics().length, 0);

  const statsAfterFirst = loop.githubNoiseFilterStats();
  assert.equal(statsAfterFirst.totalFiltered, 2);
  assert.equal(statsAfterFirst.byRule.ignoreAuthors, 1);
  assert.equal(statsAfterFirst.byRule.ignoreCommentPatterns, 1);
  assert.equal(auditLog.length, 2);

  // Second poll with no new comments (incremental overlap window): must NOT double-count filtered comments
  await loop.collect();
  assert.equal(loop.githubNoiseFilterStats().totalFiltered, 2);
  assert.equal(auditLog.length, 2);

  // Third poll: incremental repositoryComments receives more bot/pattern noise and one human reply
  // plus a comment whose pattern only appears beyond the 4KB scan bound (must NOT be dropped).
  github.sourceComments.push(
    {
      id: 'c-bot-actions',
      sourceId: 'issue-50',
      url: 'https://github.com/example/project/issues/50#issuecomment-4',
      author: 'GitHub-Actions[bot]',
      body: 'CI workflow summary',
      createdAt: '2026-11-05T01:05:00Z',
      updatedAt: '2026-11-05T01:05:00Z',
    },
    {
      id: 'c-pattern-deploy',
      sourceId: 'issue-50',
      url: 'https://github.com/example/project/issues/50#issuecomment-5',
      author: 'netlify',
      body: 'Deploy preview for docs-site ready!',
      createdAt: '2026-11-05T01:06:00Z',
      updatedAt: '2026-11-05T01:06:00Z',
    },
    {
      id: 'c-pattern-beyond-bound',
      sourceId: 'issue-50',
      url: 'https://github.com/example/project/issues/50#issuecomment-6',
      author: 'bob',
      body: `${'Detailed stack trace line.\n'.repeat(Math.ceil((GITHUB_COMMENT_FILTER_SCAN_CHARS + 128) / 27))}this issue has been automatically marked as stale`,
      createdAt: '2026-11-05T01:07:00Z',
      updatedAt: '2026-11-05T01:07:00Z',
    },
  );

  await loop.collect();

  assert.equal(commentInputsAfterFirst().length, 2);
  assert.deepEqual(loop.store.projects.project('proj')?.comments.map(c => c.id), ['c-human-1', 'c-pattern-beyond-bound']);
  const statsAfterThird = loop.githubNoiseFilterStats();
  assert.equal(statsAfterThird.totalFiltered, 4);
  assert.equal(statsAfterThird.byRule.ignoreAuthors, 2);
  assert.equal(statsAfterThird.byRule.ignoreCommentPatterns, 2);
  assert.equal(statsAfterThird.byRepository.length, 1);
  assert.equal(statsAfterThird.byRepository[0]?.total, 4);
  assert.equal(loop.store.diagnostics().length, 0);
});

test('validateSafeCommentPattern and configSchema reject ReDoS constructs, invalid syntax, and oversize bounds while allowing safe patterns', () => {
  const safePatterns = [
    '^<!--\\s*codecov\\b',
    '^<!--\\s*coverage-report\\s*-->',
    '^deploy preview for .+ ready',
    'this (?:pr|issue) has been automatically marked as stale',
    '(?:automatically )?marked as stale',
    '^(?:lgtm|looks good to me)!?$',
    '\\[bot\\]\\s+summary\\s+#\\d{1,6}',
  ];
  for (const pattern of safePatterns) {
    assert.equal(validateSafeCommentPattern(pattern).ok, true, `Expected safe pattern to pass: ${pattern}`);
    const regex = new RegExp(pattern, 'i');
    const start = performance.now();
    regex.test(`${'a '.repeat(2_048)}!`);
    assert.ok(performance.now() - start < 50, `Safe pattern took too long on adversarial input: ${pattern}`);
  }

  const dangerousPatterns = [
    '(a+)+$',
    '([a-zA-Z]+)*$',
    '((a+)?)+$',
    '(a{1,5}){2,}',
    '(a|aa)+$',
    '(a|a)+$',
    '(\\w|\\d)+$',
    '(?:foo|bar)+',
    '(?:foo|foobar)+',
    '(?:(?:a|aa))+x',
    '^(?:\\u{1,})+$',
    '^(?:\\p{1,})+$',
    '^(?:\\x61|a)+$',
    '^(?:\\u0061|a)+$',
    '\\w+_?\\w+!',
    '\\s*a?\\s*$',
    '[\\s\\S]*x[\\s\\S]*y',
    '[\\w\\W]+,[\\w\\W]+;',
    '[a-z]+a[a-z]+a[a-z]+x',
    'a{0,30}a{0,30}b',
    '\\w{0,16}\\w{0,16}\\w{0,16}x',
    '\\w{0,16}\\w{0,16}\\w{0,16}\\w{0,16}x',
    '(?:a|\\w)'.repeat(8) + 'x',
    '(?:a|\\w)'.repeat(16) + 'x',
    'a?'.repeat(8) + 'x',
    '.*.*foo$',
    '\\w+\\w+',
    'a+a+',
    '(a+)\\1',
    '(?<x>a)\\k<x>',
    '(?=foo)bar',
    '(?!foo)bar',
    '(?<=a)b',
    '(?<!a)b',
    'a{1,100}',
    '((((((a))))))',
    '[unclosed',
    '   ',
    'a'.repeat(300),
  ];
  for (const pattern of dangerousPatterns) {
    const check = validateSafeCommentPattern(pattern);
    assert.equal(check.ok, false, `Expected unsafe pattern to be rejected: ${pattern}`);
    const parsed = configSchema.safeParse({
      execution: testExecution,
      feishu: { userOpenId: 'owner' },
      projects: [{
        id: 'p',
        name: 'P',
        directory: '/tmp',
        repositories: [{
          name: 'example/project',
          criteria: { ignoreCommentPatterns: [pattern] },
        }],
      }],
    });
    assert.equal(parsed.success, false, `Expected configSchema to reject unsafe pattern: ${pattern}`);
  }
});

test('GitHub L1 noise rules hot-reload via ExecutionConfigWatcher and keep last-known-good when invalid ReDoS rule is written', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-gh-filter-reload-'));

  const configPath = join(root, 'config.json');
  const writeCfg = (ignoreAuthors: string[], ignoreCommentPatterns: string[] = []) => writeFile(configPath, JSON.stringify({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'Hot Reload Filter',
      directory: root,
      repositories: [{
        name: 'example/project',
        criteria: {
          states: ['open'],
          taskTypes: ['bug'],
          ignoreAuthors,
          ignoreCommentPatterns,
        },
      }],
    }],
  }));

  await writeCfg([]);
  const config = await loadConfig(configPath);
  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(configPath, config, err => diagnostics.push(err));
  watcher.start();

  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu: new FeishuFake(), codex: new CodexFake() });
  t.after(async () => {
    watcher.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  github.sources = [issue(77, { updatedAt: '2026-11-05T02:00:00Z' })];
  await loop.collect();
  const coordinatorId = loop.store.projects.routing('proj')!.coordinatorTaskId;

  // Hot-reload to block dependabot[bot]
  await writeCfg(['dependabot[bot]'], ['^auto-generated report:']);
  for (let i = 0; i < 100 && config.projects[0]?.repositories[0]?.criteria.ignoreAuthors.length !== 1; i++) {
    await delay(10);
  }
  assert.deepEqual(config.projects[0]?.repositories[0]?.criteria.ignoreAuthors, ['dependabot[bot]']);

  github.sourceComments.push(
    {
      id: 'c-dep-1',
      sourceId: 'issue-77',
      url: 'https://github.com/example/project/issues/77#issuecomment-1',
      author: 'Dependabot[bot]',
      body: 'Bumps package.',
      createdAt: '2026-11-05T02:02:00Z',
      updatedAt: '2026-11-05T02:02:00Z',
    },
    {
      id: 'c-report-1',
      sourceId: 'issue-77',
      url: 'https://github.com/example/project/issues/77#issuecomment-2',
      author: 'ci-user',
      body: 'Auto-generated report: all green',
      createdAt: '2026-11-05T02:03:00Z',
      updatedAt: '2026-11-05T02:03:00Z',
    },
  );
  await loop.collect();

  const commentInputs = () => loop.store.mailbox.inputs(coordinatorId)
    .filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_comment');
  assert.equal(commentInputs().length, 0);
  assert.equal(loop.githubNoiseFilterStats().totalFiltered, 2);

  // Write an unsafe ReDoS pattern -> must be rejected while preserving LKG rules
  await writeCfg(['dependabot[bot]'], ['(a+)+$']);
  for (let i = 0; i < 100 && diagnostics.length === 0; i++) {
    await delay(10);
  }
  assert.ok(diagnostics.length >= 1);
  assert.deepEqual(config.projects[0]?.repositories[0]?.criteria.ignoreAuthors, ['dependabot[bot]']);
  assert.deepEqual(config.projects[0]?.repositories[0]?.criteria.ignoreCommentPatterns, ['^auto-generated report:']);

  // Still filters dependabot[bot] using LKG
  github.sourceComments.push({
    id: 'c-dep-2',
    sourceId: 'issue-77',
    url: 'https://github.com/example/project/issues/77#issuecomment-3',
    author: 'dependabot[bot]',
    body: 'Another bump',
    createdAt: '2026-11-05T02:04:00Z',
    updatedAt: '2026-11-05T02:04:00Z',
  });
  await loop.collect();
  assert.equal(commentInputs().length, 0);
  assert.equal(loop.githubNoiseFilterStats().totalFiltered, 3);
});
