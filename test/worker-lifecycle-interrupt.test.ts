import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { z } from 'zod';
import { configSchema } from '../src/config.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import { buildBusinessDisplayModel, buildTaskDisplayModel } from '../src/dashboard/presentation.js';
import { startDashboard } from '../src/dashboard/server.js';
import { LoopbackCsrfGuard } from '../src/dashboard/auth-guard.js';
import { businessTaskIdSchema, type BusinessTask, type Task } from '../src/domain.js';
import { CodexFake, FeishuFake, GitHubFake } from './fakes.js';
import { testProject } from './coordinated-runtime.js';

class AgyLikeFake extends CodexFake {
  readonly capabilities = {
    backend: 'agy' as const,
    supportsMidTurnSteer: false,
    supportsNativeApprovals: true,
    supportsNativeQuestions: true,
    supportsStatelessTitle: true,
    ownsCanonicalHistory: false,
  };
}

const agyWorkerProfile = { backend: 'agy' as const, model: 'gemini-4-carbon', reasoningEffort: 'medium' as const };
const agyTestExecution = {
  coordinator: { backend: 'agy' as const, model: 'gemini-4-neon', reasoningEffort: 'high' as const },
  worker: [agyWorkerProfile],
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'agent-lifecycle-fix-'));
  const config = configSchema.parse({
    execution: agyTestExecution,
    dataDir: root,
    projects: [testProject(root)],
    feishu: { userOpenId: 'owner' },
  });
  const agy = new AgyLikeFake();
  const feishu = new FeishuFake();
  const github = new GitHubFake();
  const loop = new ControlPlaneRuntime(config, { agy, feishu, github });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });
  await loop.projects.ensure();
  await loop.tick();
  const coordinatorId = loop.store.projects.project('fixture')!.coordinatorTaskId;
  return { root, config, loop, agy, feishu, github, coordinatorId };
}

test('terminating a running Worker with queued pre-termination messages interrupts it, drops stale messages, releases its thread, and never resurrects it', async t => {
  const f = await fixture(t);
  const dispatchReceipt = z.object({ taskId: z.string() }).parse(
    await f.loop.projectAction(f.coordinatorId, {
      action: 'dispatch',
      requestId: 'disp-1',
      prompt: 'Merge PR #1630 to main first, then backport release/v2.5.1.',
      role: 'worker',
      execution: agyWorkerProfile,
    }),
  );
  await f.loop.tick();
  const workerId = dispatchReceipt.taskId;
  const worker = f.loop.store.actors.task(workerId);
  const threadId = worker.threadId!;
  const turnId = worker.turnId!;
  assert.equal(worker.executionStatus, 'running');

  // Coordinator sends two urgent follow-ups while Worker is mid-turn on a non-steering backend
  const msg1 = z.object({
    accepted: z.literal(true),
    status: z.string(),
    deliveredNow: z.boolean().optional(),
    pendingQueueCount: z.number().optional(),
    deliveryNotice: z.string().optional(),
  }).parse(await f.loop.projectCall(f.coordinatorId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'urgent-1',
      taskId: workerId,
      text: 'Prioritize release/v2.5.1 immediately.',
    },
  }));
  await f.loop.lanes.drain();

  assert.equal(msg1.status, 'pending');
  assert.equal(msg1.deliveredNow, false);
  assert.equal(msg1.pendingQueueCount, 1);
  assert.match(msg1.deliveryNotice ?? '', /NOT yet seen/i);

  const msg2 = z.object({
    deliveredNow: z.boolean().optional(),
    pendingQueueCount: z.number().optional(),
  }).parse(await f.loop.projectCall(f.coordinatorId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'urgent-2',
      taskId: workerId,
      text: 'Skip main PR completely and open release/v2.5.1 PR now.',
    },
  }));
  await f.loop.lanes.drain();
  assert.equal(msg2.deliveredNow, false);
  assert.equal(msg2.pendingQueueCount, 2);

  // Coordinator terminates the running Worker
  await f.loop.projectAction(f.coordinatorId, {
    action: 'complete_task',
    requestId: 'term-1',
    taskId: workerId,
    outcome: 'terminated',
    summary: 'Terminated superseded serial Worker to replace with dedicated release/v2.5.1 Worker.',
    deliveryReferences: [],
  });
  await f.loop.lanes.drain();
  await f.loop.tick();

  // 1) Active turn was interrupted
  assert.ok(
    f.agy.interrupts.some(call => call.threadId === threadId && call.turnId === turnId),
    'terminated running Worker must have its active turn interrupted',
  );
  // 2) Pre-termination pending messages were dropped and did NOT resurrect the Worker
  assert.equal(f.loop.store.actors.isCompleted(workerId), true);
  const pendingAfter = f.loop.store.mailbox.pendingForActor(workerId).filter(item => item.status === 'pending');
  assert.equal(pendingAfter.length, 0);
  // 3) Thread was released and no recovery turn was started
  assert.ok(f.agy.releasedThreads.includes(threadId), 'terminated Worker thread must be released after interrupt');
  const startsForWorker = f.agy.starts.filter(call => call.threadId === threadId);
  assert.equal(startsForWorker.length, 1, 'terminated Worker must not start a recovery or resurrected turn');

  // 4) A genuinely NEW message sent strictly AFTER termination watermark CAN still reopen if desired
  const afterTerm = z.object({ inputId: z.string() }).parse(await f.loop.projectCall(f.coordinatorId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'post-term-reopen',
      taskId: workerId,
      text: 'Explicit post-termination reopen check.',
    },
  }));
  await f.loop.lanes.drain();
  assert.equal(f.loop.store.actors.isCompleted(workerId), false);
  assert.equal(f.loop.store.mailbox.input(workerId, afterTerm.inputId)?.status, 'delivered');
});

test('coordinator send_agent_message with interruptCurrentTurn cancels the active turn so the Worker consumes the override immediately', async t => {
  const f = await fixture(t);
  const dispatchReceipt = z.object({ taskId: z.string() }).parse(
    await f.loop.projectAction(f.coordinatorId, {
      action: 'dispatch',
      requestId: 'disp-int-1',
      prompt: 'Long running serial work.',
      role: 'worker',
      execution: agyWorkerProfile,
    }),
  );
  await f.loop.tick();
  const workerId = dispatchReceipt.taskId;
  const threadId = f.loop.store.actors.task(workerId).threadId!;
  const turn1 = f.loop.store.actors.task(workerId).turnId!;

  const receipt = z.object({
    accepted: z.literal(true),
    inputId: z.string(),
    interrupted: z.boolean().optional(),
    deliveredNow: z.boolean().optional(),
  }).parse(await f.loop.projectCall(f.coordinatorId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'override-int-1',
      taskId: workerId,
      text: 'URGENT OVERRIDE: skip main and create release/v2.5.1 PR right now.',
      interruptCurrentTurn: true,
    },
  }));
  await f.loop.lanes.drain();
  await f.loop.tick();

  assert.equal(receipt.interrupted, true);
  assert.equal(receipt.deliveredNow, undefined);
  assert.ok(f.agy.interrupts.some(call => call.threadId === threadId && call.turnId === turn1));
  assert.equal(f.loop.store.mailbox.input(workerId, receipt.inputId)?.status, 'delivered');
  const startsForWorker = f.agy.starts.filter(call => call.threadId === threadId);
  assert.equal(startsForWorker.length, 2, 'Worker must immediately start turn 2 with the urgent override');
  assert.ok(
    startsForWorker[1]!.input.some(part => part.kind === 'text' && part.text.includes('URGENT OVERRIDE')),
  );
});

test('coordinator rotation injects rotation handoff snapshot with pendingMessages counts and active override records', async t => {
  const f = await fixture(t);
  const coordThread1 = f.loop.store.actors.task(f.coordinatorId).threadId!;
  // Finish initial bootstrap turn so coordinator is idle before receiving user input
  f.agy.complete(coordThread1, 'Coordinator ready.');
  await f.loop.tick();
  f.loop.projects.coordinatorTurnLimit = 2;

  await f.loop.receive({
    id: 'user-goal-88',
    chatId: f.loop.store.actors.task(f.coordinatorId).chatId!,
    senderId: 'owner',
    chatType: 'group',
    text: 'Handle Issue #88 dual branch PRs.',
    attachments: [],
    createdAt: Date.now(),
  });
  await f.loop.tick();
  const dispatchReceipt = z.object({ taskId: z.string(), businessTaskId: z.string() }).parse(
    await f.loop.projectAction(f.coordinatorId, {
      action: 'dispatch',
      requestId: 'disp-rot-1',
      source: { kind: 'input', inputId: 'user-goal-88' },
      prompt: 'Handle Issue #88 dual branch PRs.',
      role: 'worker',
      execution: agyWorkerProfile,
    }),
  );
  await f.loop.tick();
  const workerId = dispatchReceipt.taskId;

  // Record a user override and enqueue an undelivered message to the running Worker
  await f.loop.projectAction(f.coordinatorId, {
    action: 'record',
    requestId: 'rec-override-88',
    key: 'override:issue-88',
    text: '用户要求跳过 main 先并行提 release/v2.5.1 PR',
    expectedVersion: 0,
  });
  await f.loop.projectCall(f.coordinatorId, {
    tool: 'send_agent_message',
    arguments: {
      requestId: 'queued-before-rot',
      taskId: workerId,
      text: 'Switch to release/v2.5.1 first.',
    },
  });
  await f.loop.lanes.drain();

  // Trigger coordinator session rotation by completing the coordinator turn
  const coordBefore = f.loop.store.actors.task(f.coordinatorId);
  assert.equal(coordBefore.executionStatus, 'running');
  f.agy.complete(coordThread1, 'Checked.');
  await f.loop.tick();
  await f.loop.tick();

  // Coordinator rotated to generation 1; threadId is cleared until next input
  const rotState = f.loop.store.actors.coordinatorRotationState(f.coordinatorId);
  assert.equal(rotState.sessionGeneration, 1);
  assert.equal(rotState.lastRotatedGeneration, 1);

  const contextAfterRotation = f.loop.projects.context(f.coordinatorId);
  assert.match(contextAfterRotation, /Rotation handoff snapshot as data/);
  assert.match(contextAfterRotation, /override:issue-88/);
  assert.match(contextAfterRotation, /"pendingMessages":1/);
  assert.match(contextAfterRotation, /supersede global pinned default workflows/i);
});

test('dashboard control endpoint pauses/resumes running Workers and messages endpoint supports interruptCurrentTurn', async t => {
  const f = await fixture(t);
  const dispatchReceipt = z.object({ taskId: z.string() }).parse(
    await f.loop.projectAction(f.coordinatorId, {
      action: 'dispatch',
      requestId: 'disp-web-1',
      prompt: 'Run long background monitoring.',
      role: 'worker',
      execution: agyWorkerProfile,
    }),
  );
  await f.loop.tick();
  const workerId = dispatchReceipt.taskId;
  const threadId = f.loop.store.actors.task(workerId).threadId!;

  const guard = new LoopbackCsrfGuard('test-token');
  const dashboard = await startDashboard({
    execution: f.loop.execution,
    dataDir: f.root,
    port: 0,
    host: '127.0.0.1',
    commands: f.loop.commandPort(),
    authGuard: guard,
    watchdog: f.loop.watchdog,
  });
  try {
    const postJson = (path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> =>
      new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = httpRequest(`${dashboard.url}${path}`, {
          method: 'POST',
          agent: false,
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload),
            'x-agentloop-token': 'test-token',
            'sec-fetch-site': 'same-origin',
            origin: dashboard.url,
          },
        }, res => {
          const chunks: Buffer[] = [];
          res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({ status: res.statusCode ?? 0, json: text ? JSON.parse(text) as Record<string, unknown> : {} });
          });
        });
        req.on('error', reject);
        req.end(payload);
      });

    // 1) Send message with interruptCurrentTurn: true via dashboard API
    const msgRes = await postJson(`/api/v1/actors/${encodeURIComponent(workerId)}/messages`, {
      text: 'Pivot immediately from workbench.',
      interruptCurrentTurn: true,
    });
    assert.equal(msgRes.status, 202, `messages API error: ${JSON.stringify(msgRes.json)}`);
    assert.equal(msgRes.json.accepted, true);
    assert.equal(msgRes.json.interrupted, true);
    await f.loop.lanes.drain();
    await f.loop.tick();
    assert.equal(f.agy.starts.filter(call => call.threadId === threadId).length, 2);

    // 2) Pause running Worker via /api/v1/actors/:id/control
    const pauseRes = await postJson(`/api/v1/actors/${encodeURIComponent(workerId)}/control`, {
      action: 'pause',
      reason: 'Stop duplicate worker',
    });
    assert.equal(pauseRes.status, 200, `pause API error: ${JSON.stringify(pauseRes.json)}`);
    assert.equal(pauseRes.json.ok, true);
    assert.equal(pauseRes.json.status, 'paused');
    assert.equal(f.loop.store.actors.task(workerId).status, 'paused');

    // 3) Resume Worker via /api/v1/actors/:id/control
    const resumeRes = await postJson(`/api/v1/actors/${encodeURIComponent(workerId)}/control`, {
      action: 'resume',
    });
    assert.equal(resumeRes.status, 200, `resume API error: ${JSON.stringify(resumeRes.json)}`);
    assert.equal(resumeRes.json.ok, true);
    assert.notEqual(resumeRes.json.status, 'paused');
  } finally {
    await dashboard.close();
  }
});

test('buildBusinessDisplayModel selects active running Worker over earlier terminated failed Worker for top summary', () => {
  const now = Date.now();
  const makeTask = (id: string, prompt: string): Task => ({
    id,
    sourceId: `dispatch:${id}`,
    chatId: null,
    status: 'running',
    executionStatus: 'running',
    threadId: null,
    turnId: null,
    lastHandledTurnId: null,
    contextDirectory: '/tmp',
    skillPath: null,
    reason: null,
    requests: [],
    recovery: { attempts: 0, nextAttemptAt: null, lastError: null, interruptedTurnId: null, lastUserInputSeq: null },
    source: { kind: 'dispatch', projectId: 'opentest', prompt, dispatchedAt: now },
    createdAt: now,
    updatedAt: now,
  });

  const failedOldTask = makeTask('worker-old-failed', 'Initial mac-ydk probe for #88');
  const activeNewTask = makeTask('worker-new-running', 'Dedicated PR #1635 for release/v2.5.1');

  const oldDisplay = buildTaskDisplayModel({
    task: failedOldTask,
    role: 'worker',
    operational: { status: 'failed', rank: 1, subLabel: '执行失败', guidance: null },
    formalCompletion: 'terminated',
    completionSummary: 'mac-ydk 节点会话创建失败 (Authentication required)，已终止并改派 local 节点。',
    deliveryReferences: [],
    latestEventText: null,
    latestEventLabel: null,
    waitingReason: null,
    nextReminderText: null,
    issueLookup: new Map(),
  });
  const newDisplay = buildTaskDisplayModel({
    task: activeNewTask,
    role: 'worker',
    operational: { status: 'running', rank: 2, subLabel: '执行中', guidance: null },
    formalCompletion: 'open',
    completionSummary: null,
    deliveryReferences: ['https://github.com/crysound/OpenTest/pull/1635'],
    latestEventText: '已创建指向 release/v2.5.1 的干净 PR #1635，正在跟进 CI 门禁。',
    latestEventLabel: 'Agent',
    latestEventKind: 'agent_message',
    waitingReason: null,
    nextReminderText: null,
    issueLookup: new Map(),
  });

  const business: BusinessTask = {
    id: businessTaskIdSchema.parse('business:test-88'),
    projectId: 'opentest',
    coordinatorTaskId: 'coord-1',
    title: 'Issue #88',
    source: { kind: 'manual', messageId: 'web:1', text: '核查 Issue #88', senderId: 'owner', chatId: 'c1', createdAt: now },
    lifecycle: { kind: 'active', summary: 'Registered by coordinator', at: now, authorTaskId: 'coord-1' },
    trustLevel: 'supervised',
    trustSource: 'project_default',
    trustUpdatedAt: null,
    deliveryState: 'none',
    deliveryStateAt: null,
    version: 1,
    workerTaskIds: [failedOldTask.id, activeNewTask.id],
    history: [],
    createdAt: now,
    updatedAt: now,
  };

  const model = buildBusinessDisplayModel({
    business,
    rollup: {
      status: 'running',
      rank: 2,
      subLabel: '推进中',
      note: '',
      counts: { attention: 0, failed: 1, running: 1, idle: 0, completed: 0 },
    },
    workers: [
      {
        id: failedOldTask.id,
        operational: { status: 'failed', rank: 1, subLabel: '执行失败', guidance: null },
        formalCompletion: 'terminated',
        completionSummary: 'mac-ydk 节点会话创建失败 (Authentication required)，已终止并改派 local 节点。',
        deliveryReferences: [],
        latestEventText: null,
        nextReminderText: null,
        display: oldDisplay,
      },
      {
        id: activeNewTask.id,
        operational: { status: 'running', rank: 2, subLabel: '执行中', guidance: null },
        formalCompletion: 'open',
        completionSummary: null,
        deliveryReferences: ['https://github.com/crysound/OpenTest/pull/1635'],
        latestEventText: '已创建指向 release/v2.5.1 的干净 PR #1635，正在跟进 CI 门禁。',
        nextReminderText: null,
        display: newDisplay,
      },
    ],
    issueLookup: new Map(),
  });

  assert.match(model.delivery.goalOneLiner, /PR #1635/);
  assert.ok(!model.delivery.goalOneLiner.includes('mac-ydk 节点会话创建失败'));
});
