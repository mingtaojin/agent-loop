import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { agyCoordinatorHostTools, agyWorkerHostTools } from '../src/adapters/agy-mcp.js';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  businessTaskIdSchema,
  decisionIdSchema,
  decisionResolutionSchema,
  projectDecisionSchema,
} from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';
import {
  coordinatorActionSchema,
  coordinatorToolCallSchema,
  projectActionSchema,
  workerActionSchema,
  type ProjectAction,
} from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

const requestReceiptSchema = z.strictObject({
  accepted: z.literal(true),
  decision: projectDecisionSchema,
  mirrored: z.boolean(),
});

const resolveReceiptSchema = z.strictObject({
  accepted: z.literal(true),
  decision: projectDecisionSchema,
});

const decisionsSectionSchema = z.object({
  section: z.literal('decisions'),
  counts: z.object({ openDecisions: z.number() }),
  items: z.array(projectDecisionSchema),
  nextOffset: z.number().nullable(),
});

const overviewDecisionsSchema = z.object({
  counts: z.object({ openDecisions: z.number() }),
  decisions: z.array(z.object({
    id: decisionIdSchema,
    title: z.string(),
    businessTaskId: businessTaskIdSchema.nullable(),
    status: z.enum(['open', 'resolved', 'dismissed']),
    options: z.array(z.object({ id: z.string(), label: z.string(), recommended: z.boolean().optional() })),
    createdAt: z.number(),
  })).optional(),
});

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'project-decisions-')));
  const otherDir = join(root, 'other');
  await mkdir(otherDir, { recursive: true });
  const config = configSchema.parse({
    execution: testExecution,
    dataDir: root,
    feishu: { userOpenId: 'owner' },
    projects: [
      { id: 'app', name: 'Application', directory: root, repositories: [] },
      { id: 'other', name: 'Other', directory: otherDir, repositories: [] },
    ],
  });
  const codex = new CodexFake();
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  let loop = new ControlPlaneRuntime(config, { codex, feishu, github }, new ControlPlaneStore(root));
  await loop.projects.ensure();
  await loop.tick();

  const coordinator = (project = 'app') => {
    const state = loop.store.projects.project(project);
    assert.ok(state);
    return state.coordinatorTaskId;
  };
  const action = (value: ProjectAction, caller = coordinator()) =>
    loop.projectAction(caller, projectActionSchema.parse(value));
  const rawAction = (value: unknown, caller = coordinator()) =>
    loop.projects.action(caller, value);
  const dispatchWithBusinessTask = async (requestId: string, goalId: string, project = 'app') => {
    const coordId = coordinator(project);
    loop.store.mailbox.receive(coordId, {
      id: goalId,
      text: `Goal for ${goalId}`,
      chatId: loop.store.actors.task(coordId).chatId ?? 'chat',
      senderId: 'owner',
      chatType: 'group',
      attachments: [],
      createdAt: Date.now(),
    }, 'user');
    return z.object({ taskId: z.string(), businessTaskId: businessTaskIdSchema }).parse(await action({
      action: 'dispatch',
      requestId,
      source: { kind: 'input', inputId: goalId },
      role: 'worker',
      prompt: `Execute ${requestId}`,
      execution: testExecution.worker,
    }, coordId));
  };

  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  return {
    root,
    codex,
    feishu,
    coordinator,
    action,
    rawAction,
    dispatchWithBusinessTask,
    get loop() { return loop; },
    async waitForFlushes() {
      await loop.lanes.drain();
      await delay(5);
      await loop.lanes.drain();
    },
    async restart() {
      await loop.close();
      loop = new ControlPlaneRuntime(config, { codex, feishu, github }, new ControlPlaneStore(root));
      await loop.projects.ensure();
    },
  };
}

test('domain schemas enforce decision invariants and reject illegal states', () => {
  assert.equal(decisionResolutionSchema.safeParse({
    kind: 'resolved',
    channel: 'dashboard',
    actor: 'owner',
    at: 1_700_000_000_000,
  }).success, false, 'resolved decision must have selectedOptionId or note');

  const validOpen = {
    id: decisionIdSchema.parse('decision:0123456789abcdef01234567'),
    projectId: 'app',
    coordinatorTaskId: 'coord-1',
    businessTaskId: null,
    requestId: 'req-1',
    title: 'Select rollout strategy',
    summary: 'Need human approval between canary and full rollout.',
    options: [
      { id: 'canary', label: 'Canary rollout', recommended: true },
      { id: 'full', label: 'Full rollout' },
    ],
    status: 'open' as const,
    resolution: null,
    responseIdempotencyKey: null,
    createdAt: 1000,
    updatedAt: 1000,
  };
  assert.deepEqual(projectDecisionSchema.parse(validOpen), validOpen);

  assert.equal(projectDecisionSchema.safeParse({
    ...validOpen,
    options: [
      { id: 'dup', label: 'First' },
      { id: 'dup', label: 'Second' },
    ],
  }).success, false, 'duplicate option ids must fail');

  assert.equal(projectDecisionSchema.safeParse({
    ...validOpen,
    status: 'open',
    resolution: { kind: 'dismissed', channel: 'coordinator', reason: 'Nope', actor: 'coord-1', at: 2000 },
  }).success, false, 'open decision with resolution must fail');

  assert.equal(projectDecisionSchema.safeParse({
    ...validOpen,
    status: 'resolved',
    resolution: null,
  }).success, false, 'resolved decision without resolution must fail');

  assert.equal(projectDecisionSchema.safeParse({
    ...validOpen,
    status: 'resolved',
    resolution: { kind: 'dismissed', channel: 'coordinator', reason: 'Mismatch', actor: 'coord-1', at: 2000 },
  }).success, false, 'status/resolution kind mismatch must fail');

  assert.equal(projectDecisionSchema.safeParse({
    ...validOpen,
    status: 'resolved',
    resolution: { kind: 'resolved', channel: 'coordinator', selectedOptionId: 'nonexistent', actor: 'coord-1', at: 2000 },
  }).success, false, 'selectedOptionId outside options must fail');
});

test('coordinator request_decision persists, mirrors to Feishu immediately, is idempotent, and surfaces in status and context', async t => {
  const f = await fixture(t);
  const coordId = f.coordinator();
  const coordChatId = f.loop.store.actors.task(coordId).chatId;
  assert.ok(coordChatId, 'coordinator must have a bound project group after tick');
  const sentBefore = f.feishu.sent.length;

  const requestAction = {
    action: 'request_decision' as const,
    requestId: 'dec-rollout-1',
    title: '确认发布窗口',
    summary: '需要拍板本次数据库升级是在今晚灰度还是周一全量发布。',
    options: [
      { id: 'canary', label: '今晚灰度发布', description: '先覆盖 10% 节点', recommended: true },
      { id: 'monday', label: '周一全量发布' },
    ],
    mirrorToFeishu: true,
  };

  const first = requestReceiptSchema.parse(await f.action(requestAction));
  assert.equal(first.mirrored, true);
  assert.equal(first.decision.status, 'open');
  assert.equal(first.decision.resolution, null);
  assert.equal(first.decision.projectId, 'app');
  assert.equal(first.decision.coordinatorTaskId, coordId);
  assert.match(first.decision.id, /^decision:[0-9a-f]{24}$/);

  await f.waitForFlushes();
  const mirroredMessages = f.feishu.sent.slice(sentBefore).filter(item => item.chatId === coordChatId);
  assert.equal(mirroredMessages.length, 1);
  assert.match(mirroredMessages[0]!.text, /确认发布窗口/);
  assert.match(mirroredMessages[0]!.text, /1\. 今晚灰度发布 \(推荐\) — 先覆盖 10% 节点/);
  assert.match(mirroredMessages[0]!.text, /2\. 周一全量发布/);

  const retry = requestReceiptSchema.parse(await f.action(requestAction));
  assert.deepEqual(retry, first);
  await f.waitForFlushes();
  assert.equal(f.feishu.sent.slice(sentBefore).filter(item => item.chatId === coordChatId).length, 1, 'idempotent retry must not send duplicate Feishu message');

  await assert.rejects(
    f.action({ ...requestAction, title: '不同标题冲突' }),
    /different|conflict|already/i,
  );

  const noMirror = requestReceiptSchema.parse(await f.action({
    action: 'request_decision',
    requestId: 'dec-silent-2',
    title: '内部配置确认',
    summary: '无需群推送，仅工作台记录。',
    options: [{ id: 'keep', label: '保持默认' }],
    mirrorToFeishu: false,
  }));
  assert.equal(noMirror.mirrored, false);
  await f.waitForFlushes();
  assert.equal(f.feishu.sent.slice(sentBefore).filter(item => item.chatId === coordChatId).length, 1);

  const sectionStatus = decisionsSectionSchema.parse(await f.action({ action: 'status', section: 'decisions' }));
  assert.equal(sectionStatus.counts.openDecisions, 2);
  assert.deepEqual(sectionStatus.items.map(d => d.id), [first.decision.id, noMirror.decision.id]);

  const overviewStatus = overviewDecisionsSchema.parse(await f.action({ action: 'status', section: 'overview', limit: 1 }));
  assert.equal(overviewStatus.counts.openDecisions, 2);
  assert.equal(overviewStatus.decisions?.length, 1);
  assert.equal(overviewStatus.decisions?.[0]?.id, first.decision.id);

  const context = f.loop.projects.context(coordId);
  assert.match(context, /Open human decisions awaiting user reply as data:/);
  assert.ok(context.includes(first.decision.id));
  assert.ok(context.includes('确认发布窗口'));
  assert.match(context, /resolve_decision/);

  await f.restart();
  assert.equal(f.loop.store.projects.getDecision('app', first.decision.id).title, '确认发布窗口');
});

test('coordinator resolve_decision closes decisions as resolved or dismissed, validates options and idempotency, and clears open context', async t => {
  const f = await fixture(t);
  const coordId = f.coordinator();

  const createdA = requestReceiptSchema.parse(await f.action({
    action: 'request_decision',
    requestId: 'dec-a',
    title: '选择日志格式',
    summary: '需要确认日志结构。',
    options: [
      { id: 'json', label: '结构化 JSON', recommended: true },
      { id: 'text', label: '纯文本' },
    ],
    mirrorToFeishu: false,
  }));
  const createdB = requestReceiptSchema.parse(await f.action({
    action: 'request_decision',
    requestId: 'dec-b',
    title: '临时方案确认',
    summary: '若需求取消则可关闭。',
    options: [{ id: 'yes', label: '执行' }],
    mirrorToFeishu: false,
  }));

  await assert.rejects(
    f.action({
      action: 'resolve_decision',
      requestId: 'res-invalid-opt',
      decisionId: createdA.decision.id,
      outcome: 'resolved',
      selectedOptionId: 'missing-option',
      note: 'User chose invalid option.',
    }),
    /Selected decision option does not exist/,
  );

  await assert.rejects(
    f.action({
      action: 'resolve_decision',
      requestId: 'res-dismiss-with-opt',
      decisionId: createdB.decision.id,
      outcome: 'dismissed',
      selectedOptionId: 'yes',
      note: 'Should not allow option id on dismiss.',
    }),
    /Dismissed decision cannot specify selectedOptionId/,
  );

  const resolveAction = {
    action: 'resolve_decision' as const,
    requestId: 'res-a-1',
    decisionId: createdA.decision.id,
    outcome: 'resolved' as const,
    selectedOptionId: 'json',
    note: '用户在群里确认采用 JSON 格式。',
  };
  const resolvedA = resolveReceiptSchema.parse(await f.action(resolveAction));
  assert.equal(resolvedA.decision.status, 'resolved');
  assert.equal(resolvedA.decision.resolution?.kind, 'resolved');
  if (resolvedA.decision.resolution?.kind === 'resolved') {
    assert.equal(resolvedA.decision.resolution.channel, 'coordinator');
    assert.equal(resolvedA.decision.resolution.selectedOptionId, 'json');
    assert.equal(resolvedA.decision.resolution.selectedOptionLabel, '结构化 JSON');
    assert.equal(resolvedA.decision.resolution.note, '用户在群里确认采用 JSON 格式。');
    assert.equal(resolvedA.decision.resolution.actor, coordId);
  }
  assert.equal(resolvedA.decision.responseIdempotencyKey, 'coord:res-a-1');

  const retryResolve = resolveReceiptSchema.parse(await f.action(resolveAction));
  assert.deepEqual(retryResolve, resolvedA);

  await assert.rejects(
    f.action({
      action: 'resolve_decision',
      requestId: 'res-a-second',
      decisionId: createdA.decision.id,
      outcome: 'resolved',
      selectedOptionId: 'text',
      note: '尝试二次修改已关闭决策。',
    }),
    /Decision is already closed/,
  );

  const dismissedB = resolveReceiptSchema.parse(await f.action({
    action: 'resolve_decision',
    requestId: 'res-b-1',
    decisionId: createdB.decision.id,
    outcome: 'dismissed',
    note: '需求已取消，决策不再适用。',
  }));
  assert.equal(dismissedB.decision.status, 'dismissed');
  assert.equal(dismissedB.decision.resolution?.kind, 'dismissed');
  if (dismissedB.decision.resolution?.kind === 'dismissed') {
    assert.equal(dismissedB.decision.resolution.reason, '需求已取消，决策不再适用。');
  }

  const context = f.loop.projects.context(coordId);
  assert.equal(context.includes(createdA.decision.id), false);
  assert.equal(context.includes(createdB.decision.id), false);
  assert.match(context, /Open human decisions awaiting user reply as data: \[\]/);

  const overview = overviewDecisionsSchema.parse(await f.action({ action: 'status', section: 'overview' }));
  assert.equal(overview.counts.openDecisions, 0);
  assert.deepEqual(overview.decisions, []);
});

test('repository batch open decision lookups and response idempotency behave cleanly without N+1', async t => {
  const f = await fixture(t);
  const coordId = f.coordinator('app');
  const otherCoordId = f.coordinator('other');
  const dispatched = await f.dispatchWithBusinessTask('disp-biz-1', 'goal-biz-1');
  const otherDispatched = await f.dispatchWithBusinessTask('disp-other-1', 'goal-other-1', 'other');

  assert.throws(
    () => f.loop.store.projects.createDecision({
      projectId: 'app',
      coordinatorTaskId: coordId,
      businessTaskId: otherDispatched.businessTaskId,
      requestId: 'cross-project-biz',
      title: 'Cross project link',
      summary: 'Must fail ownership check.',
      options: [{ id: 'a', label: 'A' }],
    }),
    /Business task is not owned by this project/,
  );

  const decWithBiz = f.loop.store.projects.createDecision({
    projectId: 'app',
    coordinatorTaskId: coordId,
    businessTaskId: dispatched.businessTaskId,
    requestId: 'repo-dec-1',
    title: 'Business linked decision',
    summary: 'Linked to business task 1.',
    options: [{ id: 'opt1', label: 'Option 1' }, { id: 'opt2', label: 'Option 2' }],
    now: 100,
  });
  const decNoBiz = f.loop.store.projects.createDecision({
    projectId: 'app',
    coordinatorTaskId: coordId,
    requestId: 'repo-dec-2',
    title: 'Project level decision',
    summary: 'Not linked to a business task.',
    options: [{ id: 'opt1', label: 'Option 1' }],
    now: 200,
  });
  const otherDec = f.loop.store.projects.createDecision({
    projectId: 'other',
    coordinatorTaskId: otherCoordId,
    requestId: 'repo-dec-other',
    title: 'Other project decision',
    summary: 'Owned by other project.',
    options: [{ id: 'x', label: 'X' }],
    now: 150,
  });

  const byActor = f.loop.store.projects.openDecisionsByActor();
  assert.deepEqual(byActor.get(coordId)?.map(d => d.id), [decWithBiz.id, decNoBiz.id]);
  assert.deepEqual(byActor.get(otherCoordId)?.map(d => d.id), [otherDec.id]);

  const byBusiness = f.loop.store.projects.openDecisionsByBusinessTask();
  assert.deepEqual(byBusiness.get(dispatched.businessTaskId)?.map(d => d.id), [decWithBiz.id]);
  assert.equal(byBusiness.size, 1);

  const firstResolve = f.loop.store.projects.resolveDecision({
    projectId: 'app',
    decisionId: decWithBiz.id,
    resolution: {
      kind: 'resolved',
      channel: 'dashboard',
      selectedOptionId: 'opt1',
      note: 'Approved from dashboard',
      actor: 'operator:web',
      at: 300,
    },
    responseIdempotencyKey: 'web:key-1',
    now: 300,
  });
  assert.equal(firstResolve.duplicate, false);
  assert.equal(firstResolve.decision.status, 'resolved');

  const duplicateResolve = f.loop.store.projects.resolveDecision({
    projectId: 'app',
    decisionId: decWithBiz.id,
    resolution: {
      kind: 'resolved',
      channel: 'dashboard',
      selectedOptionId: 'opt1',
      note: 'Approved from dashboard',
      actor: 'operator:web',
      at: 305,
    },
    responseIdempotencyKey: 'web:key-1',
    now: 305,
  });
  assert.equal(duplicateResolve.duplicate, true);
  assert.deepEqual(duplicateResolve.decision, firstResolve.decision);

  assert.throws(
    () => f.loop.store.projects.resolveDecision({
      projectId: 'app',
      decisionId: decWithBiz.id,
      resolution: {
        kind: 'resolved',
        channel: 'dashboard',
        selectedOptionId: 'opt2',
        note: 'Different option with same key',
        actor: 'operator:web',
        at: 310,
      },
      responseIdempotencyKey: 'web:key-1',
      now: 310,
    }),
    /Decision response idempotency conflict/,
  );

  assert.equal(f.loop.store.projects.openDecisionsByBusinessTask().size, 0);
});

test('workers cannot call request_decision or resolve_decision and only see decisions for their own business tasks', async t => {
  const f = await fixture(t);
  const w1 = await f.dispatchWithBusinessTask('disp-w1', 'goal-w1');
  const w2 = await f.dispatchWithBusinessTask('disp-w2', 'goal-w2');

  const d1 = requestReceiptSchema.parse(await f.action({
    action: 'request_decision',
    requestId: 'dec-for-w1',
    title: 'Decision for Worker 1',
    summary: 'Scoped to business task 1.',
    businessTaskId: w1.businessTaskId,
    options: [{ id: 'a', label: 'A' }],
    mirrorToFeishu: false,
  }));
  await f.action({
    action: 'request_decision',
    requestId: 'dec-for-w2',
    title: 'Decision for Worker 2',
    summary: 'Scoped to business task 2.',
    businessTaskId: w2.businessTaskId,
    options: [{ id: 'b', label: 'B' }],
    mirrorToFeishu: false,
  });
  await f.action({
    action: 'request_decision',
    requestId: 'dec-project-only',
    title: 'Project decision without business task',
    summary: 'Not linked to any worker.',
    options: [{ id: 'c', label: 'C' }],
    mirrorToFeishu: false,
  });

  await assert.rejects(
    f.rawAction({
      action: 'request_decision',
      requestId: 'worker-attempt-req',
      title: 'Worker cannot ask directly',
      summary: 'Forbidden.',
      options: [{ id: 'a', label: 'A' }],
    }, w1.taskId),
    z.ZodError,
  );
  await assert.rejects(
    f.rawAction({
      action: 'resolve_decision',
      requestId: 'worker-attempt-res',
      decisionId: d1.decision.id,
      outcome: 'dismissed',
      note: 'Worker cannot resolve.',
    }, w1.taskId),
    z.ZodError,
  );

  const w1Decisions = decisionsSectionSchema.parse(await f.action({ action: 'status', section: 'decisions' }, w1.taskId));
  assert.deepEqual(w1Decisions.items.map(item => item.id), [d1.decision.id]);
  assert.equal(w1Decisions.counts.openDecisions, 1);

  const w1Overview = overviewDecisionsSchema.parse(await f.action({ action: 'status', section: 'overview' }, w1.taskId));
  assert.equal(w1Overview.counts.openDecisions, 1);
  assert.equal(w1Overview.decisions, undefined);
});

test('AGY MCP and Codex dynamic tool JSON Schema generation cleanly includes decision actions for coordinator only', () => {
  const fullCoordinatorSchema = z.toJSONSchema(coordinatorToolCallSchema, { io: 'input' }) as Record<string, unknown>;
  const inputCoordinatorSchema = z.toJSONSchema(coordinatorActionSchema, { io: 'input' }) as Record<string, unknown>;
  const inputWorkerSchema = z.toJSONSchema(workerActionSchema, { io: 'input' }) as Record<string, unknown>;

  assert.ok(JSON.stringify(fullCoordinatorSchema).includes('"request_decision"'));
  assert.ok(JSON.stringify(fullCoordinatorSchema).includes('"resolve_decision"'));
  assert.ok(JSON.stringify(inputCoordinatorSchema).includes('"request_decision"'));
  assert.ok(JSON.stringify(inputCoordinatorSchema).includes('"resolve_decision"'));
  assert.equal(JSON.stringify(inputWorkerSchema).includes('"request_decision"'), false);
  assert.equal(JSON.stringify(inputWorkerSchema).includes('"resolve_decision"'), false);

  const agyCoordProjectTool = agyCoordinatorHostTools.find(tool => tool.name === 'project_action');
  const agyWorkerProjectTool = agyWorkerHostTools.find(tool => tool.name === 'project_action');
  assert.ok(agyCoordProjectTool && agyWorkerProjectTool);
  const agyCoordText = JSON.stringify(agyCoordProjectTool.inputSchema);
  const agyWorkerText = JSON.stringify(agyWorkerProjectTool.inputSchema);
  assert.ok(agyCoordText.includes('"request_decision"'));
  assert.ok(agyCoordText.includes('"resolve_decision"'));
  assert.ok(agyCoordText.includes('"decisions"'));
  assert.equal(agyWorkerText.includes('"request_decision"'), false);
  assert.equal(agyWorkerText.includes('"resolve_decision"'), false);
  assert.ok(agyWorkerText.includes('"decisions"'));
});
