import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyReloadableConfig, configSchema, loadConfig } from '../src/config.js';
import { PromptAssembler } from '../src/control/prompt-assembler.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { selectWorkerContextRecords } from '../src/domain.js';
import { CodexAppServer } from './helpers/codex.js';
import { tickWithCoordinator } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

async function createRuntimeFixture(
  t: TestContext,
  options: {
    workerPromptContent?: string;
    githubFilter?: { ignoreAuthors?: string[]; ignoreCommentPatterns?: string[] };
    dispatchContext?: Partial<{
      includeIssueDetails: boolean;
      maxIssueComments: number;
      maxIssueBodyChars: number;
      maxCommentChars: number;
      includeUserOverrides: boolean;
      includePredecessorHandoff: boolean;
      workerRecordLimit: number;
      workerPinnedRecordLimit: number;
      recordTextLimit: number;
    }>;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-dispatch-ctx-'));
  const repository = join(root, 'repo');
  await mkdir(repository, { recursive: true });
  let workerPromptPath: string | undefined;
  if (options.workerPromptContent !== undefined) {
    workerPromptPath = join(root, 'worker-overlay.md');
    await writeFile(workerPromptPath, options.workerPromptContent, 'utf8');
  }
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    projects: [{
      id: 'proj',
      name: 'Demo Project',
      directory: repository,
      repositories: [{ name: 'example/project', criteria: { assigneesAny: ['developer'] } }],
      ...(workerPromptPath ? { workerPromptPath } : {}),
      ...(options.githubFilter ? { githubFilter: options.githubFilter } : {}),
      ...(options.dispatchContext ? { dispatchContext: options.dispatchContext } : {}),
    }],
    feishu: { userOpenId: 'ou_owner' },
    pollIntervalMs: 3_600_000,
    executionPollMs: 3_600_000,
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, repository, workerPromptPath, config, github, feishu, codex, loop };
}

test('dispatch auto-attaches primary GitHub issue body, filtered recent comments, and matching user overrides while omitting noise and unrelated overrides', async t => {
  const f = await createRuntimeFixture(t, {
    dispatchContext: {
      maxIssueComments: 2,
    },
  });

  const targetIssue = issue(42, {
    title: 'Spectrum freezes on sample rate switch',
    body: 'Detailed reproduction:\n1. Open 8-channel capture.\n2. Switch 48kHz -> 96kHz.\n3. Canvas freezes.',
    labels: ['bug', 'P0'],
  });
  f.github.sources = [targetIssue];
  f.github.sourceComments = [
    {
      id: 'c-1',
      sourceId: targetIssue.id,
      url: 'https://github.com/example/project/issues/42#issuecomment-1',
      author: 'alice',
      body: 'Older human note that should be omitted by maxIssueComments=2',
      createdAt: '2026-01-01T01:00:00Z',
      updatedAt: '2026-01-01T01:00:00Z',
    },
    {
      id: 'c-2',
      sourceId: targetIssue.id,
      url: 'https://github.com/example/project/issues/42#issuecomment-2',
      author: 'dependabot[bot]',
      body: 'Bot noise should be filtered out',
      createdAt: '2026-01-01T02:00:00Z',
      updatedAt: '2026-01-01T02:00:00Z',
    },
    {
      id: 'c-3',
      sourceId: targetIssue.id,
      url: 'https://github.com/example/project/issues/42#issuecomment-3',
      author: 'bob',
      body: '[ci-noise] automated pipeline ping',
      createdAt: '2026-01-01T03:00:00Z',
      updatedAt: '2026-01-01T03:00:00Z',
    },
    {
      id: 'c-4',
      sourceId: targetIssue.id,
      url: 'https://github.com/example/project/issues/42#issuecomment-4',
      author: 'qa-lead',
      body: 'Reproduced reliably on Ubuntu 22.04 with virtual card.',
      createdAt: '2026-01-01T04:00:00Z',
      updatedAt: '2026-01-01T04:00:00Z',
    },
    {
      id: 'c-5',
      sourceId: targetIssue.id,
      url: 'https://github.com/example/project/issues/42#issuecomment-5',
      author: 'pm-owner',
      body: 'Keep existing FFT window size unchanged during fix.',
      createdAt: '2026-01-01T05:00:00Z',
      updatedAt: '2026-01-01T05:00:00Z',
    },
  ];
  await f.loop.collect();
  // Apply githubFilter after historical comments were already ingested so dispatch-time L1 filtering is exercised directly.
  f.config.projects[0]!.githubFilter = {
    ignoreAuthors: ['dependabot[bot]'],
    ignoreCommentPatterns: ['^\\[ci-noise\\]'],
  };
  const coordinatorId = f.loop.store.projects.project('proj')!.coordinatorTaskId;

  // Record global override, issue-42 override, unrelated issue-99 override, and archived override.
  await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'record',
      requestId: 'rec-ov-global',
      key: 'override:branch-rule',
      text: 'Target branch release/2.5 only.',
      expectedVersion: 0,
      scope: { kind: 'project' },
    },
  });
  await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'record',
      requestId: 'rec-ov-42',
      key: 'override:issue-42',
      text: 'Skip real-device batch wait for #42.',
      expectedVersion: 1,
      scope: { kind: 'project' },
    },
  });
  await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'record',
      requestId: 'rec-ov-99',
      key: 'override:issue-99',
      text: 'Unrelated override for #99 must NOT bleed into #42.',
      expectedVersion: 2,
      scope: { kind: 'project' },
    },
  });
  await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'record',
      requestId: 'rec-ov-arch',
      key: 'directive:old-rule',
      text: 'Retired directive.',
      expectedVersion: 3,
      scope: { kind: 'project' },
      archived: true,
    },
  });

  const dispatched = await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-42',
      source: { kind: 'issue', issueId: targetIssue.id },
      prompt: 'Fix the freeze and add regression tests.',
      execution: testExecution.worker,
    },
  }) as { taskId: string; businessTaskId: string };

  const workerTask = f.loop.store.actors.task(dispatched.taskId);
  const initialInput = f.loop.store.mailbox.inputs(dispatched.taskId)[0];
  assert.ok(initialInput);
  const text = initialInput.message.text;

  // Primary overrides at top
  assert.ok(text.includes('## Active User Overrides'));
  assert.ok(text.includes('override:branch-rule'));
  assert.ok(text.includes('override:issue-42'));
  assert.ok(!text.includes('override:issue-99'));
  assert.ok(!text.includes('directive:old-rule'));

  // Primary issue body & filtered comments
  assert.ok(text.includes('## Primary GitHub Issue (Authoritative Source)'));
  assert.ok(text.includes('Switch 48kHz -> 96kHz'));
  assert.ok(text.includes('Reproduced reliably on Ubuntu 22.04'));
  assert.ok(text.includes('Keep existing FFT window size unchanged'));
  assert.ok(!text.includes('Bot noise should be filtered out'));
  assert.ok(!text.includes('[ci-noise] automated pipeline ping'));
  assert.ok(!text.includes('Older human note that should be omitted'));

  // Persisted dispatchContext manifest
  assert.ok(workerTask.dispatchContext);
  assert.equal(workerTask.accessMode, 'read-write');
  assert.deepEqual(workerTask.dispatchContext.overrideKeys, ['override:branch-rule', 'override:issue-42']);
  assert.deepEqual(workerTask.dispatchContext.issue, {
    id: targetIssue.id,
    repository: 'example/project',
    number: 42,
    bodyIncluded: true,
    bodyTruncated: false,
    commentsIncluded: 2,
    commentsFilteredOut: 2,
    commentsOmitted: 1,
  });

  // Dashboard reader exposes accessMode and dispatchContext cleanly on both cards and business worker rows.
  const reader = new ProjectDashboardReader(f.loop.store, new LiveExecution(f.loop.executionRouter), f.config.dataDir);
  const overview = reader.overview();
  const card = overview.tasks.find(item => item.id === dispatched.taskId);
  assert.equal(card?.accessMode, 'read-write');
  assert.equal(card?.dispatchContext?.issue?.number, 42);
  const bizRow = overview.businessTasks.find(item => item.id === dispatched.businessTaskId)?.workers.find(w => w.id === dispatched.taskId);
  assert.equal(bizRow?.accessMode, 'read-write');
  assert.equal(bizRow?.dispatchContext?.issue?.commentsFilteredOut, 2);
});

test('structured brief derives displayTitle, deduplicates system instructions vs initial mailbox message, and attaches original manual user request', async t => {
  const f = await createRuntimeFixture(t, {
    workerPromptContent: '# Project Worker Rules\nAlways run unit tests before reporting.',
  });
  await f.loop.collect();
  // Apply githubFilter after historical comments were already ingested so dispatch-time L1 filtering is exercised directly.
  f.config.projects[0]!.githubFilter = {
    ignoreAuthors: ['dependabot[bot]'],
    ignoreCommentPatterns: ['^\\[ci-noise\\]'],
  };
  const coordinatorId = f.loop.store.projects.project('proj')!.coordinatorTaskId;

  // Simulate an original user message in coordinator mailbox.
  f.loop.store.mailbox.receive(
    coordinatorId,
    {
      id: 'msg-user-1',
      chatId: 'chat-coord',
      senderId: 'ou_owner',
      text: 'Please keep legacy API responses compatible and audit the pagination edge case.',
      attachments: [],
      createdAt: 1_000,
      chatType: 'group',
    },
    'user',
  );

  const uniqueLongDetail = 'UNIQUE_LONG_PROMPT_MARKER_' + 'X'.repeat(600);
  const dispatched = await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-brief-ro',
      source: { kind: 'input', inputId: 'msg-user-1' },
      accessMode: 'read-only',
      brief: {
        goal: 'Audit pagination edge cases without modifying code',
        acceptanceCriteria: ['List every off-by-one bug', 'Cite exact file locations'],
        boundaries: ['Do not edit repository files', 'Do not open PRs'],
        artifactPaths: ['docs/pagination-spec.md'],
      },
      prompt: `Investigate carefully.\n${uniqueLongDetail}`,
      execution: testExecution.worker,
    },
  }) as { taskId: string };

  const worker = f.loop.store.actors.task(dispatched.taskId);
  assert.equal(worker.source.kind, 'dispatch');
  if (worker.source.kind === 'dispatch') {
    assert.equal(worker.source.title, 'Audit pagination edge cases without modifying code');
  }
  assert.equal(worker.accessMode, 'read-only');
  assert.equal(worker.dispatchContext?.hasStructuredBrief, true);
  assert.equal(worker.dispatchContext?.manualSourceIncluded, true);
  assert.deepEqual(worker.dispatchContext?.artifactPaths, ['docs/pagination-spec.md']);
  assert.equal(worker.dispatchContext?.workerPromptPath, f.workerPromptPath);

  // Initial mailbox message carries structured brief, full prompt, and original user message.
  const initialMsg = f.loop.store.mailbox.inputs(dispatched.taskId)[0]!.message.text;
  assert.ok(initialMsg.includes('## Structured Delegation Brief'));
  assert.ok(initialMsg.includes('Audit pagination edge cases without modifying code'));
  assert.ok(initialMsg.includes('List every off-by-one bug'));
  assert.ok(initialMsg.includes('Do not edit repository files'));
  assert.ok(initialMsg.includes('docs/pagination-spec.md'));
  assert.ok(initialMsg.includes(uniqueLongDetail));
  assert.ok(initialMsg.includes('## Original User Request (Authoritative Source)'));
  assert.ok(initialMsg.includes('Please keep legacy API responses compatible'));

  // Run mailbox setup so thread is created.
  await tickWithCoordinator(f.loop);
  const createdWorker = f.codex.created.find(item => item.taskId === dispatched.taskId);
  assert.ok(createdWorker);
  assert.equal(createdWorker.workspaceAccess, 'read-only');
  assert.ok(createdWorker.instructions.includes('Delegation from your project coordinator:'));
  assert.ok(createdWorker.instructions.includes('Audit pagination edge cases without modifying code'));
  // Long prompt body must NOT be duplicated into system instructions!
  assert.ok(!createdWorker.instructions.includes(uniqueLongDetail));
  // Project worker overlay & read-only guardrail are injected for Worker, NOT Coordinator.
  assert.ok(createdWorker.instructions.includes('Project worker overlay'));
  assert.ok(createdWorker.instructions.includes('Always run unit tests before reporting.'));
  assert.ok(createdWorker.instructions.includes('Access mode: read-only.'));

  const createdCoordinator = f.codex.created.find(item => item.taskId === coordinatorId);
  assert.ok(createdCoordinator);
  assert.ok(!createdCoordinator.instructions.includes('Project worker overlay'));

  // Hot-update workerPromptPath and verify LKG fallback when the file becomes empty/unreadable.
  const assembler = new PromptAssembler(f.config, f.loop.store, f.loop.executionRouter, f.loop.projects, () => {});
  await assembler.prime();
  await writeFile(f.workerPromptPath!, '# Updated Worker Rule\nCheck memory usage too.', 'utf8');
  const updatedInstructions = await assembler.instructions(worker);
  assert.ok(updatedInstructions.includes('Check memory usage too.'));

  await writeFile(f.workerPromptPath!, '   \n', 'utf8');
  const lkgInstructions = await assembler.instructions(worker);
  assert.ok(lkgInstructions.includes('Check memory usage too.'));
});

test('predecessor reassignment assembles rich failure handoff including reason, recovery error, error events, and delivery references', async t => {
  const f = await createRuntimeFixture(t);
  f.github.sources = [issue(7)];
  await f.loop.collect();
  // Apply githubFilter after historical comments were already ingested so dispatch-time L1 filtering is exercised directly.
  f.config.projects[0]!.githubFilter = {
    ignoreAuthors: ['dependabot[bot]'],
    ignoreCommentPatterns: ['^\\[ci-noise\\]'],
  };
  const coordinatorId = f.loop.store.projects.project('proj')!.coordinatorTaskId;
  const targetIssue = f.loop.store.projects.project('proj')!.issues[0]!;

  const first = await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-w1',
      source: { kind: 'issue', issueId: targetIssue.id },
      prompt: 'Attempt initial fix.',
      execution: testExecution.worker,
    },
  }) as { taskId: string; businessTaskId: string };

  // Record failure context on predecessor task.
  const firstTask = f.loop.store.actors.task(first.taskId);
  f.loop.store.actors.saveTask({
    ...firstTask,
    status: 'failed',
    executionStatus: 'failed',
    reason: 'Remote test node disconnected mid-run',
    recovery: {
      ...firstTask.recovery,
      attempts: 2,
      lastError: 'SSH connection reset by peer',
    },
  });
  f.loop.store.actors.recordExecutionEvent(
    first.taskId,
    { backend: 'codex', node: 'local' },
    {
      threadId: 'thr-w1',
      turnId: 'turn-1',
      itemId: 'err-1',
      kind: 'error',
      label: 'Runtime Error',
      text: 'Playwright browser crashed with exit code 137',
      createdAt: Date.now(),
    },
  );
  f.loop.store.actors.recordExecutionEvent(
    first.taskId,
    { backend: 'codex', node: 'local' },
    {
      threadId: 'thr-w1',
      turnId: 'turn-1',
      itemId: 'msg-1',
      kind: 'agent_message',
      label: 'Agent',
      text: 'Root cause isolated in src/fft.ts; partial log saved.',
      createdAt: Date.now() + 1,
    },
  );

  await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'complete_task',
      requestId: 'comp-w1',
      taskId: first.taskId,
      outcome: 'terminated',
      summary: 'First attempt stalled on remote runner; partial diagnosis written.',
      deliveryReferences: ['artifacts/w1-diagnosis.md'],
    },
  });

  const second = await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-w2',
      businessTaskId: first.businessTaskId,
      predecessorTaskId: first.taskId,
      prompt: 'Take over and complete fix cleanly.',
      execution: testExecution.worker,
    },
  }) as { taskId: string };

  const secondTask = f.loop.store.actors.task(second.taskId);
  const initialMsg = f.loop.store.mailbox.inputs(second.taskId)[0]!.message.text;
  assert.ok(initialMsg.includes(`## Predecessor Handoff (${first.taskId})`));
  assert.ok(initialMsg.includes('outcome=terminated'));
  assert.ok(initialMsg.includes('First attempt stalled on remote runner'));
  assert.ok(initialMsg.includes('artifacts/w1-diagnosis.md'));
  assert.ok(initialMsg.includes('Remote test node disconnected mid-run'));
  assert.ok(initialMsg.includes('SSH connection reset by peer'));
  assert.ok(initialMsg.includes('Playwright browser crashed with exit code 137'));
  assert.ok(initialMsg.includes('Root cause isolated in src/fft.ts'));
  assert.ok(initialMsg.includes(firstTask.contextDirectory));

  assert.deepEqual(secondTask.dispatchContext?.predecessor, {
    taskId: first.taskId,
    outcome: 'terminated',
    hasFailureDetails: true,
    deliveryReferenceCount: 1,
  });
});

test('selectWorkerContextRecords and ProjectCommandService.context prioritize issue-relevant records and obey configurable policy limits', async t => {
  const f = await createRuntimeFixture(t, {
    dispatchContext: {
      workerRecordLimit: 4,
      workerPinnedRecordLimit: 1,
      recordTextLimit: 2_500,
    },
  });
  f.github.sources = [issue(88, { title: 'Audio device hotplug crash' })];
  await f.loop.collect();
  // Apply githubFilter after historical comments were already ingested so dispatch-time L1 filtering is exercised directly.
  f.config.projects[0]!.githubFilter = {
    ignoreAuthors: ['dependabot[bot]'],
    ignoreCommentPatterns: ['^\\[ci-noise\\]'],
  };
  const coordinatorId = f.loop.store.projects.project('proj')!.coordinatorTaskId;
  const targetIssue = f.loop.store.projects.project('proj')!.issues[0]!;

  // Add 1 pinned + 6 unpinned records where an older record is directly relevant to #88 / hotplug.
  const entries = [
    { key: 'rule:global', text: 'Global pinned rule ' + 'A'.repeat(2_200), pinned: true },
    { key: 'note:hotplug-88', text: 'Relevant older clue for issue #88 audio hotplug race condition.' },
    { key: 'note:unrelated-1', text: 'Unrelated note 1' },
    { key: 'note:unrelated-2', text: 'Unrelated note 2' },
    { key: 'note:unrelated-3', text: 'Unrelated note 3' },
    { key: 'note:latest-1', text: 'Most recent note 1' },
    { key: 'note:latest-2', text: 'Most recent note 2' },
  ];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    await f.loop.projects.call(coordinatorId, {
      tool: 'project_action',
      arguments: {
        action: 'record',
        requestId: `rec-${i}`,
        key: entry.key,
        text: entry.text,
        expectedVersion: i,
        scope: { kind: 'project' },
        ...(entry.pinned ? { pinned: true } : {}),
      },
    });
  }

  const dispatched = await f.loop.projects.call(coordinatorId, {
    tool: 'project_action',
    arguments: {
      action: 'dispatch',
      requestId: 'disp-88',
      source: { kind: 'issue', issueId: targetIssue.id },
      prompt: 'Fix hotplug crash.',
      execution: testExecution.worker,
    },
  }) as { taskId: string };

  const contextText = f.loop.projects.context(dispatched.taskId);
  // Policy recordTextLimit=2500 preserves the 2219-char pinned rule without truncation!
  assert.ok(contextText.includes('rule:global'));
  assert.ok(contextText.includes('"truncated":false'));
  // Relevant older record for #88 is retained alongside the 2 latest notes, while unrelated middle notes are dropped.
  assert.ok(contextText.includes('note:hotplug-88'));
  assert.ok(contextText.includes('note:latest-1'));
  assert.ok(contextText.includes('note:latest-2'));
  assert.ok(!contextText.includes('note:unrelated-1'));

  // Direct unit check for default backwards-compatible signature.
  const state = f.loop.store.projects.project('proj')!;
  const defaultSelection = selectWorkerContextRecords(state.records);
  assert.equal(defaultSelection.find(r => r.key === 'rule:global')?.truncated, true);
});

test('config loader and applyReloadableConfig validate and hot-reload workerPromptPath and dispatchContext', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-loop-worker-cfg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repoDir = join(dir, 'repo');
  await mkdir(repoDir, { recursive: true });
  const workerPromptA = join(dir, 'worker-a.md');
  const workerPromptB = join(dir, 'worker-b.md');
  await writeFile(workerPromptA, '# Worker A', 'utf8');
  await writeFile(workerPromptB, '# Worker B', 'utf8');

  const configPath = join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify({
    execution: testExecution,
    dataDir: './data',
    projects: [{
      id: 'p1',
      name: 'P1',
      directory: './repo',
      repositories: [],
      workerPromptPath: './worker-a.md',
      dispatchContext: { maxIssueComments: 6, recordTextLimit: 5000 },
    }],
    feishu: { userOpenId: 'ou_owner' },
  }), 'utf8');

  const loaded = await loadConfig(configPath);
  assert.equal(loaded.projects[0]!.workerPromptPath, workerPromptA);
  assert.equal(loaded.projects[0]!.dispatchContext.maxIssueComments, 6);
  assert.equal(loaded.projects[0]!.dispatchContext.recordTextLimit, 5000);

  const next = structuredClone(loaded);
  next.projects[0]!.workerPromptPath = workerPromptB;
  next.projects[0]!.dispatchContext.maxIssueComments = 15;
  const changes = applyReloadableConfig(loaded, next);
  assert.equal(changes.promptChanged, true);
  assert.equal(loaded.projects[0]!.workerPromptPath, workerPromptB);
  assert.equal(loaded.projects[0]!.dispatchContext.maxIssueComments, 15);
});

test('CodexAppServer: workspaceAccess="read-only" enables read-only sandbox while preserving worker project tools', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-codex-ro-worker-'));
  const logFile = join(root, 'rpc.jsonl');
  const scriptFile = join(root, 'mock-codex.cjs');
  await writeFile(scriptFile, String.raw`
const { createInterface } = require('node:readline');
const fs = require('node:fs');
const logFile = process.argv[2];
const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
let seq = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line);
  fs.appendFileSync(logFile, JSON.stringify(message) + '\n');
  if (!message.method) return;
  if (message.method === 'initialize') return send({ id: message.id, result: { userAgent: 'mock' } });
  if (message.method === 'initialized') return;
  if (message.method === 'thread/start') {
    const id = 'thr-' + (++seq);
    return send({ id: message.id, result: { thread: { id, status: { type: 'idle' }, turns: [] } } });
  }
  if (message.method === 'thread/read') {
    return send({ id: message.id, result: { thread: { id: message.params.threadId, status: { type: 'idle' }, turns: [] } } });
  }
  if (message.method === 'turn/start') {
    const turn = { id: 'turn-' + (++seq), status: 'completed', items: [] };
    return send({ id: message.id, result: { turn } });
  }
  send({ id: message.id, result: {} });
});
`, 'utf8');

  const server = new CodexAppServer({
    command: [process.execPath, scriptFile, logFile],
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    requestTimeoutMs: 10_000,
  });
  server.setProjectHandler(async () => ({ ok: true }));
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const roWorkerThread = await server.createThread({
    cwd: root,
    instructions: 'Read-only worker',
    role: 'worker',
    workspaceAccess: 'read-only',
  });
  await server.startTurn({
    threadId: roWorkerThread,
    deliveryId: 'd-ro-worker',
    input: [{ kind: 'text', text: 'Audit repo' }],
  });

  const sideReadOnlyThread = await server.createThread({
    cwd: root,
    instructions: 'Side /btw read-only thread',
    role: 'worker',
    readOnly: true,
  });
  assert.ok(sideReadOnlyThread);

  const lines = (await readFile(logFile, 'utf8')).trim().split(/\r?\n/u).map(line => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
  const threadStarts = lines.filter(entry => entry.method === 'thread/start');
  assert.equal(threadStarts.length, 2);

  // First thread: workspaceAccess="read-only" -> sandbox="read-only", dynamicTools RETAINED!
  const workerStart = threadStarts[0]!.params!;
  assert.equal(workerStart.sandbox, 'read-only');
  assert.ok(Array.isArray(workerStart.dynamicTools) && workerStart.dynamicTools.length > 0);
  const toolNames = (workerStart.dynamicTools as Array<{ name: string }>).map(tool => tool.name);
  assert.ok(toolNames.includes('project_action'));
  assert.ok(toolNames.includes('send_agent_message'));

  // Turn start for workspaceAccess="read-only" enforces readOnly sandboxPolicy.
  const turnStart = lines.find(entry => entry.method === 'turn/start')!.params!;
  assert.deepEqual(turnStart.sandboxPolicy, { type: 'readOnly' });

  // Second thread: side-thread readOnly=true -> sandbox="read-only" AND dynamicTools cleared.
  const sideStart = threadStarts[1]!.params!;
  assert.equal(sideStart.sandbox, 'read-only');
  assert.deepEqual(sideStart.dynamicTools, []);
});
