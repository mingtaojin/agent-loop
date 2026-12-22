import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { FeishuAdapter } from '../src/adapters/feishu.js';
import { configSchema, loadConfig } from '../src/config.js';
import { ProjectStatusSurfaceReconciler } from '../src/control/status-surface-reconciler.js';
import { LiveExecution } from '../src/dashboard/live-execution.js';
import { ProjectDashboardReader } from '../src/dashboard/reader.js';
import { projectConfigSchema, type PendingRequest } from '../src/domain.js';
import { ControlPlaneStore } from '../src/storage/index.js';

const args = parseArgs({ options: { config: { type: 'string', default: 'config.json' } } });
process.loadEnvFile('.env');
const hostConfig = await loadConfig(args.values.config);
assert.ok(!hostConfig.feishu.userOpenId.startsWith('REPLACE_'), 'Pair the owner first');

const appId = z.string().min(1).parse(process.env[hostConfig.feishu.appIdEnv]);
const appSecret = z.string().min(1).parse(process.env[hostConfig.feishu.appSecretEnv]);
const adapter = new FeishuAdapter({ appId, appSecret, userOpenId: hostConfig.feishu.userOpenId });

const outDir = resolve('.scratch/verification', `status-surface-${Date.now()}`);
const tempDataDir = await mkdtemp(join(tmpdir(), 'agent-loop-live-ss-'));
await mkdir(outDir, { recursive: true });

const problems: Array<{ scope: string; error: string }> = [];
const evidence: Record<string, unknown> = {
  startedAt: new Date().toISOString(),
  steps: [],
};

const save = () => writeFile(join(outDir, 'result.json'), `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });

const store = new ControlPlaneStore(tempDataDir);
let clock = Date.now();
const testConfig = configSchema.parse({
  dataDir: tempDataDir,
  feishu: {
    userOpenId: hostConfig.feishu.userOpenId,
    statusSurface: {
      enabled: true,
      pinTopNotice: true,
      debounceMs: 500,
      minUpdateIntervalMs: 1_000,
      urgentDebounceMs: 200,
      activeElapsedRefreshMs: 60_000,
      rotateAfterDays: 12,
    },
  },
  execution: hostConfig.execution,
  projects: [{ id: 'verify-ss', name: 'OpenTest 联通验证', directory: tempDataDir, repositories: [] }],
});

const reconciler = new ProjectStatusSurfaceReconciler({
  config: testConfig,
  store,
  feishu: adapter,
  reader: new ProjectDashboardReader(store, new LiveExecution(), tempDataDir),
  reportProblem: (scope, error) => {
    problems.push({ scope, error: error instanceof Error ? error.message : String(error) });
  },
  now: () => clock,
});

try {
  const chatId = await adapter.ensureGroup({
    taskId: 'connectivity-check-v1',
    title: 'Agent Loop 联通验证',
    sourceUrl: 'https://github.com/crysound/OpenTest-Internal',
  });
  await adapter.verifyGroup(chatId);
  evidence.chatId = chatId;

  store.projects.ensureProjectRow(projectConfigSchema.parse({
    id: 'verify-ss',
    name: 'OpenTest 联通验证',
    directory: tempDataDir,
    repositories: [],
  }));
  const coord = store.actors.createCoordinator({
    id: 'coord-verify-ss',
    projectId: 'verify-ss',
    sourceId: 'project:verify-ss:coord',
    prompt: 'Coordinate verification.',
    contextDirectory: join(tempDataDir, 'coord'),
    skillPath: null,
  });
  store.actors.bindGroup(coord.id, chatId, clock);

  const workerProfile = hostConfig.execution.worker[0] ?? hostConfig.execution.coordinator;
  const addWorker = (index: number, prompt: string, status: 'running' | 'failed' | 'idle' | 'paused', reason: string | null = null) => {
    const w = store.actors.createWorker({
      id: `wk-verify-${index}`,
      projectId: 'verify-ss',
      sourceId: `worker:verify-ss:${index}`,
      prompt,
      dispatchedAt: clock - index * 120_000,
      dispatchRequestId: `req-verify-${index}`,
      dispatchedByActorId: coord.id,
      contextDirectory: join(tempDataDir, `wk-${index}`),
      skillPath: null,
      execution: workerProfile,
    });
    const cur = store.actors.task(w.id);
    cur.status = status;
    cur.executionStatus = status === 'running' ? 'running' : status === 'failed' ? 'failed' : 'idle';
    cur.reason = reason;
    cur.updatedAt = clock - index * 120_000;
    store.actors.saveTask(cur);
    return store.actors.task(w.id);
  };

  // Step 1: Urgent + Active + Pending (> 4 items so collapsible_panel is also exercised on real Feishu!)
  const w1 = addWorker(1, '#412 修复双路 ADC <48kHz> *漂移*', 'running');
  const req: PendingRequest = {
    id: 'req-live-verify',
    threadId: 'th-live-1',
    turnId: 'turn-live-1',
    connectionEpoch: 'ep-live-1',
    kind: 'approval',
    prompt: '请求执行 git push origin feature/v2.5.0（联通验证样本）',
    method: 'item/commandExecution/requestApproval',
    payload: {},
    isBlocking: true,
  };
  const w1Cur = store.actors.task(w1.id);
  w1Cur.requests = [req];
  store.actors.saveTask(w1Cur);
  store.outbox.enqueueApprovalCard({
    actorId: w1.id,
    request: req,
    chatId,
    groupGeneration: 0,
    ownerId: hostConfig.feishu.userOpenId,
  });

  const w2 = addWorker(2, '#418 批量波形导出超时', 'failed', '远端节点握手超时（已重试 3 次）');
  const w3 = addWorker(3, '#421 插件热更新回滚校验', 'running', '正在执行回归单测 42/58');
  const w4 = addWorker(4, '#427 频谱图轴标签重叠', 'running', '正在核对时间域图谱子类快照');
  const w5 = addWorker(5, '#409 校准增益单位别名', 'idle', '子 Worker 已交付，待验收归档');
  store.mailbox.scheduleReminder({
    id: 'rem-verify-1',
    projectId: 'verify-ss',
    taskId: coord.id,
    requestId: 'rem-req-1',
    dueAt: clock + 45 * 60_000,
    text: '复检夜间自动化回归流水线结果',
    createdAt: clock,
    status: 'scheduled',
  });

  await reconciler.reconcileProject('verify-ss');
  const afterStep1 = store.statusSurfaces.get('verify-ss');
  assert.ok(afterStep1?.cardId && afterStep1?.messageId, 'Step 1 must create card');
  assert.equal(afterStep1.pinnedMessageId, afterStep1.messageId, 'Step 1 must pin top notice with new permission');
  assert.equal(afterStep1.lastUrgencyTier, 'urgent');
  (evidence.steps as unknown[]).push({
    step: '1_provision_and_pin_urgent_with_collapsible_panel',
    cardId: afterStep1.cardId,
    messageId: afterStep1.messageId,
    pinnedMessageId: afterStep1.pinnedMessageId,
    sequence: afterStep1.sequence,
    tier: afterStep1.lastUrgencyTier,
  });
  await save();

  // Step 2: In-place silent update -> active tier (clear urgent items)
  clock += 2_000;
  for (const id of [w1.id, w2.id]) {
    const t = store.actors.task(id);
    t.requests = [];
    t.status = 'idle';
    t.executionStatus = 'completed';
    t.reason = null;
    store.actors.saveTask(t);
    store.actors.recordCompletion({
      operationId: `op-done-${id}`,
      taskId: id,
      projectId: 'verify-ss',
      callerId: coord.id,
      requestId: `req-done-${id}`,
      outcome: 'delivered',
      summary: 'Completed',
      deliveryReferences: [],
      inboxSequence: 0,
      pendingInputIds: [],
      at: clock,
    });
  }
  await reconciler.reconcileProject('verify-ss');
  const afterStep2 = store.statusSurfaces.get('verify-ss')!;
  assert.equal(afterStep2.cardId, afterStep1.cardId);
  assert.equal(afterStep2.sequence, 1);
  assert.equal(afterStep2.lastUrgencyTier, 'active');
  (evidence.steps as unknown[]).push({
    step: '2_in_place_update_active',
    cardId: afterStep2.cardId,
    sequence: afterStep2.sequence,
    tier: afterStep2.lastUrgencyTier,
  });
  await save();

  // Step 3: In-place silent convergence -> single-line calm green idle
  clock += 2_000;
  for (const id of [w3.id, w4.id, w5.id]) {
    const t = store.actors.task(id);
    t.status = 'idle';
    t.executionStatus = 'completed';
    t.reason = null;
    store.actors.saveTask(t);
    store.actors.recordCompletion({
      operationId: `op-done-${id}`,
      taskId: id,
      projectId: 'verify-ss',
      callerId: coord.id,
      requestId: `req-done-${id}`,
      outcome: 'delivered',
      summary: 'Completed',
      deliveryReferences: [],
      inboxSequence: 0,
      pendingInputIds: [],
      at: clock,
    });
  }
  store.mailbox.cancelReminder({ projectId: 'verify-ss', taskId: coord.id, reminderId: 'rem-verify-1' }, clock);
  await reconciler.reconcileProject('verify-ss');
  const afterStep3 = store.statusSurfaces.get('verify-ss')!;
  assert.equal(afterStep3.cardId, afterStep1.cardId);
  assert.equal(afterStep3.sequence, 2);
  assert.equal(afterStep3.lastUrgencyTier, 'idle');
  (evidence.steps as unknown[]).push({
    step: '3_in_place_converge_idle',
    cardId: afterStep3.cardId,
    sequence: afterStep3.sequence,
    tier: afterStep3.lastUrgencyTier,
  });
  await save();

  // Step 4: 12-day proactive rotation (new card + top notice switch + old card archived in-place)
  clock += 12 * 24 * 60 * 60 * 1000 + 60_000;
  await reconciler.reconcileProject('verify-ss');
  const afterStep4 = store.statusSurfaces.get('verify-ss')!;
  assert.notEqual(afterStep4.cardId, afterStep1.cardId, 'Step 4 must rotate to a new card entity');
  assert.equal(afterStep4.pinnedMessageId, afterStep4.messageId, 'Step 4 must re-pin new card');
  assert.equal(afterStep4.sequence, 0, 'Step 4 must reset sequence to 0 on new card');
  assert.equal(problems.length, 0, `Expected zero runtime problems, got: ${JSON.stringify(problems)}`);
  (evidence.steps as unknown[]).push({
    step: '4_proactive_12day_rotation_and_archive_old_card',
    oldCardId: afterStep1.cardId,
    newCardId: afterStep4.cardId,
    newMessageId: afterStep4.messageId,
    pinnedMessageId: afterStep4.pinnedMessageId,
    sequence: afterStep4.sequence,
  });

  evidence.problems = problems;
  evidence.result = 'passed';
} catch (error) {
  evidence.problems = problems;
  evidence.result = 'failed';
  evidence.error = error instanceof Error ? error.message : String(error);
  process.exitCode = 1;
} finally {
  await reconciler.close();
  await adapter.close();
  store.close();
  await rm(tempDataDir, { recursive: true, force: true });
  evidence.finishedAt = new Date().toISOString();
  await save();
  process.stdout.write(`${JSON.stringify({ result: evidence.result, evidence: join(outDir, 'result.json'), problems, error: evidence.error }, null, 2)}\n`);
}
