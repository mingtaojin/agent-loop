import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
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
  coordinatorToolCallSchema,
  manageDecisionArgsSchema,
  projectToolCallSchema,
  workerToolCallSchema,
  type ProjectToolCallInput,
} from '../src/tools.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testExecution } from './test-config.js';

const requestReceiptSchema = z.strictObject({
  accepted: z.literal(true),
  mirrored: z.boolean(),
  groupNotice: z.string().min(1),
  decision: projectDecisionSchema,
});

const resolveReceiptSchema = z.strictObject({
  accepted: z.literal(true),
  decision: projectDecisionSchema,
});

const activeBoardDecisionsSchema = z.object({
  view: z.literal('active'),
  projectLevelOpenDecisions: z.array(z.object({
    id: decisionIdSchema,
    title: z.string(),
    summary: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string(), description: z.string().optional(), recommended: z.boolean().optional() })),
    createdAt: z.number(),
  })),
  items: z.array(z.object({
    id: businessTaskIdSchema,
    openDecisions: z.array(z.object({
      id: decisionIdSchema,
      title: z.string(),
    })),
  })),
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
  const call = (value: ProjectToolCallInput, caller = coordinator()) =>
    loop.projectCall(caller, projectToolCallSchema.parse(value));
  const rawCall = (value: unknown, caller = coordinator()) =>
    loop.projects.call(caller, value);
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
    return z.object({ taskId: z.string(), businessTaskId: businessTaskIdSchema }).parse(await call({
      tool: 'manage_worker',
      arguments: {
        action: 'dispatch',
        requestId,
        title: `Execute ${requestId}`,
        prompt: `Execute ${requestId}`,
        execution: testExecution.worker,
        newTask: {
          title: `Goal for ${goalId}`,
          source: { kind: 'user_input', inputId: goalId },
        },
      },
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
    call,
    rawCall,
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

test('coordinator manage_decision request persists, mirrors to Feishu immediately, is idempotent, and surfaces in board and context', async t => {
  const f = await fixture(t);
  const coordId = f.coordinator();
  const coordChatId = f.loop.store.actors.task(coordId).chatId;
  assert.ok(coordChatId, 'coordinator must have a bound project group after tick');
  const sentBefore = f.feishu.sent.length;

  const requestCall = {
    tool: 'manage_decision' as const,
    arguments: {
      action: 'request' as const,
      requestId: 'dec-rollout-1',
      title: '确认发布窗口',
      summary: '需要拍板本次数据库升级是在今晚灰度还是周一全量发布。',
      options: [
        { id: 'canary', label: '今晚灰度发布', description: '先覆盖 10% 节点', recommended: true },
        { id: 'monday', label: '周一全量发布' },
      ],
      mirrorToFeishu: true,
    },
  } satisfies ProjectToolCallInput;

  const first = requestReceiptSchema.parse(await f.call(requestCall));
  assert.equal(first.mirrored, true);
  assert.match(first.groupNotice, /already mirrored/i);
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

  const retry = requestReceiptSchema.parse(await f.call(requestCall));
  assert.deepEqual(retry, first);
  await f.waitForFlushes();
  assert.equal(f.feishu.sent.slice(sentBefore).filter(item => item.chatId === coordChatId).length, 1, 'idempotent retry must not send duplicate Feishu message');

  await assert.rejects(
    f.call({
      tool: 'manage_decision',
      arguments: { ...requestCall.arguments, title: '不同标题冲突' },
    }),
    /different|conflict|already/i,
  );

  const noMirror = requestReceiptSchema.parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-silent-2',
      title: '内部配置确认',
      summary: '无需群推送，仅工作台记录。',
      options: [{ id: 'keep', label: '保持默认' }],
      mirrorToFeishu: false,
    },
  }));
  assert.equal(noMirror.mirrored, false);
  assert.match(noMirror.groupNotice, /not mirrored/i);
  await f.waitForFlushes();
  assert.equal(f.feishu.sent.slice(sentBefore).filter(item => item.chatId === coordChatId).length, 1);

  const activeBoard = activeBoardDecisionsSchema.parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'active', status: 'active', offset: 0, limit: 20 },
  }));
  assert.deepEqual(activeBoard.projectLevelOpenDecisions.map(d => d.id), [first.decision.id, noMirror.decision.id]);

  const context = f.loop.projects.context(coordId);
  assert.match(context, /等待用户回复的未决人工决策（数据）：/);
  assert.ok(context.includes(first.decision.id));
  assert.ok(context.includes('确认发布窗口'));

  await f.restart();
  assert.equal(f.loop.store.projects.getDecision('app', first.decision.id).title, '确认发布窗口');
});

test('coordinator manage_decision resolve closes decisions as resolved or dismissed, validates options and idempotency, and clears open context', async t => {
  const f = await fixture(t);
  const coordId = f.coordinator();

  const createdA = requestReceiptSchema.parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-a',
      title: '选择日志格式',
      summary: '需要确认日志结构。',
      options: [
        { id: 'json', label: '结构化 JSON', recommended: true },
        { id: 'text', label: '纯文本' },
      ],
      mirrorToFeishu: false,
    },
  }));
  const createdB = requestReceiptSchema.parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-b',
      title: '临时方案确认',
      summary: '若需求取消则可关闭。',
      options: [{ id: 'yes', label: '执行' }],
      mirrorToFeishu: false,
    },
  }));

  await assert.rejects(
    f.call({
      tool: 'manage_decision',
      arguments: {
        action: 'resolve',
        requestId: 'res-invalid-opt',
        decisionId: createdA.decision.id,
        outcome: 'resolved',
        selectedOptionId: 'missing-option',
        note: 'User chose invalid option.',
      },
    }),
    /Selected decision option does not exist/,
  );

  await assert.rejects(
    f.call({
      tool: 'manage_decision',
      arguments: {
        action: 'resolve',
        requestId: 'res-dismiss-with-opt',
        decisionId: createdB.decision.id,
        outcome: 'dismissed',
        selectedOptionId: 'yes',
        note: 'Should not allow option id on dismiss.',
      },
    }),
    /Dismissed decision cannot specify selectedOptionId/,
  );

  const resolveCall: ProjectToolCallInput = {
    tool: 'manage_decision',
    arguments: {
      action: 'resolve',
      requestId: 'res-a-1',
      decisionId: createdA.decision.id,
      outcome: 'resolved',
      selectedOptionId: 'json',
      note: '用户在群里确认采用 JSON 格式。',
    },
  };
  const resolvedA = resolveReceiptSchema.parse(await f.call(resolveCall));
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

  const retryResolve = resolveReceiptSchema.parse(await f.call(resolveCall));
  assert.deepEqual(retryResolve, resolvedA);

  await assert.rejects(
    f.call({
      tool: 'manage_decision',
      arguments: {
        action: 'resolve',
        requestId: 'res-a-second',
        decisionId: createdA.decision.id,
        outcome: 'resolved',
        selectedOptionId: 'text',
        note: '尝试二次修改已关闭决策。',
      },
    }),
    /Decision is already closed/,
  );

  const dismissedB = resolveReceiptSchema.parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'resolve',
      requestId: 'res-b-1',
      decisionId: createdB.decision.id,
      outcome: 'dismissed',
      note: '需求已取消，决策不再适用。',
    },
  }));
  assert.equal(dismissedB.decision.status, 'dismissed');
  assert.equal(dismissedB.decision.resolution?.kind, 'dismissed');
  if (dismissedB.decision.resolution?.kind === 'dismissed') {
    assert.equal(dismissedB.decision.resolution.reason, '需求已取消，决策不再适用。');
  }

  const context = f.loop.projects.context(coordId);
  assert.equal(context.includes(createdA.decision.id), false);
  assert.equal(context.includes(createdB.decision.id), false);
  assert.match(context, /等待用户回复的未决人工决策（数据）：\[\]/);

  const activeBoard = activeBoardDecisionsSchema.parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'active', status: 'active', offset: 0, limit: 20 },
  }));
  assert.deepEqual(activeBoard.projectLevelOpenDecisions, []);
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

test('workers cannot call manage_decision and my_task only exposes resolved decisions for their own business task', async t => {
  const f = await fixture(t);
  const w1 = await f.dispatchWithBusinessTask('disp-w1', 'goal-w1');
  const w2 = await f.dispatchWithBusinessTask('disp-w2', 'goal-w2');

  const d1 = requestReceiptSchema.parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-for-w1',
      title: 'Decision for Worker 1',
      summary: 'Scoped to business task 1.',
      businessTaskId: w1.businessTaskId,
      options: [{ id: 'a', label: 'A' }],
      mirrorToFeishu: false,
    },
  }));
  const d2 = requestReceiptSchema.parse(await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-for-w2',
      title: 'Decision for Worker 2',
      summary: 'Scoped to business task 2.',
      businessTaskId: w2.businessTaskId,
      options: [{ id: 'b', label: 'B' }],
      mirrorToFeishu: false,
    },
  }));
  await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-project-only',
      title: 'Project decision without business task',
      summary: 'Not linked to any worker.',
      options: [{ id: 'c', label: 'C' }],
      mirrorToFeishu: false,
    },
  });

  await assert.rejects(
    f.rawCall({
      tool: 'manage_decision',
      arguments: {
        action: 'request',
        requestId: 'worker-attempt-req',
        title: 'Worker cannot ask directly',
        summary: 'Forbidden.',
        options: [{ id: 'a', label: 'A' }],
      },
    }, w1.taskId),
    z.ZodError,
  );
  await assert.rejects(
    f.rawCall({
      tool: 'manage_decision',
      arguments: {
        action: 'resolve',
        requestId: 'worker-attempt-res',
        decisionId: d1.decision.id,
        outcome: 'dismissed',
        note: 'Worker cannot resolve.',
      },
    }, w1.taskId),
    z.ZodError,
  );

  // Resolve d1 and d2; worker 1 should see only d1 in my_task.resolvedDecisions
  await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'resolve',
      requestId: 'resolve-d1',
      decisionId: d1.decision.id,
      outcome: 'resolved',
      selectedOptionId: 'a',
      note: 'Use option A for W1.',
    },
  });
  await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'resolve',
      requestId: 'resolve-d2',
      decisionId: d2.decision.id,
      outcome: 'resolved',
      selectedOptionId: 'b',
      note: 'Use option B for W2.',
    },
  });

  const w1MyTask = z.object({
    resolvedDecisions: z.array(projectDecisionSchema),
  }).parse(await f.call({
    tool: 'project_board',
    arguments: { view: 'my_task', offset: 0, limit: 20 },
  }, w1.taskId));
  assert.deepEqual(w1MyTask.resolvedDecisions.map(item => item.id), [d1.decision.id]);
});

test('AGY MCP and Codex tool JSON Schema generation exposes 8 tools to coordinator (including manage_decision) and 3 tools to worker', () => {
  const fullCoordinatorSchema = z.toJSONSchema(coordinatorToolCallSchema, { io: 'input' }) as Record<string, unknown>;
  const fullWorkerSchema = z.toJSONSchema(workerToolCallSchema, { io: 'input' }) as Record<string, unknown>;
  const decisionSchema = z.toJSONSchema(manageDecisionArgsSchema, { io: 'input' }) as Record<string, unknown>;

  assert.ok(JSON.stringify(fullCoordinatorSchema).includes('"manage_decision"'));
  assert.ok(JSON.stringify(decisionSchema).includes('"request"'));
  assert.ok(JSON.stringify(decisionSchema).includes('"resolve"'));
  assert.equal(JSON.stringify(fullWorkerSchema).includes('"manage_decision"'), false);

  assert.equal(agyCoordinatorHostTools.length, 8);
  assert.equal(agyWorkerHostTools.length, 3);
  const agyCoordDecisionTool = agyCoordinatorHostTools.find(tool => tool.name === 'manage_decision');
  const agyWorkerDecisionTool = agyWorkerHostTools.find(tool => tool.name === 'manage_decision');
  assert.ok(agyCoordDecisionTool);
  assert.equal(agyWorkerDecisionTool, undefined);
  assert.ok(JSON.stringify(agyCoordDecisionTool.inputSchema).includes('"request"'));
  assert.ok(JSON.stringify(agyCoordDecisionTool.inputSchema).includes('"resolve"'));
  assert.equal(agyCoordinatorHostTools.some(tool => (tool.name as string) === 'project_action'), false);
  assert.equal(agyWorkerHostTools.some(tool => (tool.name as string) === 'project_action'), false);
});

test('manage_decision request receipt surfaces mirrored and groupNotice before decision to prevent duplicate group posts', async t => {
  const f = await fixture(t);

  const mirroredRaw = await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-receipt-mirrored',
      title: '确认默认镜像回执',
      summary: '验证默认 mirrorToFeishu=true 返回置顶的防重复提示。',
      options: [{ id: 'go', label: '继续', recommended: true }],
    },
  });
  const mirroredReceipt = z.strictObject({
    accepted: z.literal(true),
    mirrored: z.boolean(),
    groupNotice: z.string().min(1),
    decision: projectDecisionSchema,
  }).parse(mirroredRaw);
  assert.equal(mirroredReceipt.mirrored, true);
  assert.match(mirroredReceipt.groupNotice, /already mirrored/i);
  assert.match(mirroredReceipt.groupNotice, /do not call send_group_message/i);
  const mirroredKeys = Object.keys(JSON.parse(JSON.stringify(mirroredRaw)) as Record<string, unknown>);
  assert.ok(mirroredKeys.indexOf('mirrored') < mirroredKeys.indexOf('decision'));
  assert.ok(mirroredKeys.indexOf('groupNotice') < mirroredKeys.indexOf('decision'));

  const unmirroredRaw = await f.call({
    tool: 'manage_decision',
    arguments: {
      action: 'request',
      requestId: 'dec-receipt-unmirrored',
      title: '确认非镜像回执',
      summary: '验证显式 mirrorToFeishu=false 返回未镜像提示。',
      options: [{ id: 'hold', label: '暂缓' }],
      mirrorToFeishu: false,
    },
  });
  const unmirroredReceipt = z.strictObject({
    accepted: z.literal(true),
    mirrored: z.boolean(),
    groupNotice: z.string().min(1),
    decision: projectDecisionSchema,
  }).parse(unmirroredRaw);
  assert.equal(unmirroredReceipt.mirrored, false);
  assert.match(unmirroredReceipt.groupNotice, /not mirrored/i);
  const unmirroredKeys = Object.keys(JSON.parse(JSON.stringify(unmirroredRaw)) as Record<string, unknown>);
  assert.ok(unmirroredKeys.indexOf('mirrored') < unmirroredKeys.indexOf('decision'));
  assert.ok(unmirroredKeys.indexOf('groupNotice') < unmirroredKeys.indexOf('decision'));
});

test('manage_decision and send_group_message tool contracts and coordinator prompt forbid duplicate group messages for mirrored decisions', async () => {
  const decisionTool = agyCoordinatorHostTools.find(tool => tool.name === 'manage_decision');
  const groupTool = agyCoordinatorHostTools.find(tool => tool.name === 'send_group_message');
  assert.ok(decisionTool);
  assert.ok(groupTool);

  assert.doesNotMatch(decisionTool.description, /optional Feishu group mirroring/i);
  assert.match(decisionTool.description, /mirrorToFeishu\s*=\s*true|defaults?\s+to\s+true|by default/i);
  assert.match(decisionTool.description, /send_group_message/i);
  assert.match(decisionTool.description, /mirrorToFeishu\s*=\s*false/i);

  const schemaJson = JSON.stringify(decisionTool.inputSchema);
  assert.match(schemaJson, /mirrorToFeishu/);
  const variants = (decisionTool.inputSchema.anyOf ?? decisionTool.inputSchema.oneOf ?? []) as Array<{
    properties?: { action?: { const?: string }; mirrorToFeishu?: { description?: string; default?: unknown } };
  }>;
  const requestVariant = variants.find(variant => variant.properties?.action?.const === 'request');
  assert.ok(requestVariant?.properties?.mirrorToFeishu);
  assert.equal(requestVariant.properties.mirrorToFeishu.default, true);
  const mirrorDesc = requestVariant.properties.mirrorToFeishu.description ?? '';
  assert.match(mirrorDesc, /defaults?\s+to\s+true/i);
  assert.match(mirrorDesc, /send_group_message/i);
  assert.match(mirrorDesc, /false/i);

  assert.match(groupTool.description, /manage_decision/i);
  assert.match(groupTool.description, /mirrorToFeishu\s*=\s*false/i);

  const coordinatorPrompt = await readFile(new URL('../prompts/coordinator.md', import.meta.url), 'utf8');
  assert.match(coordinatorPrompt, /manage_decision\(action[=:]\s*"request"\)/);
  assert.match(coordinatorPrompt, /mirrorToFeishu\s*=\s*true/);
  assert.match(coordinatorPrompt, /mirrorToFeishu\s*=\s*false/);
  assert.match(coordinatorPrompt, /send_group_message/);
});
