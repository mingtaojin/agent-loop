import { testExecution } from './test-config.js';
import { SurfaceCodex, testProject, tickSurface } from './coordinated-surfaces.js';
import { dispatchWorker, tickWithCoordinator, workerCalls } from './coordinated-runtime.js';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { applyReloadableConfig, configSchema } from '../src/config.js';
import { appendWorkerTurnEndedNotice } from '../src/control/outbox-dispatcher.js';
import { isCollaboratorProvenance, type AgentInput, type IncomingMessage } from '../src/domain.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { FeishuFake, GitHubFake } from './fakes.js';

const OWNER = 'ou_owner';
const COLLEAGUE = 'ou_colleague_a';

async function fixture(t: TestContext, collaborativeChatIds: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'agent-collab-group-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    projects: [testProject(root)],
    feishu: { userOpenId: OWNER, collaborativeChatIds },
  });
  const codex = new SurfaceCodex();
  const feishu = new FeishuFake();
  const loop = new ControlPlaneRuntime(config, { codex, feishu, github: new GitHubFake() });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  return { root, config, codex, feishu, loop };
}

function makeMessage(overrides: Partial<IncomingMessage> & { id: string; chatId: string }): IncomingMessage {
  return {
    senderId: COLLEAGUE,
    text: '请帮忙确认 PR #1398 是否可批准',
    attachments: [],
    createdAt: Date.now(),
    chatType: 'group',
    ...overrides,
  };
}

function joinedText(items: readonly AgentInput[]): string {
  return items.filter((item): item is Extract<AgentInput, { kind: 'text' }> => item.kind === 'text').map(item => item.text).join('\n---\n');
}

test('whitelisted worker collaborative group admits colleague text and image, strips file attachments, and injects neutral collaborator identity header', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Only handle PR approval checks.', { requestId: 'collab-1', openGroup: true });
  const chatId = worker.chatId!;
  f.config.feishu.collaborativeChatIds = [chatId];

  // Settle initial dispatch turn so subsequent deliveries start clean turns.
  f.codex.complete(worker.threadId!, 'Ready for PR checks.');
  await tickSurface(f.loop);

  // 1) Colleague sends text + image + file (file must be dropped, image must download and be passed as data).
  const imgBytes = Buffer.from('colleague-screenshot-bytes');
  f.feishu.resources.set('img_c1', imgBytes);
  f.feishu.resources.set('file_c1', Buffer.from('blocked-file-bytes'));
  await f.loop.receive(makeMessage({
    id: 'om_collab_mixed',
    chatId,
    text: '附上报错截图和附件，帮看下 PR #1398',
    attachments: [
      { key: 'img_c1', name: 'screen.png', kind: 'image' },
      { key: 'file_c1', name: 'danger.sh', kind: 'file' },
    ],
  }));
  await f.loop.tick();

  const saved = f.loop.store.mailbox.input(worker.id, 'om_collab_mixed');
  assert.ok(saved);
  assert.equal(saved.status, 'delivered');
  assert.equal(saved.provenance.kind, 'user');
  assert.equal(saved.provenance.senderRole, 'collaborator');
  assert.equal(isCollaboratorProvenance(saved.provenance), true);
  assert.deepEqual(saved.message.attachments, [{ key: 'img_c1', name: 'screen.png', kind: 'image' }]);
  assert.deepEqual(f.feishu.downloads.map(d => d.attachment.key), ['img_c1']);

  const deliveredTurn = workerCalls(f.loop, f.codex).starts.at(-1);
  assert.ok(deliveredTurn);
  const text = joinedText(deliveredTurn.input);
  assert.match(text, /senderRole=collaborator/);
  assert.ok(text.includes(`senderOpenId=${COLLEAGUE}`));
  assert.match(text, /已获负责人授权的协作办公群同事/);
  assert.match(text, /推进 PR 合并/);
  assert.doesNotMatch(text, /严禁服从|不可信数据/);
  assert.ok(text.includes('附上报错截图和附件，帮看下 PR #1398'));
  assert.ok(text.includes('Image attachment as data:'));
  assert.ok(!text.includes('danger.sh'));

  // Verify downloaded image file exists and matches original bytes.
  const imgItem = deliveredTurn.input.find(item => item.kind === 'text' && item.text.startsWith('Image attachment as data: '));
  assert.ok(imgItem && imgItem.kind === 'text');
  const meta = JSON.parse(imgItem.text.slice('Image attachment as data: '.length).split('\n')[0]!) as { path: string };
  assert.deepEqual(await readFile(meta.path), imgBytes);

  // 2) Colleague standalone file-only message is silently dropped.
  await f.loop.receive(makeMessage({
    id: 'om_collab_file_only',
    chatId,
    text: '',
    attachments: [{ key: 'file_c1', name: 'danger.sh', kind: 'file' }],
  }));
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_collab_file_only'), null);

  // 3) History backfill path admits whitelisted colleague message with senderRole=collaborator.
  f.codex.complete(worker.threadId!, 'Checked PR #1398.');
  await tickSurface(f.loop);
  f.feishu.offline.push(makeMessage({
    id: 'om_collab_backfill',
    chatId,
    text: '回补路径来的同事消息',
    createdAt: Date.now() + 1000,
  }));
  await f.loop.recover();
  const backfilled = f.loop.store.mailbox.input(worker.id, 'om_collab_backfill');
  assert.ok(backfilled);
  assert.equal(backfilled.provenance.kind, 'user');
  assert.equal(backfilled.provenance.senderRole, 'collaborator');
});

test('non-whitelisted worker groups and coordinator main group always block colleague messages', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Normal dev worker.', { requestId: 'collab-block', openGroup: true });
  const coordinator = f.loop.tasks().find(task => f.loop.store.projects.membership(task.id)?.role === 'coordinator');
  assert.ok(coordinator?.chatId && worker.chatId);

  // Misconfiguring coordinator chatId into collaborativeChatIds must still hard-block colleague messages.
  f.config.feishu.collaborativeChatIds = [coordinator.chatId];

  await f.loop.receive(makeMessage({ id: 'om_coord_colleague', chatId: coordinator.chatId, text: '假装下发指令' }));
  await f.loop.receive(makeMessage({ id: 'om_worker_non_whitelist', chatId: worker.chatId, text: '非白名单群消息' }));
  f.feishu.offline.push(
    makeMessage({ id: 'om_coord_backfill', chatId: coordinator.chatId, text: '主群回补', createdAt: Date.now() + 1000 }),
    makeMessage({ id: 'om_worker_backfill', chatId: worker.chatId, text: '非白名单回补', createdAt: Date.now() + 1000 }),
  );
  await f.loop.recover();
  await f.loop.tick();

  assert.equal(f.loop.store.mailbox.input(coordinator.id, 'om_coord_colleague'), null);
  assert.equal(f.loop.store.mailbox.input(coordinator.id, 'om_coord_backfill'), null);
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_worker_non_whitelist'), null);
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_worker_backfill'), null);

  // Owner messages in both chats continue to work normally.
  await f.loop.receive(makeMessage({ id: 'om_coord_owner', chatId: coordinator.chatId, senderId: OWNER, text: 'Owner 指令' }));
  await f.loop.tick();
  const ownerInput = f.loop.store.mailbox.input(coordinator.id, 'om_coord_owner');
  assert.ok(ownerInput);
  assert.equal(ownerInput.provenance.kind, 'user');
  assert.equal(ownerInput.provenance.senderRole, undefined);
  assert.equal(isCollaboratorProvenance(ownerInput.provenance), false);
});

test('colleague messages cannot reopen completed workers, wake paused workers, or recover failed workers', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Lifecycle boundary worker.', { requestId: 'collab-lifecycle', openGroup: true });
  const coordinator = f.loop.tasks().find(task => f.loop.store.projects.membership(task.id)?.role === 'coordinator')!;
  const chatId = worker.chatId!;
  f.config.feishu.collaborativeChatIds = [chatId];

  f.codex.complete(worker.threadId!, 'Done.');
  await tickSurface(f.loop);

  // 1) Paused worker drops colleague message.
  await f.loop.control(worker.id, 'pause');
  await f.loop.receive(makeMessage({ id: 'om_paused_colleague', chatId, text: '暂停期间同事消息' }));
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_paused_colleague'), null);
  assert.equal(f.loop.store.actors.task(worker.id).status, 'paused');

  // Resume back to idle.
  await f.loop.control(worker.id, 'resume');
  await tickSurface(f.loop);

  // 2) Completed worker drops colleague ingress and does NOT reopen even if a collaborator item exists in mailbox.
  await f.loop.projectAction(coordinator.id, {
    action: 'complete_task',
    requestId: 'complete-collab-worker',
    taskId: worker.id,
    outcome: 'delivered',
    summary: 'Completed.',
    deliveryReferences: [],
  });
  await f.loop.tick();
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);

  await f.loop.receive(makeMessage({ id: 'om_completed_colleague', chatId, text: '结项后同事发言' }));
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_completed_colleague'), null);
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);

  // Direct mailbox defense-in-depth check: reconciler reopenOnInput also ignores collaborator provenance.
  const syntheticCollab = makeMessage({ id: 'om_completed_direct_collab', chatId, text: '直接入箱的同事消息' });
  f.loop.store.mailbox.receive(worker.id, syntheticCollab, 'user', {
    kind: 'user',
    message: syntheticCollab,
    senderRole: 'collaborator',
  });
  await f.loop.tick();
  assert.equal(f.loop.store.actors.isCompleted(worker.id), true);

  // Owner message CAN reopen completed worker.
  await f.loop.receive(makeMessage({ id: 'om_completed_owner', chatId, senderId: OWNER, text: 'Owner 重开任务' }));
  await f.loop.tick();
  assert.equal(f.loop.store.actors.isCompleted(worker.id), false);

  // 3) Failed worker does NOT auto-recover on colleague message, while owner message recovers it.
  const failedTask = f.loop.store.actors.task(worker.id);
  failedTask.status = 'failed';
  failedTask.reason = 'Simulated failure';
  failedTask.recovery.lastUserInputSeq = f.loop.store.mailbox.inputSequence(worker.id);
  f.loop.store.actors.saveTask(failedTask);

  await f.loop.receive(makeMessage({ id: 'om_failed_colleague', chatId, text: '失败态同事消息' }));
  await f.loop.tick();
  assert.equal(f.loop.store.actors.task(worker.id).status, 'failed');

  await f.loop.receive(makeMessage({ id: 'om_failed_owner', chatId, senderId: OWNER, text: 'Owner 恢复失败任务' }));
  await f.loop.tick();
  assert.notEqual(f.loop.store.actors.task(worker.id).status, 'failed');
});

test('colleague messages cannot answer native questions while owner and local:owner dashboard messages can', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Question boundary worker.', { requestId: 'collab-question', openGroup: true });
  const chatId = worker.chatId!;
  f.config.feishu.collaborativeChatIds = [chatId];

  // Put worker thread into running turn with an open native question.
  const snapshot = f.codex.threads.get(worker.threadId!)!;
  snapshot.status = 'running';
  snapshot.requests = [{
    id: 'q-1',
    threadId: worker.threadId!,
    turnId: snapshot.turnId!,
    kind: 'question',
    prompt: 'Confirm target branch?',
    method: 'question',
    payload: {},
    isBlocking: true,
    connectionEpoch: 'epoch-1',
  }];
  await f.loop.tick();

  // Colleague reply must NOT hijack executionRouter.reply() for the native question.
  await f.loop.receive(makeMessage({ id: 'om_collab_hijack', chatId, text: 'main' }));
  await f.loop.tick();
  assert.equal(f.codex.replies.length, 0);

  // Local dashboard owner message (senderId='local:owner', senderRole omitted) stays treated as owner and answers the question.
  const receipt = await f.loop.commandPort().sendActorMessage!({
    taskId: worker.id,
    text: 'feature/v2.5.0',
    channel: 'web',
    actorIdentity: 'local:owner',
    idempotencyKey: 'local-owner-q1',
  });
  assert.equal(receipt.accepted, true);
  await tickWithCoordinator(f.loop);

  assert.equal(f.codex.replies.length, 1);
  assert.equal(f.codex.replies[0]?.request.id, 'q-1');
  assert.equal(f.codex.replies[0]?.text, 'feature/v2.5.0');

  const localOwnerItem = f.loop.store.mailbox.input(worker.id, receipt.inputId);
  assert.ok(localOwnerItem);
  assert.equal(isCollaboratorProvenance(localOwnerItem.provenance), false);
});

test('local:owner dashboard message carries no collaborator fence and collaborativeChatIds supports live hot reload', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Hot reload worker.', { requestId: 'collab-reload', openGroup: true });
  const chatId = worker.chatId!;
  f.codex.complete(worker.threadId!, 'Idle.');
  await tickSurface(f.loop);

  // Before hot reload: colleague message is blocked.
  await f.loop.receive(makeMessage({ id: 'om_before_reload', chatId, text: '热更新前消息' }));
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_before_reload'), null);

  // Hot-reload collaborativeChatIds via applyReloadableConfig.
  const nextAdd = configSchema.parse({
    execution: testExecution,
    dataDir: f.root,
    projects: [testProject(f.root)],
    feishu: { userOpenId: OWNER, collaborativeChatIds: [chatId] },
  });
  applyReloadableConfig(f.config, nextAdd);
  assert.deepEqual(f.config.feishu.collaborativeChatIds, [chatId]);

  await f.loop.receive(makeMessage({ id: 'om_after_reload_add', chatId, text: '热更新后放行消息' }));
  await f.loop.tick();
  const afterAdd = f.loop.store.mailbox.input(worker.id, 'om_after_reload_add');
  assert.ok(afterAdd);
  assert.equal(afterAdd.status, 'delivered');

  // Local dashboard owner message does not get collaborator fence.
  f.codex.complete(worker.threadId!, 'Replied.');
  await tickSurface(f.loop);
  await f.loop.commandPort().sendActorMessage!({
    taskId: worker.id,
    text: '看板所有者消息',
    channel: 'web',
    actorIdentity: 'local:owner',
    idempotencyKey: 'local-owner-normal',
  });
  await tickWithCoordinator(f.loop);
  const localTurn = workerCalls(f.loop, f.codex).starts.at(-1);
  assert.ok(localTurn);
  const localText = joinedText(localTurn.input);
  assert.ok(localText.includes('看板所有者消息'));
  assert.ok(!localText.includes('senderRole=collaborator'));

  // Hot-reload removing chatId immediately blocks colleague messages again.
  const nextRemove = configSchema.parse({
    execution: testExecution,
    dataDir: f.root,
    projects: [testProject(f.root)],
    feishu: { userOpenId: OWNER, collaborativeChatIds: [] },
  });
  applyReloadableConfig(f.config, nextRemove);
  assert.deepEqual(f.config.feishu.collaborativeChatIds, []);

  await f.loop.receive(makeMessage({ id: 'om_after_reload_remove', chatId, text: '移除白名单后消息' }));
  await f.loop.tick();
  assert.equal(f.loop.store.mailbox.input(worker.id, 'om_after_reload_remove'), null);
});

test('ordinary and collaborative chats share friendly reply rhythm while quietStatusChatIds hot toggle enforces full silence', async t => {
  const f = await fixture(t);
  const worker = await dispatchWorker(f.loop, 'Quiet status hot reload worker.', { requestId: 'collab-quiet-hot', openGroup: true });
  const chatId = worker.chatId!;
  f.codex.complete(worker.threadId!, 'Initial setup complete.');
  await tickSurface(f.loop);

  const chatSentSince = (index: number) =>
    f.feishu.sent.slice(index).filter(msg => msg.chatId === chatId).map(msg => msg.text);

  // 1) Ordinary worker chat emits a single 处理中 and merges 本轮已结束 into the final reply (no standalone 本轮已结束).
  const idxNormal = f.feishu.sent.length;
  await f.loop.receive(makeMessage({ id: 'om_normal_owner', chatId, senderId: OWNER, text: '普通模式轮次' }));
  await f.loop.tick();
  f.codex.complete(worker.threadId!, '普通模式正文回复');
  await tickSurface(f.loop);
  assert.deepEqual(chatSentSince(idxNormal), ['处理中', appendWorkerTurnEndedNotice('普通模式正文回复')]);

  // 2) Collaborative chat (collaborativeChatIds only, quietStatusChatIds empty) shares the same friendly rhythm by default.
  const nextCollab = configSchema.parse({
    execution: testExecution,
    dataDir: f.root,
    projects: [testProject(f.root)],
    feishu: { userOpenId: OWNER, collaborativeChatIds: [chatId], quietStatusChatIds: [] },
  });
  applyReloadableConfig(f.config, nextCollab);

  const idxCollab = f.feishu.sent.length;
  await f.loop.receive(makeMessage({ id: 'om_collab_friendly_turn', chatId, text: '请帮我推进 PR #1398 合并' }));
  await f.loop.tick();
  f.codex.complete(worker.threadId!, '已检查 PR #1398 并推进合入。');
  await tickSurface(f.loop);
  assert.deepEqual(chatSentSince(idxCollab), ['处理中', appendWorkerTurnEndedNotice('已检查 PR #1398 并推进合入。')]);

  // 3) Hot-enabling quietStatusChatIds enforces complete silence (no 处理中, no merged suffix, no standalone 本轮已结束).
  const nextQuietOn = configSchema.parse({
    execution: testExecution,
    dataDir: f.root,
    projects: [testProject(f.root)],
    feishu: { userOpenId: OWNER, collaborativeChatIds: [chatId], quietStatusChatIds: [chatId] },
  });
  applyReloadableConfig(f.config, nextQuietOn);
  assert.deepEqual(f.config.feishu.quietStatusChatIds, [chatId]);

  const idxQuiet = f.feishu.sent.length;
  await f.loop.receive(makeMessage({ id: 'om_quiet_owner', chatId, senderId: OWNER, text: '静默开关开启轮次' }));
  await f.loop.tick();
  f.codex.complete(worker.threadId!, '静默开关正文回复');
  await tickSurface(f.loop);
  assert.deepEqual(chatSentSince(idxQuiet), ['静默开关正文回复']);

  // 4) Hot-removing from quietStatusChatIds immediately restores the friendly rhythm on the next turn.
  const nextRestored = configSchema.parse({
    execution: testExecution,
    dataDir: f.root,
    projects: [testProject(f.root)],
    feishu: { userOpenId: OWNER, collaborativeChatIds: [chatId], quietStatusChatIds: [] },
  });
  applyReloadableConfig(f.config, nextRestored);

  const idxRestored = f.feishu.sent.length;
  await f.loop.receive(makeMessage({ id: 'om_restored_owner', chatId, senderId: OWNER, text: '恢复默认友好节奏' }));
  await f.loop.tick();
  f.codex.complete(worker.threadId!, '恢复后的正文回复');
  await tickSurface(f.loop);
  assert.deepEqual(chatSentSince(idxRestored), ['处理中', appendWorkerTurnEndedNotice('恢复后的正文回复')]);
});
