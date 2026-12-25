import { testExecution } from './test-config.js';
import { dispatchWorker, tickWithCoordinator, workerCalls, workerGroupCount, instructWorker } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema, type Config } from '../src/config.js';
import { criteriaSchema, matchSource, type IncomingMessage, type Task } from '../src/domain.js';
import { GroupManager } from '../src/control/group-manager.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { type LegacyReport, CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';

const execute = promisify(execFile);
const review: LegacyReport = { status: 'awaiting_review', summary: 'Fix ready', question: null, prUrl: 'https://github.com/example/project/pull/90', validation: ['Regression passed'], limitations: ['Hardware check pending'] };

async function git(path: string, ...args: string[]): Promise<string> {
  return (await execute('git', ['-C', path, ...args])).stdout.trim();
}

async function fixture(t: TestContext, options: { secondProject?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-service-'));
  const repository = join(root, 'repository');
  await mkdir(repository);
  await git(repository, 'init', '-b', 'main');
  await git(repository, 'config', 'user.name', 'Service Test');
  await git(repository, 'config', 'user.email', 'test@example.invalid');
  await writeFile(join(repository, 'tracked.txt'), 'original commit\n');
  await git(repository, 'add', 'tracked.txt');
  await git(repository, 'commit', '-m', 'Fixture');
  const secondRepo = join(root, 'second');
  if (options.secondProject) await mkdir(secondRepo, { recursive: true });
  await writeFile(join(root, 'SKILL.md'), '# poteto-mode\nFollow the user confirmation requirement.\n');
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    projects: [
      {
        id: 'example', name: 'Example', directory: repository,
        repositories: [{ name: 'example/project', criteria: { assigneesAny: ['developer'] } }],
      },
      ...(options.secondProject ? [{
        id: 'other', name: 'Other', directory: secondRepo,
        repositories: [],
      }] : []),
    ],
    engineering: { skillPath: join(root, 'SKILL.md') },
    feishu: { userOpenId: 'ou_owner' }, pollIntervalMs: 3_600_000, executionPollMs: 3_600_000,
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const ports = { github, feishu, codex };
  let loop = new ControlPlaneRuntime(config, ports);
  t.after(async () => { await loop.close(); await rm(root, { recursive: true, force: true }); });
  return {
    root, repository, config, github, feishu, codex,
    get loop() { return loop; },
    project(projectId = 'example') { const state = loop.store.projects.project(projectId); assert.ok(state); return state; },
    coordinator(projectId = 'example'): Task {
      return loop.store.actors.task(this.project(projectId).coordinatorTaskId);
    },
    coordinatorSteers(projectId = 'example') {
      const tid = this.coordinator(projectId).threadId;
      return codex.steers.filter(call => call.threadId === tid && !call.deliveryId?.startsWith('project:'));
    },
    workers() { return loop.tasks().filter(task => loop.store.projects.membership(task.id)?.role === 'worker'); },
    async restart(nextConfig: Config = config) {
      await loop.close();
      loop = new ControlPlaneRuntime(nextConfig, ports);
      await loop.recover();
    },
    task(number = 1): Task {
      const state = this.project();
      const targetIssue = state.issues.find(item => item.number === number);
      const member = targetIssue ? state.members.find(m => m.role === 'worker' && m.issueId === targetIssue.id) : state.members.find(m => m.role === 'worker');
      assert.ok(member, `Worker for issue ${number} exists`);
      return loop.store.actors.task(member.taskId);
    },
    async launch(numbers = [1]) {
      github.sources = numbers.map(number => issue(number));
      await loop.collect();
      await loop.tick();
      const state = this.project();
      for (const number of numbers) {
        const target = state.issues.find(item => item.number === number);
        await dispatchWorker(loop, `Investigate issue #${number}: ${target?.body ?? ''}`, {
          requestId: `launch-issue-${number}`,
          issueId: target?.id,
        });
      }
      await tickWithCoordinator(loop);
    },
    coordinatorMessage(id: string, text: string, changes: Partial<IncomingMessage> = {}, projectId = 'example'): IncomingMessage {
      const coord = this.coordinator(projectId);
      assert.ok(coord.chatId);
      return { id, chatId: coord.chatId, senderId: 'ou_owner', text, attachments: [], createdAt: Date.now(), chatType: 'group', ...changes };
    },
    async sendDirectWorker(number: number, idempotencyKey: string, text: string) {
      const target = this.task(number);
      const result = await loop.workbench.sendWorkerMessage({
        taskId: target.id,
        idempotencyKey,
        text,
        mirrorToFeishu: false,
        interruptCurrentTurn: false,
      });
      await loop.lanes.drain();
      await loop.tick();
      return result;
    },
  };
}

function thread(task: Task): string { assert.ok(task.threadId); return task.threadId; }

test('collection classifies backlog, records skip reasons, deduplicates, and does not spawn workers', async t => {
  const f = await fixture(t);
  const repository = f.config.projects[0]!.repositories[0]!;
  repository.criteria.labelsAll = ['required'];
  repository.criteria.labelsAny = ['triage', 'urgent'];
  repository.criteria.labelsNone = ['blocked'];
  const labels = ['required', 'triage'];
  f.github.sources = [
    issue(1, { labels }), issue(2, { nativeType: null, labels: [...labels, 'bug'] }),
    issue(3, { nativeType: 'Feature', labels: [...labels, 'enhancement'] }),
    issue(4, { labels: [...labels, 'enhancement'] }), issue(5, { nativeType: null, labels }),
    issue(6, { nativeType: 'Unmapped', labels }), issue(7, { isPullRequest: true, labels }),
    issue(8, { assignees: ['someone-else'], labels }), issue(9, { labels: ['triage'] }),
    issue(10, { labels: ['required'] }), issue(11, { labels: [...labels, 'blocked'] }),
    issue(12, { state: 'closed', labels }), issue(1, { labels }),
  ];
  await Promise.all([f.loop.collect(), f.loop.collect()]);
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 2]);
  const reasons = new Map(f.loop.store.projects.sources().map(record => [record.source.number, record.reason]));
  assert.deepEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12].map(number => reasons.get(number)),
    ['type_not_enabled', 'conflicting_type', 'unclassified', 'unmapped_native_type', 'pull_request', 'assignee', 'labels_all', 'labels_any', 'labels_none', 'state']);
  assert.equal(workerGroupCount(f.loop, f.feishu), 0);
  assert.equal(workerCalls(f.loop, f.codex).created.length, 0);
  const coordInputs = f.loop.store.mailbox.inputs(f.project().coordinatorTaskId).filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue');
  assert.equal(coordInputs.length, 2);
});

test('open issue collection can omit type, assignee and label restrictions', async t => {
  const f = await fixture(t);
  const repository = f.config.projects[0]!.repositories[0]!;
  repository.criteria = criteriaSchema.parse({ states: ['open'], taskTypes: null });
  f.github.sources = [
    issue(1), issue(2, { nativeType: 'Feature', labels: ['enhancement'], assignees: ['other'] }),
    issue(3, { nativeType: null, labels: [], assignees: [] }),
    issue(4, { nativeType: 'Refactor', labels: [] }),
    issue(5, { nativeType: 'Bug', labels: ['enhancement'] }),
    issue(6, { nativeType: null, labels: ['bug', 'enhancement'] }),
    issue(7, { state: 'closed' }), issue(8, { isPullRequest: true }),
    issue(9, { repository: 'example/unconfigured' }),
  ];
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 2, 3, 4, 5, 6]);
  const reasons = new Map(f.loop.store.projects.sources().map(record => [record.source.number, record.reason]));
  assert.ok([1, 2, 3, 4, 5, 6].every(number => reasons.get(number) === 'project:example'));
  assert.deepEqual([reasons.get(7), reasons.get(8)], ['state', 'pull_request']);
  assert.equal(reasons.has(9), false);
  await f.loop.collect();
  assert.equal(f.loop.store.mailbox.inputs(f.project().coordinatorTaskId).filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue').length, 6);
});

test('unrestricted issue types preserve configured assignee and label filters', () => {
  const criteria = criteriaSchema.parse({ taskTypes: null, assigneesAny: ['developer'],
    labelsAll: ['required'], labelsAny: ['triage'], labelsNone: ['blocked'] });
  const source = issue(1, { nativeType: null, labels: ['required', 'triage'] });
  assert.equal(matchSource(source, criteria).matches, true);
  assert.equal(matchSource({ ...source, assignees: [] }, criteria).reason, 'assignee');
  assert.equal(matchSource({ ...source, labels: ['triage'] }, criteria).reason, 'labels_all');
  assert.equal(matchSource({ ...source, labels: ['required'] }, criteria).reason, 'labels_any');
  assert.equal(matchSource({ ...source, labels: [...source.labels, 'blocked'] }, criteria).reason, 'labels_none');
});

test('partial collection survives retry without interpreting unread sources as closed', async t => {
  const f = await fixture(t);
  f.github.sources = [issue(1), issue(2), issue(1), issue(3)];
  f.github.listFailureAfter = 1;
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1]);
  f.github.listFailureAfter = null;
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 2, 3]);
  await dispatchWorker(f.loop, 'Work issue 1', { requestId: 'partial-1', issueId: f.project().issues[0]!.id });
  f.github.listFailureAfter = 1;
  f.github.getError = new Error('GitHub offline');
  await f.loop.collect();
  assert.ok(f.workers().every(task => task.status === 'running'));
  assert.equal(workerCalls(f.loop, f.codex).interrupts.length, 0);
});

test('configured Feature collection preserves scope and classification', async t => {
  const f = await fixture(t);
  const repository = f.config.projects[0]!.repositories[0]!;
  repository.criteria.taskTypes = ['feature'];
  repository.criteria.nativeTypes = { Request: 'feature' };
  repository.criteria.typeLabels = { idea: 'feature', defect: 'bug' };
  repository.criteria.labelsAll = ['required'];
  repository.criteria.labelsAny = ['triage', 'urgent'];
  repository.criteria.labelsNone = ['blocked'];
  const labels = ['required', 'triage'];
  const feature = (number: number, changes: Partial<ReturnType<typeof issue>> = {}) =>
    issue(number, { nativeType: 'Request', labels, ...changes });
  f.github.sources = [
    feature(1), feature(2, { nativeType: null, labels: [...labels, 'idea'] }),
    feature(3, { nativeType: 'Feature' }), feature(4, { labels: [...labels, 'defect'] }),
    feature(5, { nativeType: null, labels: [...labels, 'idea', 'defect'] }),
    feature(6, { nativeType: null }), feature(7, { nativeType: null, labels: [...labels, 'defect'] }),
    feature(8, { assignees: ['other'] }), feature(9, { labels: ['triage'] }),
    feature(10, { labels: ['required'] }), feature(11, { labels: [...labels, 'blocked'] }),
    feature(12, { state: 'closed' }), feature(13, { isPullRequest: true }),
    feature(14, { repository: 'example/unconfigured' }),
  ];
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 2]);
  assert.equal(workerGroupCount(f.loop, f.feishu), 0);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 0);
  const reasons = new Map(f.loop.store.projects.sources().map(record => [record.source.number, record.reason]));
  assert.deepEqual(Array.from({ length: 11 }, (_, index) => reasons.get(index + 3)), [
    'unmapped_native_type', 'conflicting_type', 'conflicting_type',
    'unclassified', 'type_not_enabled', 'assignee', 'labels_all', 'labels_any', 'labels_none', 'state', 'pull_request',
  ]);
  assert.equal(reasons.has(14), false);
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 2]);
  f.github.sources.push(feature(15));
  await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 2, 15]);
});

test('dispatched Workers execute with the Worker role prompt and coordinator delegation', async t => {
  const f = await fixture(t);
  f.config.projects[0]!.repositories[0]!.criteria.taskTypes = ['bug', 'feature'];
  await f.launch([1, 2]);
  const role = await readFile(new URL('../prompts/worker.md', import.meta.url), 'utf8');
  const calls = workerCalls(f.loop, f.codex);
  assert.equal(calls.created.length, 2);
  for (const created of calls.created) {
    assert.ok(created.instructions.startsWith(role));
    assert.ok(created.instructions.includes('Delegation from your project coordinator:'));
    assert.equal(created.model, 'test-worker');
    assert.equal(created.reasoningEffort, 'xhigh');
  }
  assert.ok(calls.starts.some(turn => JSON.stringify(turn.input).includes('Reproduction 1')));
  assert.ok(calls.starts.some(turn => JSON.stringify(turn.input).includes('Reproduction 2')));
});

test('retained Worker roles preserve native project tools and configured skill paths without legacy bridges', async t => {
  const f = await fixture(t); await f.launch();
  const task = f.task(); f.loop.store.actors.saveTask(task);
  const resumedInstructions: string[] = [];
  const inspect = f.codex.inspect.bind(f.codex);
  f.codex.inspect = async (threadId, instructions?: string) => {
    if (threadId === task.threadId && instructions !== undefined) resumedInstructions.push(instructions);
    return inspect(threadId);
  };
  await f.restart();
  const role = await readFile(new URL('../prompts/worker.md', import.meta.url), 'utf8');
  assert.ok(resumedInstructions.length > 0);
  for (const instructions of resumedInstructions) {
    assert.ok(instructions.startsWith(role));
    assert.ok(instructions.includes('Repositories: example/project.'));
    assert.ok(instructions.includes(JSON.stringify(f.config.engineering!.skillPath)));
    assert.ok(!instructions.includes('project-client'));
    assert.ok(!instructions.includes('workspace-client'));
    assert.ok(!instructions.includes('ensure_workspace'));
  }
});

test('new criteria scope collection without stopping existing workers after repository removal', async t => {
  const f = await fixture(t); await f.launch(); const original = f.task();
  const changed = structuredClone(f.config); changed.projects[0]!.repositories[0]!.criteria.assigneesAny = ['other'];
  await f.restart(changed); f.github.sources.push(issue(2), issue(3, { assignees: ['other'] })); await f.loop.collect();
  assert.deepEqual(f.project().issues.map(item => item.number), [1, 3]);
  changed.projects[0]!.repositories = []; await f.restart(changed);
  f.github.sources[0] = issue(1, { assignees: [], state: 'closed' });
  await f.loop.collect(); await tickWithCoordinator(f.loop);
  assert.equal(f.task().status, 'running'); assert.equal(workerCalls(f.loop, f.codex).interrupts.length, 0);
  assert.equal(f.task().threadId, original.threadId); assert.equal(f.task().chatId, null);
  assert.ok(f.codex.steers.some(input => JSON.stringify(input.input).includes('closed')));
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 0);
});

test('plain results wait across restart and coordinator messages wake the original conversation once', async t => {
  const f = await fixture(t); await f.launch(); const original = f.task();
  f.codex.complete(thread(original), 'A complete answer with no delivery gate.'); await tickWithCoordinator(f.loop);
  await f.restart(); await tickWithCoordinator(f.loop);
  assert.equal(f.task().status, 'idle'); assert.equal(workerCalls(f.loop, f.codex).starts.length, 1);
  assert.equal(f.loop.store.actors.lastFinalSummary(original.id), 'A complete answer with no delivery gate.');
  assert.equal(f.feishu.sent.some(message => message.text === 'A complete answer with no delivery gate.'), false);
  f.github.sources = [issue(1, { body: 'Correction while waiting' })];
  await f.loop.collect(); await tickWithCoordinator(f.loop); await f.loop.collect(); await tickWithCoordinator(f.loop);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 1);
  await instructWorker(f.loop, original.id, 'forward-correction', 'Correction while waiting');
  await instructWorker(f.loop, original.id, 'forward-correction', 'Correction while waiting');
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 2); assert.equal(workerCalls(f.loop, f.codex).starts[1]?.threadId, original.threadId);
});

test('running source edits and closure reach coordinator while coordinator steers original worker turn without pausing', async t => {
  const f = await fixture(t); await f.launch(); const original = f.task();
  f.github.sources = [issue(1, { body: 'New detail' })];
  await f.loop.collect(); await tickWithCoordinator(f.loop); await f.loop.collect(); await tickWithCoordinator(f.loop);
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 0);
  await instructWorker(f.loop, original.id, 'forward-detail', 'New detail');
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 1);
  f.github.sources = [issue(1, { state: 'closed', body: 'New detail' })];
  await f.loop.collect(); await tickWithCoordinator(f.loop);
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 1);
  await instructWorker(f.loop, original.id, 'forward-closure', 'The Issue was closed. Check actual delivery.');
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 2); assert.equal(f.task().status, 'running');
  assert.equal(workerCalls(f.loop, f.codex).interrupts.length, 0); assert.equal(f.task().threadId, original.threadId);
});

test('native question receives ordinary answer while approval requires bound action', async t => {
  const f = await fixture(t, { secondProject: true }); await f.launch([1]);
  const first = f.coordinator('example');
  const second = f.coordinator('other');
  const snapshot = f.codex.snapshot(thread(first)); assert.ok(snapshot.turnId);
  const common = { threadId: thread(first), turnId: snapshot.turnId, payload: {}, isBlocking: true, connectionEpoch: 'epoch' };
  snapshot.requests = [
    { ...common, id: 'question', kind: 'question', prompt: 'Which version?', method: 'item/tool/requestUserInput' },
    { ...common, id: 'approval', kind: 'approval', prompt: 'Allow?', method: 'item/commandExecution/requestApproval' },
  ];
  await tickWithCoordinator(f.loop); assert.equal(f.feishu.approvals.length, 1);
  await f.loop.receive(f.coordinatorMessage('answer', 'version 3'));
  assert.equal(f.codex.replies.filter(call => call.request.threadId === thread(first))[0]?.text, 'version 3');
  await f.loop.receive(f.coordinatorMessage('ordinary-approval', '/approve approval accept'));
  assert.equal(f.codex.approvals.length, 0);
  assert.equal(f.coordinatorSteers().at(-1)?.deliveryId, 'ordinary-approval');
  const action = { id: 'action', taskId: first.id, threadId: thread(first), turnId: snapshot.turnId, requestId: 'approval', decision: 'reject' as const, chatId: first.chatId!, senderId: 'ou_owner', epoch: 'epoch' };
  await assert.rejects(f.loop.approve({ ...action, chatId: second.chatId! }), /expired/);
  await assert.rejects(f.loop.approve({ ...action, epoch: 'old' }), /expired/);
  await assert.rejects(f.loop.approve({ ...action, senderId: 'other' }), /authorized/);
  await assert.rejects(f.loop.approve({ ...action, taskId: second.id }), /expired/);
  await assert.rejects(f.loop.approve({ ...action, threadId: 'other-thread' }), /expired/);
  await assert.rejects(f.loop.approve({ ...action, turnId: 'other-turn' }), /expired/);
  await assert.rejects(f.loop.approve({ ...action, requestId: 'other-request' }), /expired/);
  assert.deepEqual(f.loop.store.outbox.approvals(first.id), []);
  await f.loop.approve(action);
  await f.loop.control(first.id, 'status');
  assert.deepEqual(f.codex.approvals.map(input => input.decision), ['reject']);
  await assert.rejects(f.loop.approve(action), /received|expired/);
});

test('sender and event deduplication includes offline history replay after restart', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.receive(f.coordinatorMessage('bot', 'feedback loop', { senderId: 'bot' }));
  await f.loop.receive(f.coordinatorMessage('stranger', 'untrusted chat', { chatId: 'unknown-chat' }));
  const message = f.coordinatorMessage('message-1', 'one instruction');
  await Promise.all([f.loop.receive(message), f.loop.receive(message)]);
  assert.equal(f.coordinatorSteers().length, 1);
  f.feishu.offline = [message, f.coordinatorMessage('offline', 'offline instruction')];
  await f.restart();
  await f.loop.receive(message);
  assert.deepEqual(f.coordinatorSteers().map(input => input.deliveryId), ['message-1', 'offline']);
  assert.equal(workerGroupCount(f.loop, f.feishu), 0);
  assert.equal(f.feishu.groups.size, 1);
});

test('screenshots and same-name logs reach Codex as unchanged, readable task-local files', async t => {
  const f = await fixture(t);
  await f.launch();
  const image = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 1]);
  const firstLog = Buffer.from('first log\r\n用户输入\r\n' + 'long record\n'.repeat(10_000));
  const secondLog = Buffer.from('second log\n');
  f.feishu.resources.set('image-key', image);
  f.feishu.resources.set('log-1', firstLog);
  f.feishu.resources.set('log-2', secondLog);
  const message = f.coordinatorMessage('evidence', 'Reproduced with these files', { attachments: [
    { key: 'image-key', name: 'capture.png', kind: 'image' },
    { key: 'log-1', name: 'session.log', kind: 'file' },
    { key: 'log-2', name: 'session.log', kind: 'file' },
  ] });
  await f.loop.receive(message);
  const input = f.coordinatorSteers().at(-1)?.input;
  assert.ok(input);
  assert.deepEqual(input[0], { kind: 'text', text: message.text });
  assert.ok(input.every(item => item.kind === 'text'));
  const imageInput = input.find(item => item.kind === 'text' && item.text.startsWith('Image attachment as data: '));
  assert.ok(imageInput && imageInput.kind === 'text');
  const imageReference = z.object({ path: z.string() }).parse(JSON.parse(imageInput.text.slice('Image attachment as data: '.length).split('\n')[0] ?? ''));
  assert.deepEqual(await readFile(imageReference.path), image);
  const logPaths = input.filter(item => item.kind === 'text').flatMap(item => {
    if (item.text.startsWith('Image attachment as data: ')) return [];
    const match = /完整原文件位于 ("(?:[^"\\]|\\.)*")/.exec(item.text);
    if (!match?.[1]) return [];
    const path: unknown = JSON.parse(match[1]);
    assert.ok(typeof path === 'string');
    return [path];
  });
  assert.equal(logPaths.length, 2);
  const [firstPath, secondPath] = logPaths;
  assert.ok(firstPath && secondPath);
  assert.notEqual(firstPath, secondPath);
  assert.deepEqual(await readFile(firstPath), firstLog);
  assert.deepEqual(await readFile(secondPath), secondLog);
  await f.restart();
  await f.loop.receive(message);
  assert.equal(f.feishu.downloads.length, 3);
  assert.equal(f.coordinatorSteers().filter(input => input.deliveryId === message.id).length, 1);
  assert.deepEqual(await readFile(imageReference.path), image);
});

test('failed attachment retains text while later ordinary messages proceed and retry remains explicit', async t => {
  const f = await fixture(t); await f.launch();
  f.feishu.resources.set('retry-log', Buffer.from('evidence')); f.feishu.downloadFailures.add('retry-log');
  const message = f.coordinatorMessage('failed-evidence', 'text stays with log', { attachments: [{ key: 'retry-log', name: 'error.log', kind: 'file' }] });
  await f.loop.receive(message); assert.equal(f.coordinatorSteers().length, 0);
  await f.loop.receive(f.coordinatorMessage('stop-text', '/pause'));
  assert.equal(f.coordinatorSteers().at(-1)?.deliveryId, 'stop-text'); assert.equal(f.codex.interrupts.length, 0);
  f.feishu.downloadFailures.delete('retry-log'); await f.loop.retryAttachment(f.coordinator().id, message.id);
  assert.equal(f.coordinatorSteers().filter(input => input.deliveryId === message.id).length, 1);
});

test('turn completion racing with steer continues once in the original conversation', async t => {
  const f = await fixture(t);
  await f.launch();
  const original = f.task();
  f.codex.raceOnSteer = true;
  const sent = await f.sendDirectWorker(1, 'racing-message', 'New detail at the boundary');
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 2);
  assert.equal(workerCalls(f.loop, f.codex).starts[1]?.threadId, original.threadId);
  assert.equal(workerCalls(f.loop, f.codex).starts[1]?.deliveryId, sent.inputId);
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 0);
  await tickWithCoordinator(f.loop);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 2);
  assert.equal(f.task().status, 'running');
});

test('lost input acknowledgement reconciles after restart without duplication or blocking newer input', async t => {
  const f = await fixture(t);
  await f.launch();
  f.codex.loseInputAck = true;
  const first = await f.sendDirectWorker(1, 'lost-ack', 'Accepted before timeout');
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 1);
  await f.restart();
  const second = await f.sendDirectWorker(1, 'after-lost-ack', 'Continue after reconciliation');
  assert.deepEqual(workerCalls(f.loop, f.codex).steers.map(input => input.deliveryId), [first.inputId, second.inputId]);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 1);
});

test('one data directory admits only one scheduler and restart reconnects the active executor', async t => {
  const f = await fixture(t);
  await f.launch();
  assert.throws(() => new ControlPlaneRuntime(f.config, { github: f.github, feishu: f.feishu, codex: f.codex }), /进程/);
  await Promise.all([f.loop.tick(), f.loop.tick(), f.loop.collect()]);
  await f.restart();
  assert.equal(workerCalls(f.loop, f.codex).created.length, 1);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 1);
  assert.equal(f.task().status, 'running');
});

test('uncertain coordinator group creation reconciles without failing or duplicating the group or executor', async t => {
  const f = await fixture(t);
  await f.loop.projects.ensure();
  const coordinatorId = f.project().coordinatorTaskId;
  assert.equal(f.coordinator().chatId, null);
  f.feishu.loseGroupAck = true;
  await assert.rejects(new GroupManager(f.loop.store, f.feishu).open(coordinatorId), /acknowledgement/);
  assert.equal(f.feishu.groups.size, 1);
  assert.equal(f.coordinator().chatId, null);
  await f.restart();
  await f.loop.tick();
  assert.equal(f.feishu.groups.size, 1);
  assert.equal(f.coordinator().status, 'running');
  assert.equal(f.coordinator().chatId, f.feishu.groups.get(coordinatorId));
  assert.equal(f.codex.created.length, 1);
});

test('uncertain thread creation is reported and cannot create a second executor on resume', async t => {
  const f = await fixture(t);
  await f.loop.projects.ensure(); await f.loop.tick();
  const coordinator = f.project().coordinatorTaskId;
  f.codex.loseCreateAck = true;
  const created = z.object({ taskId: z.string() }).parse(await f.loop.projectCall(coordinator, {
    tool: 'manage_worker',
    arguments: {
      action: 'dispatch',
      execution: testExecution.worker,
      requestId: 'uncertain-thread',
      title: 'Start worker',
      prompt: 'Start worker',
      newTask: { title: 'Start worker', source: { kind: 'manual' } },
    },
  }));
  await f.loop.lanes.drain();
  await f.loop.tick();
  assert.equal(f.loop.store.actors.task(created.taskId).status, 'failed');
  await f.restart();
  await f.loop.control(created.taskId, 'resume');
  await f.loop.tick();
  assert.equal(workerCalls(f.loop, f.codex).created.length, 1);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 0);
  assert.equal(f.loop.store.actors.task(created.taskId).status, 'failed');
  assert.ok(f.loop.store.outbox.outputs(created.taskId).some(message => message.text.includes('未重复创建')));
});

test('runtime records actual worker output without requiring structured reports', async t => {
  const f = await fixture(t); await f.launch([1, 2]);
  f.codex.complete(thread(f.task(1)), review); f.codex.complete(thread(f.task(2)), null); await tickWithCoordinator(f.loop);
  assert.ok(f.workers().every(task => task.status === 'idle'));
  assert.match(f.loop.store.actors.lastFinalSummary(f.task(1).id) ?? '', /Hardware check pending/);
  assert.equal(f.feishu.sent.some(message => message.text.includes('Hardware check pending')), false);
  await tickWithCoordinator(f.loop); assert.equal(workerCalls(f.loop, f.codex).starts.length, 2);
});

test('history gaps and uncertain outgoing messages are visible without replaying sent messages', async t => {
  const f = await fixture(t);
  f.feishu.loseSendAck = true;
  await f.launch();
  const coordChatId = f.coordinator().chatId!;
  const originalCount = f.feishu.sent.length;
  f.feishu.historyError = new Error('History permission unavailable');
  await f.restart();
  await f.loop.recover();
  assert.equal(f.feishu.sent.filter(message => message.chatId === coordChatId && message.text.includes('项目协调入口已建立')).length, 1);
  assert.ok(f.feishu.sent.length > originalCount);
  const notice = f.feishu.sent.find(message => message.text.includes('飞书历史消息暂时拉取失败'));
  assert.ok(notice);
  assert.match(notice.text, /与代码提交、push 等操作无关/);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 1);
});

test('service start initializes project coordinator and routes live incoming messages through the shared bot', async t => {
  const f = await fixture(t);
  f.github.sources = [issue(1), issue(2)];
  await f.loop.start();
  assert.ok(f.feishu.receiver);
  await f.launch([1, 2]);
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 2);
  assert.ok(f.workers().every(task => task.status === 'running'));
  await f.feishu.receiver(f.coordinatorMessage('live-message', 'Live event'));
  assert.equal(f.coordinatorSteers().at(-1)?.deliveryId, 'live-message');
  assert.equal(workerGroupCount(f.loop, f.feishu), 0);
});

test('unknown input delivery blocks replay and subsequent input until reconciliation', async t => {
  const f = await fixture(t); await f.launch(); f.codex.loseInputAck = true;
  const first = await f.loop.workbench.sendWorkerMessage({
    taskId: f.task().id,
    idempotencyKey: 'unknown',
    text: 'May have arrived',
    mirrorToFeishu: false,
    interruptCurrentTurn: false,
  });
  await f.loop.lanes.drain();
  f.codex.snapshot(thread(f.task())).seenInputIds = [];
  await f.restart();
  await f.sendDirectWorker(1, 'later', '/pause');
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 1); assert.equal(workerCalls(f.loop, f.codex).interrupts.length, 0);
  assert.equal(f.loop.store.mailbox.inputs(f.task().id).find(input => input.id === first.inputId)?.status, 'uncertain');
  await f.loop.control(f.task().id, 'pause'); assert.equal(workerCalls(f.loop, f.codex).interrupts.length, 1);
});

test('ordinary control text never changes runtime state', async t => {
  const f = await fixture(t); await f.launch();
  for (const text of ['/pause', '/resume', '/status', '/answer old answer', '/retry old', 'stop now']) await f.loop.receive(f.coordinatorMessage(text, text));
  assert.equal(f.coordinatorSteers().length, 6); assert.equal(f.codex.interrupts.length, 0); assert.equal(f.coordinator().status, 'running');
});

test('uploaded files of any format reach Codex with original names and readable task-local paths', async t => {
  const f = await fixture(t);
  await f.launch();
  const files = [
    { key: 'rar-key', name: '新建文件夹 (3) (8).rar', bytes: Buffer.from([82, 97, 114, 33, 26, 7, 1, 0, 0, 255]) },
    { key: 'binary-log', name: 'record.log', bytes: Buffer.from([255, 254, 128, 0]) },
    { key: 'bare-key', name: 'README', bytes: Buffer.from('no extension') },
  ];
  for (const file of files) f.feishu.resources.set(file.key, file.bytes);
  const message = f.coordinatorMessage('archive-evidence', '证据都在压缩包里', { attachments: [
    { key: 'image-key', name: 'image', kind: 'image' },
    ...files.map(file => ({ key: file.key, name: file.name, kind: 'file' as const })),
  ] });
  f.feishu.resources.set('image-key', Buffer.from([137, 80, 78, 71]));
  await f.loop.receive(message);
  const input = f.codex.steers.find(item => item.deliveryId === message.id)?.input;
  assert.ok(input, 'message with archive is delivered');
  const references = input.flatMap(item => {
    const match = item.kind === 'text' ? /附件 ("(?:[^"\\]|\\.)*") 的完整原文件位于 ("(?:[^"\\]|\\.)*")/.exec(item.text) : null;
    return match?.[1] && match[2] ? [{ name: z.string().parse(JSON.parse(match[1])), path: z.string().parse(JSON.parse(match[2])) }] : [];
  });
  assert.deepEqual(references.map(reference => reference.name), files.map(file => file.name));
  for (const [index, reference] of references.entries()) assert.deepEqual(await readFile(reference.path), files[index]?.bytes);
  assert.ok(!f.feishu.sent.some(output => output.text.includes('附件准备失败')));
});

for (const resource of [
  { name: 'record.log', bytes: Buffer.from('too large'), maximum: 2 },
  { name: 'record.log', bytes: Buffer.from(''), maximum: 1024 },
]) {
  test(`invalid evidence is reported without forwarding its accompanying text (${resource.name}, ${resource.bytes.length} bytes, limit ${resource.maximum})`, async t => {
    const f = await fixture(t);
    f.config.maxAttachmentBytes = resource.maximum;
    await f.launch();
    f.feishu.resources.set('invalid-evidence', resource.bytes);
    await f.loop.receive(f.coordinatorMessage('invalid-evidence-message', 'Keep this paired with the resource', { attachments: [{ key: 'invalid-evidence', name: resource.name, kind: 'file' }] }));
    assert.equal(f.coordinatorSteers().length, 0);
    assert.ok(f.feishu.sent.some(message => message.text.includes('消息尚未投递')));
    const evidence = join(f.config.dataDir, 'attachments', f.coordinator().id);
    const entries = await readdir(evidence, { recursive: true });
    assert.ok(entries.every(entry => !entry.endsWith('.partial')));
  });
}

test('configured custom Issue types reach project coordinator only when enabled', async t => {
  const f = await fixture(t); const criteria = f.config.projects[0]!.repositories[0]!.criteria;
  criteria.nativeTypes.Refactor = 'refactor'; criteria.typeLabels.refactor = 'refactor';
  f.github.sources = [issue(1, { nativeType: 'Refactor', labels: ['refactor'] })];
  await f.loop.collect(); assert.equal(f.project().issues.length, 0);
  assert.equal(f.loop.store.projects.sources()[0]?.reason, 'type_not_enabled');
  criteria.taskTypes = ['refactor']; await f.loop.collect();
  assert.equal(f.project().issues.length, 1);
  const worker = await dispatchWorker(f.loop, 'Refactor investigation', { requestId: 'refactor-worker', issueId: f.project().issues[0]!.id });
  assert.equal(worker.chatId, null);
  f.codex.complete(thread(worker), 'Refactor investigation answer without PR'); await tickWithCoordinator(f.loop);
  assert.equal(f.loop.store.actors.task(worker.id).status, 'idle');
  assert.equal(f.loop.store.actors.lastFinalSummary(worker.id), 'Refactor investigation answer without PR');
  assert.equal(f.feishu.sent.some(output => output.text === 'Refactor investigation answer without PR'), false);
});
