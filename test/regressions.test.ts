import { testExecution } from './test-config.js';
import { dispatchWorker, tickWithCoordinator, workerCalls } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { configSchema } from '../src/config.js';
import { RejectedInputError, type IncomingMessage } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { type LegacyReport, CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';

const execute = promisify(execFile);
const waiting: LegacyReport = {
  status: 'waiting_user', summary: 'Reproduction confirmed', question: 'May I fix it?',
  prUrl: null, validation: ['Reproduced'], limitations: [],
};

function gate() {
  let resolve = () => {};
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(t: TestContext, options: { secondProject?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-regression-'));
  const repository = join(root, 'repository');
  await mkdir(repository);
  for (const args of [
    ['init', '-b', 'main'], ['config', 'user.name', 'Regression Test'],
    ['config', 'user.email', 'test@example.invalid'],
  ]) await execute('git', ['-C', repository, ...args]);
  await writeFile(join(repository, 'tracked.txt'), 'fixture\n');
  await execute('git', ['-C', repository, 'add', 'tracked.txt']);
  await execute('git', ['-C', repository, 'commit', '-m', 'Fixture']);
  const secondRepo = join(root, 'second');
  if (options.secondProject) await mkdir(secondRepo, { recursive: true });
  await writeFile(join(root, 'SKILL.md'), '# poteto-mode\nFollow the task prompt.\n');
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: join(root, 'data'),
    projects: [
      {
        id: 'example', name: 'Example', directory: repository,
        repositories: [{ name: 'example/project', criteria: { assigneesAny: ['developer'] } }],
      },
      ...(options.secondProject ? [{
        id: 'second', name: 'Second', directory: secondRepo,
        repositories: [],
      }] : []),
    ],
    engineering: { skillPath: join(root, 'SKILL.md') },
    feishu: { userOpenId: 'ou_owner' }, pollIntervalMs: 3_600_000, executionPollMs: 3_600_000,
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  let closed = false;
  async function close() { closed = true; await loop.close(); }
  t.after(async () => {
    try { if (!closed) await close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  function task() {
    const current = loop.tasks().find(candidate => loop.store.projects.membership(candidate.id)?.role === 'worker');
    assert.ok(current);
    return current;
  }
  function thread() { const id = task().threadId; assert.ok(id); return id; }
  function coordinator(projectId = 'example') {
    const project = loop.store.projects.project(projectId);
    assert.ok(project);
    return loop.store.actors.task(project.coordinatorTaskId);
  }
  function coordinatorThread(projectId = 'example') {
    const id = coordinator(projectId).threadId;
    assert.ok(id);
    return id;
  }
  function coordinatorSteers(projectId = 'example') {
    const tid = coordinatorThread(projectId);
    return codex.steers.filter(call => call.threadId === tid && !call.deliveryId?.startsWith('project:'));
  }
  return {
    loop, config, github, feishu, codex, task, thread, coordinator, coordinatorThread, coordinatorSteers, close,
    async launch() {
      github.sources = [issue(1)];
      await loop.collect();
      await loop.tick();
      const firstIssue = loop.store.projects.project('example')?.issues[0];
      await dispatchWorker(loop, 'Investigate issue #1', { requestId: 'launch-worker', issueId: firstIssue?.id });
    },
    coordinatorMessage(id: string, text: string, projectId = 'example'): IncomingMessage {
      const chatId = coordinator(projectId).chatId;
      assert.ok(chatId);
      return { id, chatId, senderId: 'ou_owner', text, attachments: [], createdAt: Date.now(), chatType: 'group' };
    },
    async sendDirectWorker(idempotencyKey: string, text: string) {
      const result = await loop.workbench.sendWorkerMessage({
        taskId: task().id,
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

test('a rejected native answer leaves the question answerable and does not block later feedback', async t => {
  const f = await fixture(t);
  await f.launch();
  const snapshot = f.codex.snapshot(f.coordinatorThread());
  assert.ok(snapshot.turnId);
  snapshot.requests = [{
    id: 'question-1', threadId: f.coordinatorThread(), turnId: snapshot.turnId, kind: 'question', isBlocking: true, connectionEpoch: 'epoch',
    prompt: 'Provide both device and version', method: 'item/tool/requestUserInput',
    payload: { questions: [{ id: 'device' }, { id: 'version' }] },
  }];
  const reply = f.codex.reply.bind(f.codex);
  f.codex.reply = async input => {
    if (input.text === 'incomplete') throw new RejectedInputError('Both answer fields are required');
    await reply(input);
  };
  await tickWithCoordinator(f.loop);
  await f.loop.receive(f.coordinatorMessage('bad-answer', 'incomplete'));
  const coordReplies = () => f.codex.replies.filter(call => call.request.threadId === f.coordinatorThread());
  assert.equal(coordReplies().length, 0);
  assert.equal(f.coordinator().status, 'running');
  assert.equal(snapshot.requests.length, 1);
  assert.ok(f.feishu.sent.some(message => message.text.includes('Both answer fields are required')));

  const answer = '{"device":"C5010","version":"3"}';
  await f.loop.receive(f.coordinatorMessage('correct-answer', answer));
  await f.loop.receive(f.coordinatorMessage('follow-up', 'The original reproduction also includes this log.'));
  assert.deepEqual(coordReplies().map(input => [input.request.id, input.text]), [['question-1', answer]]);
  assert.deepEqual(f.coordinatorSteers().map(input => input.deliveryId), ['follow-up']);
  assert.equal(f.coordinator().status, 'running');
  assert.equal(f.codex.starts.filter(call => call.threadId === f.coordinatorThread()).length, 1);
});

test('a source update queued before completion cannot answer the completed worker turn on behalf of the user', async t => {
  const f = await fixture(t);
  await f.launch();
  f.github.sources = [issue(1, { body: 'Additional reproduction details' })];
  await f.loop.collect();
  f.codex.complete(f.thread(), waiting);
  await tickWithCoordinator(f.loop);
  await tickWithCoordinator(f.loop);

  assert.equal(f.task().status, 'idle');
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 1);
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 0);
  assert.equal(workerCalls(f.loop, f.codex).replies.length, 0);
  const sent = await f.sendDirectWorker('explicit-answer', 'Confirmed, proceed with the fix.');
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 2);
  assert.equal(workerCalls(f.loop, f.codex).starts.at(-1)?.deliveryId, sent.inputId);
});

test('a user message racing with turn completion starts once without manufacturing a duplicate steer', async t => {
  const f = await fixture(t);
  await f.launch();
  f.github.sources = [issue(1, { body: 'Evidence arrived just as the agent finished' })];
  await f.loop.collect();
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 0);
  f.codex.raceOnSteer = true;
  await f.sendDirectWorker('owner-race', 'Use the additional evidence.');
  await tickWithCoordinator(f.loop);

  assert.equal(f.task().status, 'running');
  assert.equal(workerCalls(f.loop, f.codex).starts.length, 2);
  assert.equal(workerCalls(f.loop, f.codex).steers.length, 0);
  assert.equal(workerCalls(f.loop, f.codex).replies.length, 0);
});

test('empty history polls and outage notices do not inspect a settled execution', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const snapshot = f.codex.snapshot(f.coordinatorThread());
  snapshot.status = 'completed';
  await tickWithCoordinator(f.loop);
  assert.equal(f.coordinator().executionStatus, 'completed');
  let inspections = 0;
  const inspect = f.codex.inspect.bind(f.codex);
  f.codex.inspect = async (...args) => { if (args[0] === f.coordinatorThread()) inspections++; return inspect(...args); };
  await f.loop.collect();
  f.feishu.historyError = new Error('history unavailable');
  await f.loop.collect();
  await f.loop.collect();
  f.feishu.historyError = null;
  await f.loop.collect();
  assert.equal(inspections, 0);
  assert.ok(f.feishu.sent.some(message => message.chatId === f.coordinator().chatId && message.text.includes('飞书历史消息暂时拉取失败')));
  assert.ok(f.feishu.sent.some(message => message.chatId === f.coordinator().chatId && message.text.includes('飞书历史消息已恢复拉取')));
  f.feishu.offline = [f.coordinatorMessage('fresh-history-input', 'Continue with this new input.')];
  await f.loop.collect();
  assert.ok(inspections > 0);
  assert.equal(f.loop.store.mailbox.input(f.coordinator().id, 'fresh-history-input')?.status, 'delivered');
});

test('periodic collection recovers history-only messages after a connection gap without restarting', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const message = f.coordinatorMessage('connection-gap', 'Feedback sent while the connection was unavailable.');
  f.feishu.offline = [message];
  f.feishu.historyError = new Error('Temporary history failure');
  await f.loop.collect();
  assert.equal(f.coordinatorSteers().length, 0);

  f.feishu.historyError = null;
  await f.loop.collect();
  await tickWithCoordinator(f.loop);
  await f.loop.collect();
  assert.ok(f.feishu.receiver);
  await f.feishu.receiver(message);
  assert.deepEqual(f.coordinatorSteers().map(input => input.deliveryId), ['connection-gap']);
  assert.equal(f.codex.starts.filter(call => call.threadId === f.coordinatorThread()).length, 1);
  assert.equal(f.coordinator().status, 'running');
});

test('Feishu reconnect requests one coalesced backfill while the runtime is ready', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const before = f.feishu.historyCalls;
  const message = f.coordinatorMessage('reconnect-history', 'Recovered after reconnect.');
  f.feishu.offline = [message];
  assert.ok(f.feishu.reconnect);
  f.feishu.reconnect?.({ state: 'reconnected', attempt: 1 });
  f.feishu.reconnect?.({ state: 'reconnected', attempt: 2 });
  await setTimeout(10);
  assert.equal(f.feishu.historyCalls, before + 1);
  assert.equal(f.loop.store.mailbox.inputs(f.coordinator().id).some(input => input.id === message.id), true);
});

test('slow Feishu history fetch does not block a live owner message', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const entered = gate();
  const release = gate();
  const history = f.feishu.history.bind(f.feishu);
  f.feishu.history = async input => { entered.resolve(); await release.promise; return history(input); };
  const collecting = f.loop.collect();
  await entered.promise;
  const message = f.coordinatorMessage('live-during-history', 'Live owner input.');
  await f.loop.receive(message);
  assert.equal(f.coordinatorSteers().at(-1)?.deliveryId, message.id);
  release.resolve();
  await collecting;
});

test('history failure notices are delayed, coalesced, and clear with one recovery notice', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  f.feishu.historyError = new Error('first private failure');
  await f.loop.collect();
  assert.equal(f.feishu.sent.filter(message => message.text.includes('飞书历史消息暂时拉取失败')).length, 0);
  await f.loop.collect();
  const outageNotices = f.feishu.sent.filter(message => message.text.includes('飞书历史消息暂时拉取失败'));
  assert.equal(outageNotices.length, 1);
  assert.match(outageNotices[0]?.text ?? '', /与代码提交、push 等操作无关/);
  assert.doesNotMatch(outageNotices[0]?.text ?? '', /first private failure/);
  f.feishu.historyError = null;
  await f.loop.collect();
  await f.loop.collect();
  assert.equal(f.feishu.sent.filter(message => message.text.includes('飞书历史消息已恢复拉取')).length, 1);
  assert.equal(f.loop.store.actors.backfillState(f.coordinator().id, 0).failure, null);
});

test('a single history failure that recovers on the next poll stays out of the project group', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const chatId = f.coordinator().chatId;
  assert.ok(chatId);
  const sentForCoord = () => f.feishu.sent.filter(message => message.chatId === chatId);
  const before = sentForCoord().length;
  f.feishu.historyError = new Error('Request failed with status code 500');
  await f.loop.collect();
  f.feishu.historyError = null;
  await f.loop.collect();
  await f.loop.tick();
  assert.deepEqual(sentForCoord().slice(before).map(message => message.text), []);
  assert.ok(f.loop.store.diagnostics().some(row => row.scope === `history:${f.coordinator().id}` && row.message === 'Request failed with status code 500'));
});

test('persistent history failures send one plain notice, then a recovery notice without skipping or repeating messages', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const missed = f.coordinatorMessage('missed-during-outage', 'Feedback sent while history was failing.');
  f.feishu.offline = [missed];
  for (const error of ['Request failed with status code 500', 'timeout of 30000ms exceeded', 'write EPIPE', 'Request failed with status code 500']) {
    f.feishu.historyError = new Error(error);
    await f.loop.collect();
    await f.loop.tick();
  }
  const chatId = f.coordinator().chatId;
  assert.ok(chatId);
  const sentForCoord = () => f.feishu.sent.filter(message => message.chatId === chatId);
  const firstNotice = sentForCoord().findIndex(message => message.text.includes('飞书历史消息暂时拉取失败'));
  assert.ok(firstNotice >= 0);
  const outage = sentForCoord().slice(firstNotice).map(message => message.text);
  assert.equal(outage.length, 1, 'one notice per outage, whatever the raw errors');
  assert.equal(outage[0], [
    '飞书历史消息暂时拉取失败，正在自动重试。',
    '这一步只用于补收可能漏掉的群消息，与代码提交、push 等操作无关，不影响已回复的结果。',
    '目前没有确认丢失消息。如果你最近发的消息没有回应，可能是还没收到，恢复后会自动补上处理，不用重发。恢复后会在本群告知。',
  ].join('\n'));
  assert.doesNotMatch(outage[0]!, /status code|timeout|EPIPE|缺口/);
  assert.equal(f.coordinatorSteers().length, 0);
  const raw = f.loop.store.diagnostics().filter(row => row.scope === `history:${f.coordinator().id}`).map(row => row.message);
  assert.ok(raw.includes('Request failed with status code 500') && raw.includes('write EPIPE'), 'raw errors remain for maintainers');

  f.feishu.historyError = null;
  await f.loop.collect();
  await f.loop.tick();
  const recovery = sentForCoord().slice(-1).map(message => message.text);
  assert.deepEqual(recovery, ['飞书历史消息已恢复拉取，补收到 1 条之前没收到的消息，会按顺序处理。']);
  assert.deepEqual(f.coordinatorSteers().map(input => input.deliveryId), ['missed-during-outage']);

  assert.ok(f.feishu.receiver);
  await f.feishu.receiver(missed);
  await f.loop.collect();
  await f.loop.tick();
  assert.deepEqual(f.coordinatorSteers().map(input => input.deliveryId), ['missed-during-outage'], 'live replay and later backfill do not repeat the message');
  assert.equal(sentForCoord().filter(message => message.text.includes('飞书历史消息')).length, 2);

  f.feishu.historyError = new Error('timeout of 30000ms exceeded');
  await f.loop.collect();
  await f.loop.collect();
  f.feishu.historyError = null;
  await f.loop.collect();
  assert.deepEqual(sentForCoord().slice(-2).map(message => message.text.split('\n')[0]),
    ['飞书历史消息暂时拉取失败，正在自动重试。', '飞书历史消息已恢复拉取，核对后没有漏收的消息。'], 'a later outage is announced again');
});

test('a history outage spanning a restart is announced once and its recovery is announced after restart', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const chatId = f.coordinator().chatId;
  assert.ok(chatId);
  const sentForCoord = () => f.feishu.sent.filter(message => message.chatId === chatId);
  const before = sentForCoord().length;
  f.feishu.historyError = new Error('Request failed with status code 500');
  await f.loop.collect();
  await f.loop.collect();
  await f.close();
  const restarted = new ControlPlaneRuntime(f.config, { github: f.github, feishu: f.feishu, codex: f.codex });
  t.after(() => restarted.close());
  await restarted.recover();
  assert.equal(sentForCoord().length, before + 1, 'restart during the same outage does not repeat the notice');
  f.feishu.historyError = null;
  await restarted.start();
  await restarted.collect();
  assert.equal(sentForCoord().at(-1)?.text, '飞书历史消息已恢复拉取，核对后没有漏收的消息。');
  assert.equal(sentForCoord().length, before + 2);
});

test('history episodes keep distinct notice identities when failures share a timestamp', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const chatId = f.coordinator().chatId;
  assert.ok(chatId);
  const sentForCoord = () => f.feishu.sent.filter(message => message.chatId === chatId);
  const before = sentForCoord().length;
  const now = Date.now();
  const originalNow = Date.now;
  Date.now = () => now;
  t.after(() => { Date.now = originalNow; });
  for (let episode = 0; episode < 2; episode++) {
    f.feishu.historyError = new Error(`history episode ${episode}`);
    await f.loop.collect();
    await f.loop.collect();
    f.feishu.historyError = null;
    await f.loop.collect();
  }
  const historyMessages = sentForCoord().slice(before).filter(message => message.text.startsWith('飞书历史消息'));
  assert.deepEqual(historyMessages.map(message => message.text.split('\n')[0]), [
    '飞书历史消息暂时拉取失败，正在自动重试。',
    '飞书历史消息已恢复拉取，核对后没有漏收的消息。',
    '飞书历史消息暂时拉取失败，正在自动重试。',
    '飞书历史消息已恢复拉取，核对后没有漏收的消息。',
  ]);
});

test('a cursor write failure preserves history messages for the recovery count', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  const chatId = f.coordinator().chatId;
  assert.ok(chatId);
  const sentForCoord = () => f.feishu.sent.filter(message => message.chatId === chatId);
  const before = sentForCoord().length;
  f.feishu.historyError = new Error('history unavailable');
  await f.loop.collect();
  await f.loop.collect();
  f.feishu.historyError = null;
  const missed = f.coordinatorMessage('cursor-write-message', 'Recovered after cursor persistence failed.');
  f.feishu.offline = [missed];
  const recordSuccess = f.loop.store.actors.recordBackfillSuccess.bind(f.loop.store.actors);
  let failCursor = true;
  f.loop.store.actors.recordBackfillSuccess = (actorId, cursorMs) => {
    if (failCursor && actorId === f.coordinator().id) { failCursor = false; throw new Error('database is locked'); }
    recordSuccess(actorId, cursorMs);
  };
  await f.loop.collect();
  await f.loop.collect();
  await f.loop.tick();
  const recovery = sentForCoord().slice(before).filter(message => message.text.startsWith('飞书历史消息已恢复拉取'));
  assert.deepEqual(recovery.map(message => message.text), ['飞书历史消息已恢复拉取，补收到 1 条之前没收到的消息，会按顺序处理。']);
  assert.deepEqual(f.coordinatorSteers().map(input => input.deliveryId).filter(id => id === missed.id), [missed.id]);
  assert.equal(f.loop.store.actors.backfillState(f.coordinator().id, 0).failure, null);
});

test('live and history delivery of the same message steer the task once in either order', async t => {
  const f = await fixture(t);
  await f.launch();
  await f.loop.start();
  assert.ok(f.feishu.receiver);
  const liveFirst = f.coordinatorMessage('live-first', 'Live delivery wins.');
  f.feishu.offline = [liveFirst];
  await f.feishu.receiver(liveFirst);
  await f.loop.collect();
  await f.loop.tick();
  const historyFirst = f.coordinatorMessage('history-first', 'History delivery wins.');
  f.feishu.offline = [historyFirst];
  await f.loop.collect();
  await f.loop.tick();
  await f.feishu.receiver(historyFirst);
  await f.loop.tick();
  const steers = f.coordinatorSteers().map(input => input.deliveryId);
  assert.equal(steers.filter(id => id === liveFirst.id).length, 1);
  assert.equal(steers.filter(id => id === historyFirst.id).length, 1);
});

test('history failure episodes stay isolated per project group', async t => {
  const f = await fixture(t, { secondProject: true });
  await f.launch();
  await f.loop.start();
  const isolated = f.coordinator('example');
  const healthy = f.coordinator('second');
  assert.ok(isolated.chatId && healthy.chatId);
  const history = f.feishu.history.bind(f.feishu);
  let failIsolated = true;
  f.feishu.history = async input => {
    if (failIsolated && input.chatId === isolated.chatId) throw new Error('isolated history outage');
    return history(input);
  };
  const messages = (chatId: string) => f.feishu.sent.filter(message => message.chatId === chatId && message.text.startsWith('飞书历史消息'));
  await f.loop.collect();
  await f.loop.collect();
  assert.equal(messages(isolated.chatId).length, 1);
  assert.equal(messages(healthy.chatId).length, 0);
  failIsolated = false;
  await f.loop.collect();
  assert.equal(messages(isolated.chatId).length, 2);
  assert.equal(messages(healthy.chatId).length, 0);
});

test('messages received during startup persist until recovery verifies the task', async t => {
  const f = await fixture(t);
  await f.launch();
  const entered = gate();
  const release = gate();
  f.feishu.start = async receiver => {
    f.feishu.receiver = receiver;
    entered.resolve();
    await release.promise;
  };
  const starting = f.loop.start();
  try {
    await entered.promise;
    assert.ok(f.feishu.receiver);
    await f.feishu.receiver(f.coordinatorMessage('during-startup', 'Feedback received before recovery.'));
    assert.equal(f.loop.store.mailbox.inputs(f.coordinator().id).find(input => input.id === 'during-startup')?.status, 'pending');
    assert.equal(f.coordinatorSteers().length, 0);
    f.github.sources = [issue(1, { state: 'closed' })];
  } finally {
    release.resolve();
    await starting;
  }
  assert.equal(f.coordinator().status, 'running');
  assert.equal(f.coordinatorSteers().filter(input => input.deliveryId === 'during-startup').length, 1);
  assert.equal(f.loop.store.mailbox.inputs(f.coordinator().id).find(input => input.id === 'during-startup')?.status, 'delivered');
});

test('overlapping starts open only one message receiver and launch coordinator once', async t => {
  const f = await fixture(t);
  f.github.sources = [issue(1)];
  const entered = gate();
  const release = gate();
  let starts = 0;
  f.feishu.start = async receiver => {
    starts++;
    f.feishu.receiver = receiver;
    entered.resolve();
    await release.promise;
  };
  const first = f.loop.start();
  await entered.promise;
  const second = f.loop.start();
  release.resolve();
  await Promise.all([first, second]);
  await f.loop.tick();
  assert.equal(starts, 1);
  assert.equal(f.codex.created.length, 1);
  assert.equal(f.codex.starts.length, 1);
});

test('repeated close safely releases the same service resources once', async t => {
  const f = await fixture(t);
  let feishuCloses = 0;
  let codexCloses = 0;
  f.feishu.close = async () => { feishuCloses++; f.feishu.receiver = null; };
  f.codex.close = async () => { codexCloses++; };
  await f.loop.start();
  await Promise.all([f.close(), f.close()]);
  await f.loop.close();
  assert.equal(feishuCloses, 1);
  assert.equal(codexCloses, 1);
});

test('close during startup waits for initialization before releasing the database and transports', async t => {
  const f = await fixture(t);
  const entered = gate();
  const release = gate();
  f.feishu.start = async receiver => {
    entered.resolve();
    await release.promise;
    f.feishu.receiver = receiver;
  };
  const starting = f.loop.start();
  await entered.promise;
  const closing = f.close();
  release.resolve();
  await Promise.all([starting, closing]);
  assert.equal(f.feishu.receiver, null);
  assert.equal(f.codex.created.length, 0);
});

for (const previous of ['running', 'waiting_user', 'paused'] as const) {
  test(`restart with an authoritatively interrupted turn preserves ${previous} policy`, async t => {
    const f = await fixture(t);
    await f.launch();
    const threadId = f.thread();
    if (previous === 'waiting_user') {
      const snapshot = f.codex.snapshot(threadId);
      assert.ok(snapshot.turnId);
      snapshot.requests = [{ id: 'old-request', threadId, turnId: snapshot.turnId, kind: 'question', isBlocking: true, connectionEpoch: 'epoch', prompt: 'Need input', method: 'item/tool/requestUserInput', payload: {} }];
      await tickWithCoordinator(f.loop);
    }
    if (previous === 'paused') await f.loop.control(f.task().id, 'pause');
    const taskId = f.task().id;
    await f.close();
    const remote = structuredClone(f.codex.snapshot(threadId));
    remote.status = 'interrupted'; remote.requests = []; remote.error = null;
    const replacement = new CodexFake();
    replacement.threads.set(threadId, remote);
    const restored = new ControlPlaneRuntime(f.config, { github: f.github, feishu: f.feishu, codex: replacement });
    try {
      await restored.recover();
      const restoredWorker = restored.store.actors.task(taskId);
      assert.equal(restoredWorker.threadId, threadId);
      if (previous === 'running') { await setTimeout(f.config.recovery.retryDelayMs + 5); await restored.tick(); }
      assert.equal(restored.store.actors.task(taskId).status, previous === 'waiting_user' ? 'idle' : previous);
      assert.equal(workerCalls(restored, replacement).created.length, 0);
      assert.equal(workerCalls(restored, replacement).starts.length, previous === 'running' ? 1 : 0);
      await restored.recover();
      assert.equal(workerCalls(restored, replacement).starts.length, previous === 'running' ? 1 : 0);
    } finally { await restored.close(); }
  });
}

test('collection persists matching issues directly into the project ledger and coordinator mailbox', async t => {
  const f = await fixture(t);
  f.github.sources = [issue(1), issue(2), issue(3)];
  await f.loop.collect();
  const project = f.loop.store.projects.project('example');
  assert.ok(project);
  assert.equal(project.issues.length, 3);
  assert.equal(f.loop.store.mailbox.inputs(project.coordinatorTaskId).filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue').length, 3);
  await f.loop.collect();
  assert.equal(f.loop.store.projects.project('example')?.issues.length, 3);
  assert.equal(f.loop.store.mailbox.inputs(project.coordinatorTaskId).filter(item => item.provenance.kind === 'agent' && item.provenance.category === 'github_issue').length, 3);
});

for (const checkpoint of ['sequence', 'timestamp'] as const) test(`failed task sweeps ignore old pending owner input (${checkpoint}) while retaining delivery and recovery`, async t => {
  const f = await fixture(t);
  await f.launch();
  f.config.recovery.maxAttempts = 0;
  f.codex.snapshot(f.coordinatorThread()).status = 'failed';
  await tickWithCoordinator(f.loop);
  assert.equal(f.coordinator().status, 'failed');
  const coordId = f.coordinator().id;
  const stale = { ...f.coordinatorMessage('old-owner-input', 'Old request already attempted.'), createdAt: 0 };
  f.loop.store.mailbox.receive(coordId, stale);
  const failed = f.coordinator();
  failed.recovery.lastUserInputSeq = checkpoint === 'sequence' ? f.loop.store.mailbox.input(coordId, stale.id)!.seq : null;
  f.loop.store.actors.saveTask(failed);
  let inboxReads = 0;
  const inputs = f.loop.store.mailbox.inputs.bind(f.loop.store.mailbox);
  f.loop.store.mailbox.inputs = (id, filter) => { if (id === coordId && !filter) inboxReads++; return inputs(id, filter); };
  for (let i = 0; i < 3; i++) await f.loop.tick();
  assert.equal(inboxReads, 0);
  const outputId = f.loop.store.outbox.enqueue(coordId, 'Failure details ready for the owner.', 'failed-output');
  await f.loop.tick();
  assert.equal(f.loop.store.outbox.outputs(coordId).find(output => output.id === outputId)?.status, 'sent');
  assert.equal(f.coordinator().status, 'failed');
  const message = { ...f.coordinatorMessage('retry-failed-task', 'Continue with the corrected input.'), createdAt: f.coordinator().updatedAt + 1 };
  f.loop.store.mailbox.receive(coordId, message);
  await f.loop.tick();
  assert.equal(f.coordinator().status, 'running');
  assert.equal(f.loop.store.mailbox.input(coordId, message.id)?.status, 'delivered');
});

test('delivery ignores sent and dropped historical replies while sending new output', async t => {
  const f = await fixture(t); await f.launch();
  const coordId = f.coordinator().id;
  for (const status of ['sent', 'dropped'] as const) {
    const outputId = f.loop.store.outbox.enqueue(coordId, `Historical ${status}`, status);
    f.loop.store.outbox.markOutput(outputId, status);
  }
  const outputId = f.loop.store.outbox.enqueue(coordId, 'Current output', 'new-output');
  await f.loop.tick();
  assert.equal(f.loop.store.outbox.outputs(coordId).find(output => output.id === outputId)?.status, 'sent');
});
