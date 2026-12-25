import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { GroupManager } from '../src/control/group-manager.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { IncomingMessage, PendingRequest } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import {
  coordinatorHostToolNames,
  coordinatorToolCallSchema,
  projectToolCallSchema,
  workerHostToolNames,
  workerToolCallSchema,
} from '../src/tools.js';
import { dispatchWorker, testProject } from './coordinated-runtime.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await delay(10);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

async function baseFixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'retire-worker-groups-'));
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    recovery: { maxAttempts: 2, retryDelayMs: 10 },
    projects: [testProject(root)],
  });
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, config, github, feishu, codex };
}

test('legacy SQLite v6 database boots cleanly, isolates historical Worker group state, converges outbox, supports workbench approvals and direct chat', async t => {
  const fx = await baseFixture(t);
  const now = Date.now();
  const legacyChatId = 'oc_legacy_worker_chat';

  const bootstrap = new ControlPlaneRuntime(fx.config, { github: fx.github, feishu: fx.feishu, codex: fx.codex });
  await bootstrap.projects.ensure();
  await bootstrap.tick();
  const project = bootstrap.store.projects.routing('fixture');
  assert.ok(project);
  const coordinatorId = project.coordinatorTaskId;
  const biz = bootstrap.store.projects.createBusinessTask({
    projectId: project.id,
    coordinatorTaskId: coordinatorId,
    title: '验证旧库 Worker 退群平滑兼容',
    source: { kind: 'manual', createdAt: now - 20_000 },
  }).businessTask;
  const worker = await dispatchWorker(bootstrap, '历史带群 Worker 任务', {
    requestId: 'legacy-dispatch-1',
    businessTaskId: biz.id,
  });
  assert.ok(worker.threadId);
  const workerThreadId = worker.threadId;
  fx.codex.complete(workerThreadId, '历史已完成的一轮输出');
  await bootstrap.tick();
  assert.equal(bootstrap.store.actors.task(worker.id).status, 'idle');
  await bootstrap.close();

  const seedStore = new ControlPlaneStore(fx.root);
  const db = seedStore.db;
  db.prepare(`
    UPDATE actors
    SET chat_id = ?, group_generation = 1, updated_at = ?
    WHERE id = ?
  `).run(legacyChatId, now - 10_000, worker.id);

  db.prepare(`
    INSERT INTO retired_groups (actor_id, generation, chat_id, retired_at)
    VALUES (?, 0, 'oc_retired_gen0', ?)
  `).run(worker.id, now - 15_000);

  db.prepare(`
    INSERT INTO group_backfill_state (actor_id, cursor_ms, failure_episode_id, failure_started_at, failure_count, recovered_count)
    VALUES (?, ?, 'legacy-ep-1', ?, 2, 0)
  `).run(worker.id, now - 12_000, now - 11_000);

  db.prepare(`
    INSERT INTO action_receipts (project_id, caller_actor_id, request_id, tool_name, action_name, fingerprint, status, result_json, created_at, updated_at)
    VALUES
      (?, ?, 'req-legacy-open-group', 'project_action', 'open_group', 'fp-open-group', 'committed', ?, ?, ?),
      (?, ?, 'req-legacy-worker-send-group', 'send_group_message', NULL, 'fp-worker-send-group', 'committed', ?, ?, ?)
  `).run(
    project.id, coordinatorId, JSON.stringify({ chatId: legacyChatId }), now - 14_000, now - 14_000,
    project.id, worker.id, JSON.stringify({ accepted: true, kind: 'group', chatId: legacyChatId }), now - 13_000, now - 13_000,
  );

  const legacyPendingReq: PendingRequest = {
    id: 'req-legacy-card',
    threadId: workerThreadId,
    turnId: 'turn-legacy-old',
    connectionEpoch: 'legacy-epoch',
    kind: 'approval',
    prompt: 'Historical pending approval in legacy Feishu group',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const legacyTerminalReq: PendingRequest = {
    ...legacyPendingReq,
    id: 'req-legacy-card-done',
    prompt: 'Historical confirmed approval in legacy Feishu group',
  };

  db.prepare(`
    INSERT INTO interrupt_cards (
      id, actor_id, request_id, connection_epoch, group_generation, thread_id, turn_id,
      chat_id, owner_id, request_json, card_id, message_id, sequence, uuid,
      status, expires_at, fingerprint, receipt, last_attempt_at, updated_at
    ) VALUES
      ('card-legacy-open', ?, 'req-legacy-card', 'legacy-epoch', 1, ?, 'turn-legacy-old', ?, 'owner', ?, 'card_legacy', 'om_legacy_card', 1, 'uuid-legacy-open', 'pending', ?, 'fp-card-open', NULL, ?, ?),
      ('card-legacy-terminal', ?, 'req-legacy-card-done', 'legacy-epoch', 0, ?, 'turn-legacy-0', ?, 'owner', ?, 'card_legacy_done', 'om_legacy_done', 2, 'uuid-legacy-done', 'confirmed', ?, 'fp-card-done', 'approved', ?, ?)
  `).run(
    worker.id, workerThreadId, legacyChatId, JSON.stringify(legacyPendingReq), now + 60_000, now - 60_000, now - 10_000,
    worker.id, workerThreadId, legacyChatId, JSON.stringify(legacyTerminalReq), now + 60_000, now - 90_000, now - 80_000,
  );

  db.prepare(`
    INSERT INTO actor_outbox (
      id, actor_id, kind, text, status, error, target_chat_id, target_group_generation,
      project_id, request_id, feishu_message_id, worker_turn_key, interrupt_card_id, created_at, updated_at
    ) VALUES
      ('out-hist-body', ?, 'worker_body', 'Historical worker body', 'sent', NULL, ?, 1, NULL, NULL, NULL, 'turn-legacy-0', NULL, ?, ?),
      ('out-hist-working', ?, 'worker_working', '处理中', 'sent', NULL, ?, 1, NULL, NULL, NULL, 'turn-legacy-0', NULL, ?, ?),
      ('out-hist-ended', ?, 'worker_ended', '本轮已结束', 'sent', NULL, ?, 1, NULL, NULL, NULL, 'turn-legacy-0', NULL, ?, ?),
      ('out-hist-explicit', ?, 'explicit_group', 'Historical worker group post', 'sent', NULL, ?, 1, ?, 'req-legacy-worker-send-group', 'om_hist_grp', NULL, NULL, ?, ?),
      ('out-res-pending-body', ?, 'worker_body', 'Residual pending body', 'pending', NULL, ?, 1, NULL, NULL, NULL, 'turn-legacy-1', NULL, ?, ?),
      ('out-res-sending-body', ?, 'worker_body', 'Residual sending body', 'sending', NULL, ?, 1, NULL, NULL, NULL, 'turn-legacy-1', NULL, ?, ?),
      ('out-res-card-pending', ?, 'approval_card', 'Legacy card pending', 'pending', NULL, ?, 1, NULL, NULL, NULL, NULL, 'card-legacy-open', ?, ?),
      ('out-res-card-sending', ?, 'approval_card', 'Legacy card sending', 'sending', NULL, ?, 1, NULL, NULL, NULL, NULL, 'card-legacy-open', ?, ?),
      ('out-res-card-uncertain', ?, 'approval_card', 'Legacy card uncertain', 'uncertain', NULL, ?, 1, NULL, NULL, NULL, NULL, 'card-legacy-open', ?, ?)
  `).run(
    worker.id, legacyChatId, now - 50_000, now - 50_000,
    worker.id, legacyChatId, now - 49_000, now - 49_000,
    worker.id, legacyChatId, now - 48_000, now - 48_000,
    worker.id, legacyChatId, project.id, now - 47_000, now - 47_000,
    worker.id, legacyChatId, now - 9_000, now - 9_000,
    worker.id, legacyChatId, now - 8_000, now - 8_000,
    worker.id, legacyChatId, now - 7_000, now - 7_000,
    worker.id, legacyChatId, now - 6_000, now - 6_000,
    worker.id, legacyChatId, now - 5_000, now - 5_000,
  );
  seedStore.close();

  const verifyCalls: string[] = [];
  const historyCalls: string[] = [];
  const origVerify = fx.feishu.verifyGroup.bind(fx.feishu);
  fx.feishu.verifyGroup = async chatId => { verifyCalls.push(chatId); return origVerify(chatId); };
  const origHistory = fx.feishu.history.bind(fx.feishu);
  fx.feishu.history = async input => { historyCalls.push(input.chatId); return origHistory(input); };
  const sentBeforeBoot = fx.feishu.sent.length;
  const approvalsBeforeBoot = fx.feishu.approvals.length;

  const loop = new ControlPlaneRuntime(fx.config, { github: fx.github, feishu: fx.feishu, codex: fx.codex });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.workbench,
    dataDir: fx.root,
    port: 0,
    host: '127.0.0.1',
  });
  const reader = new ProjectDashboardReader(loop.store, loop.execution);
  t.after(async () => {
    await dashboard.close();
    await loop.close();
  });

  await loop.recover();
  await loop.tick();
  await loop.collect();

  assert.equal(verifyCalls.includes(legacyChatId), false, 'must never verifyGroup on legacy Worker chat_id');
  assert.equal(historyCalls.includes(legacyChatId), false, 'must never backfill history on legacy Worker chat_id');
  assert.equal(fx.feishu.sent.slice(sentBeforeBoot).some(m => m.chatId === legacyChatId), false);
  assert.equal(fx.feishu.approvals.slice(approvalsBeforeBoot).some(a => a.chatId === legacyChatId), false);

  const outputsById = new Map(loop.store.outbox.outputs(worker.id).map(o => [o.id, o]));
  assert.equal(outputsById.get('out-res-pending-body')?.status, 'dropped');
  assert.equal(outputsById.get('out-res-sending-body')?.status, 'uncertain');
  assert.equal(outputsById.get('out-res-card-pending')?.status, 'dropped');
  assert.equal(outputsById.get('out-res-card-sending')?.status, 'dropped');
  assert.equal(outputsById.get('out-res-card-uncertain')?.status, 'dropped');
  assert.equal(loop.store.outbox.hasActionableOutputs(worker.id, Date.now()), false);

  let workerInspections = 0;
  const origInspect = fx.codex.inspect.bind(fx.codex);
  fx.codex.inspect = async (...args) => {
    if (args[0] === workerThreadId) workerInspections++;
    return origInspect(...args);
  };
  await loop.tick();
  await loop.tick();
  assert.equal(workerInspections, 0, 'settled legacy Worker must not spin reconciler on idle ticks');
  fx.codex.inspect = origInspect;

  const mailboxBeforeLegacyIngress = loop.store.mailbox.inputs(worker.id).length;
  const legacyIncoming: IncomingMessage = {
    id: 'msg-on-legacy-worker-chat',
    chatId: legacyChatId,
    senderId: 'owner',
    chatType: 'group',
    text: 'Message sent to retired worker group',
    attachments: [],
    createdAt: Date.now(),
  };
  await loop.receive(legacyIncoming);
  await loop.tick();
  assert.equal(loop.store.mailbox.inputs(worker.id).length, mailboxBeforeLegacyIngress);
  assert.equal(loop.store.mailbox.input(worker.id, legacyIncoming.id), null);

  const overview = reader.overview();
  assert.ok(overview.tasks.some(item => item.id === worker.id));
  const workbenchOverview = reader.workbenchOverview();
  assert.ok(workbenchOverview.projects.some(item => item.id === project.id));
  const taskDetail = await reader.taskDetail(worker.id);
  assert.ok(taskDetail);
  assert.ok(Array.isArray(taskDetail.timeline));
  assert.ok(taskDetail.deliveryAudit !== undefined);
  const bizDetail = await reader.businessTaskDetail(biz.id);
  assert.ok(bizDetail);
  assert.ok(Array.isArray(bizDetail.timeline));

  const groupsBeforeDirect = fx.feishu.groups.size;
  const sentBeforeDirect = fx.feishu.sent.length;
  const directRes = await postJson(
    `${dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '请继续排查并提供新审批前上下文', mirrorToFeishu: true, interruptCurrentTurn: false },
    { 'Idempotency-Key': 'legacy-direct-1' },
  );
  assert.equal(directRes.status, 200);
  assert.equal(directRes.body.accepted, true);
  assert.equal(directRes.body.mirrored, false);
  await waitFor(
    () => loop.store.mailbox.input(worker.id, 'dashboard:legacy-direct-1')?.status === 'delivered',
    3_000,
    'delivery of direct message to legacy worker',
  );
  await loop.lanes.drain();
  assert.equal(fx.feishu.groups.size, groupsBeforeDirect);
  assert.equal(fx.feishu.sent.length, sentBeforeDirect);

  const activeTurnId = fx.codex.snapshot(workerThreadId).turnId!;
  assert.ok(activeTurnId);

  fx.codex.snapshot(workerThreadId).requests = [{
    id: 'legacy-q-1',
    threadId: workerThreadId,
    turnId: activeTurnId,
    connectionEpoch: 'live-epoch',
    kind: 'question',
    prompt: '请确认日志采样比例？',
    method: 'item/tool/requestUserInput',
    payload: { questions: [{ id: 'ratio', question: '采样比例' }] },
    isBlocking: true,
  }];
  await loop.tick();
  const sentBeforeQuestionAnswer = fx.feishu.sent.length;
  const qAnswerRes = await postJson(
    `${dashboard.url}/api/tasks/${worker.id}/messages`,
    { text: '10%', mirrorToFeishu: true },
    { 'Idempotency-Key': 'legacy-q-answer-1' },
  );
  assert.equal(qAnswerRes.status, 200);
  assert.equal(qAnswerRes.body.mirrored, false);
  await waitFor(() => fx.codex.replies.some(r => r.request.id === 'legacy-q-1'), 3_000, 'native question reply on legacy worker');
  await loop.lanes.drain();
  assert.equal(fx.codex.replies.find(r => r.request.id === 'legacy-q-1')?.text, '10%');
  assert.equal(fx.feishu.sent.length, sentBeforeQuestionAnswer);

  const coordChatId = loop.store.actors.task(coordinatorId).chatId!;
  assert.ok(coordChatId);
  for (const kind of ['approval', 'permissions'] as const) {
    const reqId = `legacy-new-${kind}`;
    const req: PendingRequest = {
      id: reqId,
      threadId: workerThreadId,
      turnId: activeTurnId,
      connectionEpoch: 'live-epoch',
      kind,
      prompt: `Confirm ${kind} on legacy worker`,
      method: kind === 'permissions' ? 'item/permissions/requestApproval' : 'item/commandExecution/requestApproval',
      payload: {},
      isBlocking: true,
    };
    const groupsBefore = fx.feishu.groups.size;
    const approvalsBefore = fx.feishu.approvals.length;
    const coordSentBefore = fx.feishu.sent.filter(m => m.chatId === coordChatId).length;
    fx.codex.snapshot(workerThreadId).requests = [req];
    await loop.tick();
    await loop.tick();

    assert.equal(fx.feishu.groups.size, groupsBefore, `new ${kind} must open zero Feishu groups`);
    assert.equal(fx.feishu.approvals.length, approvalsBefore, `new ${kind} must send zero Feishu approval cards`);
    assert.equal(fx.feishu.sent.some(m => m.chatId === legacyChatId), false);

    const openCards = loop.store.outbox.openInterruptCardsForActor(worker.id).filter(c => c.request.id === reqId);
    assert.equal(openCards.length, 1);
    assert.equal(openCards[0]?.chatId, 'dashboard');

    const newCoordNotices = fx.feishu.sent.filter(m => m.chatId === coordChatId).slice(coordSentBefore);
    assert.equal(newCoordNotices.length, 1, `coordinator should receive concise reminder for ${kind}`);
    assert.match(newCoordNotices[0]!.text, /需要审批.*工作台处理/);
    assert.doesNotMatch(newCoordNotices[0]!.text, /applink\.feishu\.cn/);

    const approveRes = await postJson(
      `${dashboard.url}/api/tasks/${worker.id}/approvals`,
      {
        requestId: reqId,
        threadId: workerThreadId,
        turnId: activeTurnId,
        epoch: 'live-epoch',
        decision: 'approve',
      },
      { 'Idempotency-Key': `approve-${kind}-1` },
    );
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.accepted, true);
    await waitFor(
      () => fx.codex.approvals.some(a => a.request.id === reqId),
      3_000,
      `codex approval resolution for ${reqId}`,
    );
    await loop.lanes.drain();
    await loop.tick();
    assert.equal(fx.codex.approvals.find(a => a.request.id === reqId)?.decision, 'approve');
    assert.equal(
      loop.store.outbox.approvals(worker.id).find(row => row.action.requestId === reqId)?.status,
      'confirmed',
    );
  }
});

test('coordinator project group non-regression: group verification, send_group_message, ingress/backfill, request_decision mirror, and Feishu approval closure', async t => {
  const fx = await baseFixture(t);
  const loop = new ControlPlaneRuntime(fx.config, { github: fx.github, feishu: fx.feishu, codex: fx.codex });
  t.after(async () => { await loop.close(); });

  await loop.start();
  await loop.collect();
  await loop.tick();
  const project = loop.store.projects.routing('fixture');
  assert.ok(project);
  const coord = loop.store.actors.task(project.coordinatorTaskId);
  assert.ok(coord.chatId && coord.threadId);

  const groupReceipt = z.object({ accepted: z.literal(true), chatId: z.string(), outputId: z.string() }).parse(
    await loop.projectCall(coord.id, {
      tool: 'send_group_message',
      arguments: { requestId: 'coord-nonreg-msg', text: '项目协调者正常汇报。' },
    }),
  );
  await loop.tick();
  assert.equal(groupReceipt.chatId, coord.chatId);
  assert.ok(fx.feishu.sent.some(m => m.chatId === coord.chatId && m.text === '项目协调者正常汇报。'));

  const liveMsg: IncomingMessage = {
    id: 'coord-live-1',
    chatId: coord.chatId,
    senderId: 'owner',
    chatType: 'group',
    text: '协调者实时消息校验',
    attachments: [],
    createdAt: Date.now(),
  };
  await loop.receive(liveMsg);
  assert.equal(loop.store.mailbox.input(coord.id, liveMsg.id)?.status, 'delivered');

  const offlineMsg: IncomingMessage = {
    id: 'coord-backfill-1',
    chatId: coord.chatId,
    senderId: 'owner',
    chatType: 'group',
    text: '协调者补拉历史校验',
    attachments: [],
    createdAt: Date.now() + 1,
  };
  fx.feishu.offline = [offlineMsg];
  await loop.collect();
  await loop.tick();
  assert.equal(loop.store.mailbox.input(coord.id, offlineMsg.id)?.status, 'delivered');

  const sentBeforeDecision = fx.feishu.sent.filter(m => m.chatId === coord.chatId).length;
  await loop.projectCall(coord.id, {
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'coord-dec-1',
      title: '确认发布窗口',
      summary: '请选择发布时间。',
      options: [{ id: 'tonight', label: '今晚发布', recommended: true }, { id: 'tomorrow', label: '明日发布' }],
      mirrorToFeishu: true,
    },
  });
  await loop.tick();
  const decisionNotices = fx.feishu.sent.filter(m => m.chatId === coord.chatId).slice(sentBeforeDecision);
  assert.ok(decisionNotices.some(m => m.text.includes('确认发布窗口')));

  const turnId = fx.codex.snapshot(coord.threadId).turnId!;
  assert.ok(turnId);
  const coordApproval: PendingRequest = {
    id: 'coord-native-approval-1',
    threadId: coord.threadId,
    turnId,
    connectionEpoch: 'coord-epoch',
    kind: 'approval',
    prompt: 'Allow coordinator action?',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  fx.codex.snapshot(coord.threadId).requests = [coordApproval];
  await loop.tick();
  assert.ok(fx.feishu.approvals.some(a => a.chatId === coord.chatId && a.request.id === coordApproval.id));

  await loop.approve({
    id: 'coord-feishu-click-1',
    taskId: coord.id,
    chatId: coord.chatId,
    senderId: 'owner',
    threadId: coord.threadId,
    turnId,
    requestId: coordApproval.id,
    epoch: coordApproval.connectionEpoch,
    decision: 'approve',
  });
  await loop.lanes.drain();
  await loop.tick();
  assert.equal(fx.codex.approvals.find(a => a.request.id === coordApproval.id)?.decision, 'approve');
  assert.equal(
    loop.store.outbox.approvals(coord.id).find(row => row.action.requestId === coordApproval.id)?.status,
    'confirmed',
  );
});

test('runtime and schemas expose 8 coordinator + 3 worker host tools and reject project_action, worker manage_project_rule/record/send_group_message, and GroupManager.open(workerId)', async t => {
  const fx = await baseFixture(t);
  const loop = new ControlPlaneRuntime(fx.config, { github: fx.github, feishu: fx.feishu, codex: fx.codex });
  t.after(async () => { await loop.close(); });

  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.routing('fixture')!.coordinatorTaskId;
  const worker = await dispatchWorker(loop, 'Verify retired tools rejection', { requestId: 'retire-reject-1' });

  assert.deepEqual(
    coordinatorToolCallSchema.options.map(option => option.shape.tool.value),
    [...coordinatorHostToolNames],
  );
  assert.deepEqual(
    workerToolCallSchema.options.map(option => option.shape.tool.value),
    [...workerHostToolNames],
  );
  assert.equal(coordinatorHostToolNames.length, 8);
  assert.equal(workerHostToolNames.length, 3);

  for (const legacyCall of [
    { tool: 'project_action', arguments: { action: 'open_group', requestId: 'open-1', taskId: worker.id } },
    { tool: 'project_action', arguments: { action: 'status' } },
    { tool: 'record', arguments: { requestId: 'rec-1', key: 'k', text: 'v' } },
  ]) {
    assert.equal(projectToolCallSchema.safeParse(legacyCall).success, false);
    assert.equal(coordinatorToolCallSchema.safeParse(legacyCall).success, false);
    assert.equal(workerToolCallSchema.safeParse(legacyCall).success, false);
  }
  const sendGroupCall = { tool: 'send_group_message', arguments: { requestId: 'grp-1', text: 'Hello' } };
  assert.equal(workerToolCallSchema.safeParse(sendGroupCall).success, false);
  assert.equal(coordinatorToolCallSchema.safeParse(sendGroupCall).success, true);

  const projectRuleCall = {
    tool: 'manage_project_rule',
    arguments: { action: 'upsert', requestId: 'rule-1', key: 'k', kind: 'rule', scope: { kind: 'project' }, text: 'Policy' },
  };
  assert.equal(workerToolCallSchema.safeParse(projectRuleCall).success, false);
  assert.equal(coordinatorToolCallSchema.safeParse(projectRuleCall).success, true);

  await assert.rejects(loop.projectCall(coordinatorId, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'c-open-2', taskId: worker.id } } as never));
  await assert.rejects(loop.projectCall(worker.id, { tool: 'project_action', arguments: { action: 'open_group', requestId: 'w-open-2' } } as never));
  await assert.rejects(loop.projectCall(worker.id, { tool: 'send_group_message', arguments: { requestId: 'w-grp-1', text: 'Forbidden' } } as never));
  await assert.rejects(loop.projectCall(worker.id, projectRuleCall as never));
  await assert.rejects(loop.projectCall(worker.id, { tool: 'record', arguments: { requestId: 'w-rec-1', key: 'k', text: 'Forbidden' } } as never));

  await assert.rejects(new GroupManager(loop.store, fx.feishu).open(worker.id), /coordinators/);
  assert.equal(loop.store.actors.task(worker.id).chatId, null);
  assert.equal(fx.feishu.groups.size, 1);
});
