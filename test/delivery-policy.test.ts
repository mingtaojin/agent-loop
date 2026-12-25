import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import {
  applyReloadableConfig,
  configSchema,
  ExecutionConfigWatcher,
  loadConfig,
} from '../src/config.js';
import { PromptAssembler, sha256Hex } from '../src/control/prompt-assembler.js';
import { ControlPlaneRuntime } from '../src/control/runtime.js';
import {
  buildDeliveryQueues,
  deliveryIssueLabelKey,
} from '../src/dashboard/delivery-queue.js';
import { createIntakeRulesController } from '../src/dashboard/intake-rules.js';
import { startDashboard } from '../src/dashboard/server.js';
import type { BusinessTaskCard, ProjectDashboard } from '../src/dashboard/reader.js';
import {
  DEFAULT_DELIVERY_POLICY,
  deliveryPolicySchema,
  extractTargetRepositoriesFromDeliveryReferences,
  formatDeliveryPolicyGuidance,
  projectConfigSchema,
  resolveRepoPrQuotaRule,
  type DeliveryPolicy,
} from '../src/domain.js';
import { CodexFake, FeishuFake, GitHubFake, issue } from './fakes.js';
import { testExecution } from './test-config.js';

async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(15);
  }
  assert.fail('Timed out waiting for condition');
}

function extractCsrfToken(html: string): string {
  const match = /<meta\s+name="agent-loop-local-token"\s+content="([^"]+)"/i.exec(html);
  assert.ok(match?.[1], 'Expected agent-loop-local-token meta tag');
  return match[1];
}

async function readSseUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (accumulated: string) => boolean,
  timeoutMs = 3_000,
): Promise<string> {
  const decoder = new TextDecoder();
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = Math.max(50, deadline - Date.now());
    const result = await Promise.race([
      reader.read(),
      new Promise<{ done: true; value: undefined }>(resolveTimeout => {
        setTimeout(() => resolveTimeout({ done: true, value: undefined }), remaining);
      }),
    ]);
    if (result.value) {
      accumulated += decoder.decode(result.value, { stream: true });
      if (predicate(accumulated)) return accumulated;
    }
    if (result.done) break;
  }
  return accumulated;
}

function makeFakeBusinessCard(overrides: Partial<BusinessTaskCard> & {
  id: BusinessTaskCard['id'];
  projectId: string;
  repository?: string;
  issueNumber?: number;
  workerUpdates?: Partial<BusinessTaskCard['workers'][number]>[];
}): BusinessTaskCard {
  const repo = overrides.repository ?? 'crysound/OpenTest';
  const issueNum = overrides.issueNumber ?? 101;
  const workers: BusinessTaskCard['workers'] = (overrides.workerUpdates ?? [{}]).map((w, index) => ({
    id: w.id ?? `worker-${overrides.id}-${index}`,
    title: w.title ?? `Fix #${issueNum}`,
    displayTitle: w.displayTitle ?? w.title ?? `Fix #${issueNum}`,
    role: 'worker',
    status: w.status ?? 'idle',
    executionStatus: w.executionStatus ?? 'completed',
    formalCompletion: w.formalCompletion ?? 'delivered',
    deliveryReady: w.deliveryReady ?? ((w.formalCompletion ?? 'delivered') === 'delivered'),
    createdAt: w.createdAt ?? (w.updatedAt ?? 1_000),
    completedAt: w.completedAt ?? ((w.formalCompletion ?? 'delivered') === 'open' ? null : (w.updatedAt ?? 1_000)),
    assignedInCurrentCycle: w.assignedInCurrentCycle ?? true,
    summary: w.summary ?? { kind: 'event', source: '最终回答', text: `Fixed #${issueNum}`, at: w.updatedAt ?? 1_000 },
    updatedAt: w.updatedAt ?? 1_000,
    threadNode: w.threadNode ?? 'local',
    execution: { backend: 'agy', node: 'local', model: 'gemini-4-neon', reasoningEffort: 'high', allowedEfforts: ['low', 'medium', 'high', 'xhigh'] },
    watchdog: w.watchdog ?? null,
    currentPlan: w.currentPlan ?? null,
    operational: w.operational ?? { status: 'completed', subLabel: '已交付', rank: 1, guidance: null },
    completionSummary: w.completionSummary ?? `Completed #${issueNum}`,
    deliveryReferences: w.deliveryReferences ?? [`OpenTest feature/v2.5.0 commit abc123${index}`],
  }));

  return {
    id: overrides.id,
    projectId: overrides.projectId,
    title: overrides.title ?? `Bug #${issueNum}`,
    source: overrides.source ?? {
      kind: 'issue',
      issueId: `issue-${issueNum}`,
      repository: repo,
      number: issueNum,
      url: `https://github.com/${repo}/issues/${issueNum}`,
      title: overrides.title ?? `Bug #${issueNum}`,
    },
    lifecycle: overrides.lifecycle ?? {
      kind: 'active',
      summary: 'Worker completed',
      at: 1_000,
      authorTaskId: 'coord-1',
    },
    version: 1,
    deliveryState: overrides.deliveryState ?? 'queued',
    deliveryStateAt: overrides.deliveryStateAt ?? null,
    trustLevel: overrides.trustLevel ?? 'auto',
    trustSource: 'project_default',
    openDecision: overrides.openDecision ?? null,
    recentDecisions: [],
    owner: { taskId: 'coord-1', title: 'Coordinator' },
    project: { id: overrides.projectId, name: 'OpenTest', directory: '/repo' },
    workers,
    counts: {
      taskStatus: { pending: 0, running: 0, idle: workers.length, paused: 0, failed: 0 },
      executionStatus: { unbound: 0, idle: 0, running: 0, completed: workers.length, interrupted: 0, failed: 0, unknown: 0 },
      formalCompletion: { open: 0, delivered: workers.length, terminated: 0 },
    },
    rollup: overrides.rollup ?? {
      status: 'idle',
      subLabel: '待验收归档',
      rank: 2,
      counts: { attention: 0, failed: 0, running: 0, idle: 0, completed: workers.length },
      note: '子 Worker 已完工',
      actionGuidance: null,
    },
    updatedAt: overrides.updatedAt ?? 1_000,
  };
}

test('deliveryPolicySchema provides backward-compatible defaults, enforces bounds and duplicate checks, and formats guidance', () => {
  const legacyProject = projectConfigSchema.parse({
    id: 'legacy',
    name: 'Legacy Project',
    directory: '/tmp/legacy',
    repositories: [],
  });
  assert.deepEqual(legacyProject.delivery, DEFAULT_DELIVERY_POLICY);
  assert.deepEqual(DEFAULT_DELIVERY_POLICY, {
    verification: {
      mode: 'batch',
      batchSize: 3,
      maxWaitMinutes: 10,
      targetPreference: 'auto',
      urgentLabels: ['P0', 'urgent', 'hotfix'],
      allowInvestigationRealDevice: true,
    },
    pr: {
      mode: 'batch',
      maxIssuesPerPr: 5,
      maxFilesPerPr: 25,
      maxLinesPerPr: 1200,
      splitCrossRepoIssues: true,
      openPrScope: 'all',
      openPrAuthors: [],
      excludeDraftPrs: true,
      repoOpenPrLimits: [],
    },
  });

  // Invalid bounds and duplicate checks are rejected
  assert.equal(deliveryPolicySchema.safeParse({ verification: { batchSize: 1 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ verification: { batchSize: 11 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ verification: { maxWaitMinutes: -1 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ verification: { maxWaitMinutes: 1441 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ verification: { urgentLabels: ['P0', 'p0'] } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ pr: { maxIssuesPerPr: 1 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ pr: { maxIssuesPerPr: 11 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ pr: { maxFilesPerPr: 0 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ pr: { maxLinesPerPr: 49 } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ pr: { repoOpenPrLimits: [{ repository: 'bad-repo', maxOpenPrs: 2 }] } }).success, false);
  assert.equal(deliveryPolicySchema.safeParse({ pr: { repoOpenPrLimits: [{ repository: 'org/repo', maxOpenPrs: 21 }] } }).success, false);
  assert.equal(
    deliveryPolicySchema.safeParse({
      pr: {
        repoOpenPrLimits: [
          { repository: 'crysound/OpenTest', maxOpenPrs: 2 },
          { repository: 'CrySound/opentest', maxOpenPrs: 3 },
        ],
      },
    }).success,
    false,
  );

  const custom: DeliveryPolicy = deliveryPolicySchema.parse({
    verification: {
      mode: 'batch',
      batchSize: 4,
      maxWaitMinutes: 15,
      targetPreference: 'remote_only',
      urgentLabels: ['P0', 'blocker'],
      allowInvestigationRealDevice: false,
    },
    pr: {
      mode: 'hybrid_on_quota',
      maxIssuesPerPr: 6,
      maxFilesPerPr: 30,
      maxLinesPerPr: 1500,
      splitCrossRepoIssues: true,
      repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }],
    },
  });
  const guidance = formatDeliveryPolicyGuidance(custom);
  assert.match(guidance, /batchSize|4/);
  assert.match(guidance, /15m/);
  assert.match(guidance, /remote_only/);
  assert.match(guidance, /P0, blocker/);
  assert.match(guidance, /allowInvestigationRealDevice=false/);
  assert.match(guidance, /hybrid_on_quota/);
  assert.match(guidance, /crysound\/OpenTest:2/);
  assert.match(guidance, /maxIssuesPerPr=6/);
  assert.match(guidance, /Refs #N/);

  const defaultAutoGuidance = formatDeliveryPolicyGuidance(DEFAULT_DELIVERY_POLICY);
  assert.match(defaultAutoGuidance, /auto-deploy-ctl/);
  assert.match(defaultAutoGuidance, /test-high/);
  assert.match(defaultAutoGuidance, /last-resort fallback/);
});

test('applyReloadableConfig and ExecutionConfigWatcher hot-reload delivery and instructions without duplicate notifications', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-delivery-watch-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  const writeCfg = (batchSize: number, instructions: string) => writeFile(configPath, JSON.stringify({
    dataDir: './data',
    execution: testExecution,
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'proj',
      name: 'Demo',
      directory: './workspace',
      instructions,
      repositories: [{ name: 'example/project' }],
      delivery: {
        verification: { batchSize },
      },
    }],
  }, null, 2));

  await writeCfg(3, 'Instruction v1');
  const target = await loadConfig(configPath);
  const reloadedEvents: Array<{ deliveryChangedProjectIds: string[]; instructionsChangedProjectIds: string[] }> = [];
  const diagnostics: unknown[] = [];
  const watcher = new ExecutionConfigWatcher(
    configPath,
    target,
    err => diagnostics.push(err),
    changes => reloadedEvents.push(changes),
  );
  watcher.start();
  t.after(() => watcher.close());

  // External edit to delivery and instructions triggers onReloaded once
  await writeCfg(5, 'Instruction v2');
  await waitFor(() =>
    target.projects[0]?.delivery.verification.batchSize === 5
    && target.projects[0]?.instructions === 'Instruction v2'
    && reloadedEvents.length === 1,
  );
  assert.deepEqual(reloadedEvents[0], {
    deliveryChangedProjectIds: ['proj'],
    instructionsChangedProjectIds: ['proj'],
  });
  assert.equal(diagnostics.length, 0);

  // If already applied in-memory before watcher fires, applyReloadableConfig reports no diff
  const nextSame = await loadConfig(configPath);
  const diff = applyReloadableConfig(target, nextSame);
  assert.deepEqual(diff, { deliveryChangedProjectIds: [], instructionsChangedProjectIds: [] });
});

test('PromptAssembler detects hash drift when delivery policy changes and re-delivers updated instructions', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-delivery-prompt-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const config = configSchema.parse({
    dataDir: join(root, 'data'),
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'proj',
      name: 'Prompt Drift Project',
      directory: projectDir,
      repositories: [{ name: 'example/repo' }],
    }],
  });

  const codex = new CodexFake();
  const runtime = new ControlPlaneRuntime(config, {
    github: new GitHubFake(),
    feishu: new FeishuFake(),
    codex,
  });
  t.after(async () => {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  await runtime.projects.ensure();
  await runtime.tick();

  const coordId = runtime.store.projects.routing('proj')!.coordinatorTaskId;
  let coord = runtime.store.actors.task(coordId);
  assert.ok(coord.threadId);
  assert.ok(codex.created.some(entry => entry.instructions.includes('Project delivery policy as data:')));

  const assembler = new PromptAssembler(
    config,
    runtime.store,
    runtime.executionRouter,
    runtime.projects,
    () => undefined,
  );
  assert.equal(await assembler.pendingInstructionsUpdate(coord), null);

  // Hot-reload delivery policy in memory
  const updatedConfig = configSchema.parse({
    ...config,
    projects: [{
      ...config.projects[0]!,
      delivery: {
        verification: { mode: 'manual', targetPreference: 'remote_only', batchSize: 4 },
        pr: { mode: 'hybrid_on_quota', repoOpenPrLimits: [{ repository: 'example/repo', maxOpenPrs: 2 }] },
      },
    }],
  });
  const changes = applyReloadableConfig(config, updatedConfig);
  assert.deepEqual(changes.deliveryChangedProjectIds, ['proj']);

  coord = runtime.store.actors.task(coordId);
  const pending = await assembler.pendingInstructionsUpdate(coord);
  assert.ok(pending, 'Expected pending instructions update after delivery policy change');
  assert.match(pending.text, /"mode":"manual"/);
  assert.match(pending.text, /"targetPreference":"remote_only"/);
  assert.match(pending.text, /hybrid_on_quota/);
  assert.equal(pending.hash, sha256Hex(pending.text));

  // Notifying coordinator triggers mailbox + turn delivery carrying the updated instructions
  const notified = await runtime.notifyDeliveryPolicyUpdated('proj', config.projects[0]!.delivery);
  assert.equal(notified, true);
  await waitFor(() =>
    [...codex.steers, ...codex.starts].some(call =>
      call.threadId === coord.threadId
      && call.input.some(part => part.kind === 'text' && part.text.includes('"targetPreference":"remote_only"')),
    ),
  );
  assert.equal(await assembler.pendingInstructionsUpdate(runtime.store.actors.task(coordId)), null);
});

test('buildDeliveryQueues projects ready counts, wait trigger, manual/per-issue modes, urgent labels, and exclusions accurately', () => {
  const projectDash: ProjectDashboard = {
    id: 'proj-1',
    name: 'OpenTest',
    directory: '/repo',
    coordinatorTaskId: 'coord-1',
    members: [],
    tasks: [],
  };
  const cfgBatch = projectConfigSchema.parse({
    id: 'proj-1',
    name: 'OpenTest',
    directory: '/repo',
    repositories: [{ name: 'crysound/OpenTest' }],
    delivery: {
      verification: {
        mode: 'batch',
        batchSize: 3,
        maxWaitMinutes: 10,
        urgentLabels: ['P0', 'urgent'],
      },
      pr: {
        mode: 'batch',
        maxIssuesPerPr: 5,
        repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }],
      },
    },
  });

  const nowMs = 1_000_000;
  const labels = new Map<string, string[]>([
    [deliveryIssueLabelKey('crysound/OpenTest', 101, 'proj-1'), ['bug']],
    [deliveryIssueLabelKey('crysound/OpenTest', 102, 'proj-1'), ['bug']],
    [deliveryIssueLabelKey('crysound/OpenTest', 103, 'proj-1'), ['bug']],
    [deliveryIssueLabelKey('crysound/OpenTest', 104, 'proj-1'), ['p0', 'bug']],
  ]);

  // Excluded tasks: historical, openDecision, running worker, unbound worker
  const excludedTasks: BusinessTaskCard[] = [
    makeFakeBusinessCard({
      id: 'biz-hist' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 901,
      lifecycle: { kind: 'historical', outcome: 'delivered', summary: 'Done', at: 500, authorTaskId: 'coord-1' },
    }),
    makeFakeBusinessCard({
      id: 'biz-decision' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 902,
      openDecision: {} as BusinessTaskCard['openDecision'],
    }),
    makeFakeBusinessCard({
      id: 'biz-running' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 903,
      workerUpdates: [{ status: 'running', executionStatus: 'running', formalCompletion: 'open' }],
      rollup: { status: 'running', subLabel: '执行中', rank: 3, counts: { attention: 0, failed: 0, running: 1, idle: 0, completed: 0 }, note: '' },
    }),
    makeFakeBusinessCard({
      id: 'biz-unbound' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 904,
      workerUpdates: [{ status: 'idle', executionStatus: 'unbound', formalCompletion: 'open' }],
    }),
    // Stage-only investigation / handoff completion (deliveryReady=false, deliveryState=none)
    makeFakeBusinessCard({
      id: 'biz-stage-only' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 905,
      deliveryState: 'none',
      workerUpdates: [{ status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered', deliveryReady: false }],
    }),
    // Turn ended without formal complete_task (formalCompletion=open, executionStatus=completed)
    makeFakeBusinessCard({
      id: 'biz-turn-ended' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 906,
      deliveryState: 'none',
      workerUpdates: [{ status: 'idle', executionStatus: 'completed', formalCompletion: 'open', deliveryReady: false }],
    }),
    // Reopened task whose only worker belongs to a prior historical cycle
    makeFakeBusinessCard({
      id: 'biz-reopened-stale' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 907,
      deliveryState: 'queued',
      lifecycle: { kind: 'active', summary: 'Reopened', at: 500_000, authorTaskId: 'coord-1' },
      workerUpdates: [{
        status: 'idle',
        executionStatus: 'completed',
        formalCompletion: 'delivered',
        deliveryReady: true,
        assignedInCurrentCycle: false,
        completedAt: 100_000,
        updatedAt: 100_000,
      }],
    }),
    // Already dispatched into an active batch PR flow
    makeFakeBusinessCard({
      id: 'biz-dispatched' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 908,
      deliveryState: 'dispatched',
      workerUpdates: [{ status: 'idle', executionStatus: 'completed', formalCompletion: 'delivered', deliveryReady: true }],
    }),
  ];

  // 2 non-urgent + 1 urgent (total 3, non-urgent 2 < 3) waiting 2 minutes -> accumulating with urgent flag
  const twoNormalOneUrgent: BusinessTaskCard[] = [
    makeFakeBusinessCard({
      id: 'biz-101' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 101,
      workerUpdates: [{ updatedAt: nowMs - 2 * 60_000 }],
    }),
    makeFakeBusinessCard({
      id: 'biz-102' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 102,
      workerUpdates: [{ updatedAt: nowMs - 1 * 60_000 }],
    }),
    makeFakeBusinessCard({
      id: 'biz-104' as BusinessTaskCard['id'],
      projectId: 'proj-1',
      issueNumber: 104,
      workerUpdates: [{ updatedAt: nowMs - 1 * 60_000 }],
    }),
    ...excludedTasks,
  ];

  const accumResult = buildDeliveryQueues({
    projects: [projectDash],
    businessTasks: twoNormalOneUrgent,
    projectConfigs: [cfgBatch],
    issueLabelsByKey: labels,
    nowMs,
  });
  assert.equal(accumResult.length, 1);
  assert.equal(accumResult[0]?.totalPendingCount, 3);
  assert.equal(accumResult[0]?.readyGroupCount, 0);
  const g1 = accumResult[0]!.groups[0]!;
  assert.equal(g1.triggerStatus, 'accumulating');
  assert.equal(g1.maxOpenPrs, 2);
  assert.equal(g1.oldestWaitMinutes, 2);
  const urgentItem = g1.items.find(i => i.issueNumber === 104);
  assert.equal(urgentItem?.isUrgentException, true);
  assert.deepEqual(urgentItem?.matchedUrgentLabels, ['p0']);

  // Adding 3rd non-urgent item hits ready_by_count
  const countReadyResult = buildDeliveryQueues({
    projects: [projectDash],
    businessTasks: [
      ...twoNormalOneUrgent,
      makeFakeBusinessCard({
        id: 'biz-103' as BusinessTaskCard['id'],
        projectId: 'proj-1',
        issueNumber: 103,
        workerUpdates: [{ updatedAt: nowMs - 30_000 }],
      }),
    ],
    projectConfigs: [cfgBatch],
    issueLabelsByKey: labels,
    nowMs,
  });
  assert.equal(countReadyResult[0]?.readyGroupCount, 1);
  assert.equal(countReadyResult[0]?.groups[0]?.triggerStatus, 'ready_by_count');

  // 1 non-urgent item waiting 11 minutes >= 10 -> ready_by_wait
  const waitReadyResult = buildDeliveryQueues({
    projects: [projectDash],
    businessTasks: [
      makeFakeBusinessCard({
        id: 'biz-wait' as BusinessTaskCard['id'],
        projectId: 'proj-1',
        issueNumber: 101,
        workerUpdates: [{ updatedAt: nowMs - 11 * 60_000 }],
      }),
    ],
    projectConfigs: [cfgBatch],
    issueLabelsByKey: labels,
    nowMs,
  });
  assert.equal(waitReadyResult[0]?.readyGroupCount, 1);
  assert.equal(waitReadyResult[0]?.groups[0]?.triggerStatus, 'ready_by_wait');
  assert.equal(waitReadyResult[0]?.groups[0]?.oldestWaitMinutes, 11);

  // Manual mode -> manual_only
  const cfgManual = {
    ...cfgBatch,
    delivery: deliveryPolicySchema.parse({ verification: { mode: 'manual' } }),
  };
  const manualResult = buildDeliveryQueues({
    projects: [projectDash],
    businessTasks: twoNormalOneUrgent,
    projectConfigs: [cfgManual],
    issueLabelsByKey: labels,
    nowMs,
  });
  assert.equal(manualResult[0]?.groups[0]?.triggerStatus, 'manual_only');

  // Per-issue verification + per-issue PR -> per_issue
  const cfgPerIssue = {
    ...cfgBatch,
    delivery: deliveryPolicySchema.parse({ verification: { mode: 'per_issue' }, pr: { mode: 'per_issue' } }),
  };
  const perIssueResult = buildDeliveryQueues({
    projects: [projectDash],
    businessTasks: twoNormalOneUrgent,
    projectConfigs: [cfgPerIssue],
    issueLabelsByKey: labels,
    nowMs,
  });
  assert.equal(perIssueResult[0]?.groups[0]?.triggerStatus, 'per_issue');
});

test('PUT /api/intake-rules, /api/snapshot deliveryQueues, and POST /api/v1/projects/:projectId/delivery-actions work end-to-end without Feishu spam', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-delivery-e2e-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  await writeFile(configPath, JSON.stringify({
    dataDir: './data',
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'opentest',
      name: 'OpenTest',
      directory: './workspace',
      instructions: 'BASE_INSTRUCTIONS',
      repositories: [{
        name: 'crysound/OpenTest',
        criteria: { states: ['open'], assigneesAny: ['dev'], taskTypes: ['bug'] },
      }],
    }],
  }, null, 2));

  const config = await loadConfig(configPath);
  const github = new GitHubFake();
  let githubListCalls = 0;
  const origList = github.list.bind(github);
  github.list = async function* (repo) {
    githubListCalls++;
    yield* origList(repo);
  };
  github.sources = [
    issue(501, { repository: 'crysound/OpenTest', assignees: ['dev'], labels: ['bug', 'P0'], nativeType: 'Bug', title: 'Urgent crash' }),
    issue(502, { repository: 'crysound/OpenTest', assignees: ['dev'], labels: ['bug'], nativeType: 'Bug', title: 'Normal UI glitch' }),
  ];

  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  const abortSse = new AbortController();

  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.commandPort(),
    getProjectConfigs: () => config.projects,
    dataDir: config.dataDir,
    host: '127.0.0.1',
    port: 0,
    intakeRules: createIntakeRulesController({
      config,
      configPath,
      hasGitHubToken: true,
      onSaved: async event => {
        if (event.repositoriesChanged) {
          await loop.collect();
        }
        if (event.deliveryChanged) {
          const notifiedCoordinator = await loop.notifyDeliveryPolicyUpdated(event.projectId, event.delivery);
          return { notifiedCoordinator };
        }
        return undefined;
      },
    }),
  });

  t.after(async () => {
    abortSse.abort();
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  // Initialize project & collect issues
  await loop.projects.ensure();
  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.routing('opentest')!.coordinatorTaskId;
  const coordTask = loop.store.actors.task(coordId);
  // Give coordinator a Feishu chatId to prove internal policy sync never spams Feishu group!
  loop.store.actors.saveTask({ ...coordTask, chatId: 'oc_coord_group' });
  const listCallsAfterInitial = githubListCalls;

  // Seed two active business tasks whose workers have completed dev work
  const biz501 = loop.store.projects.createBusinessTask('opentest', coordId, {
    kind: 'issue',
    issueId: 'issue-501',
    repository: 'crysound/OpenTest',
    number: 501,
    url: 'https://github.com/crysound/OpenTest/issues/501',
    title: 'Urgent crash',
  }, { trustLevel: 'auto' });
  const biz502 = loop.store.projects.createBusinessTask('opentest', coordId, {
    kind: 'issue',
    issueId: 'issue-502',
    repository: 'crysound/OpenTest',
    number: 502,
    url: 'https://github.com/crysound/OpenTest/issues/502',
    title: 'Normal UI glitch',
  }, { trustLevel: 'auto' });

  for (const [idx, biz] of [biz501, biz502].entries()) {
    const worker = loop.store.actors.createWorker({
      id: `worker-${idx + 1}`,
      projectId: 'opentest',
      sourceId: `dispatch:w-${idx + 1}`,
      prompt: `Fix ${biz.title}`,
      dispatchedAt: Date.now(),
      dispatchRequestId: `req-w-${idx + 1}`,
      dispatchedByActorId: coordId,
      contextDirectory: join(config.dataDir, 'tasks', `worker-${idx + 1}`),
      skillPath: null,
      execution: testExecution.worker,
      businessTaskId: biz.id,
      issueId: biz.source.kind === 'issue' ? biz.source.issueId : undefined,
      createdAt: Date.now(),
    });
    loop.store.projects.assignBusinessTask('opentest', biz.id, worker.id, coordId);
    loop.store.actors.saveTask({
      ...worker,
      status: 'idle',
      executionStatus: 'completed',
      updatedAt: Date.now(),
    });
    await loop.projectAction(coordId, {
      action: 'complete_task',
      requestId: `complete-${idx + 1}`,
      taskId: worker.id,
      outcome: 'delivered',
      deliveryReady: true,
      summary: `Unit tests passed for ${biz.title}`,
      deliveryReferences: [`OpenTest feature/v2.5.0 commit deadbeef${idx}`],
    });
  }

  // Subscribe to SSE before issuing updates
  const sseRes = await fetch(dashboard.url + '/api/events', { signal: abortSse.signal });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body!.getReader();

  const csrfToken = extractCsrfToken(await (await fetch(dashboard.url + '/')).text());

  // 1. GET /api/intake-rules exposes default delivery policy
  const rulesRes = await fetch(dashboard.url + '/api/intake-rules');
  assert.equal(rulesRes.status, 200);
  const rulesJson = await rulesRes.json();
  assert.deepEqual(rulesJson.projects[0].delivery, DEFAULT_DELIVERY_POLICY);

  // 2. GET /api/snapshot exposes deliveryQueues with urgent flag on #501
  const snap1 = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snap1.deliveryQueues.length, 1);
  assert.equal(snap1.deliveryQueues[0].totalPendingCount, 2);
  const group1 = snap1.deliveryQueues[0].groups[0];
  assert.equal(group1.repository, 'crysound/OpenTest');
  assert.equal(group1.triggerStatus, 'accumulating');
  const item501 = group1.items.find((i: { issueNumber: number }) => i.issueNumber === 501);
  const item502 = group1.items.find((i: { issueNumber: number }) => i.issueNumber === 502);
  assert.equal(item501.isUrgentException, true);
  assert.deepEqual(item501.matchedUrgentLabels, ['P0']);
  assert.equal(item502.isUrgentException, false);

  // 3. PUT /api/intake-rules with delivery-only payload saves atomically, notifies coordinator without Feishu spam, and emits policy_updated
  const nextDelivery: DeliveryPolicy = {
    verification: {
      mode: 'batch',
      batchSize: 2,
      maxWaitMinutes: 5,
      targetPreference: 'remote_only',
      urgentLabels: ['P0', 'urgent', 'hotfix'],
      allowInvestigationRealDevice: false,
    },
    pr: {
      mode: 'hybrid_on_quota',
      maxIssuesPerPr: 4,
      maxFilesPerPr: 20,
      maxLinesPerPr: 900,
      splitCrossRepoIssues: true,
      openPrScope: 'all',
      openPrAuthors: [],
      excludeDraftPrs: true,
      repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }],
    },
  };
  const feishuSentBefore = feishu.sent.length;
  const outboxBefore = loop.store.outbox.outputs(coordId).length;
  const saveDeliveryRes = await fetch(dashboard.url + '/api/intake-rules', {
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ projectId: 'opentest', delivery: nextDelivery }),
  });
  assert.equal(saveDeliveryRes.status, 200);
  const saveDeliveryJson = await saveDeliveryRes.json();
  assert.equal(saveDeliveryJson.ok, true);
  assert.equal(saveDeliveryJson.triggeredCollection, false);
  assert.equal(saveDeliveryJson.notifiedCoordinator, true);
  assert.deepEqual(saveDeliveryJson.project.delivery, nextDelivery);
  assert.equal(githubListCalls, listCallsAfterInitial, 'delivery-only update must not trigger GitHub collection');

  // Verify disk preserved repositories & relative directory
  const diskConfig = JSON.parse(await readFile(configPath, 'utf8'));
  assert.equal(diskConfig.projects[0].directory, './workspace');
  assert.equal(diskConfig.projects[0].repositories[0].name, 'crysound/OpenTest');
  assert.deepEqual(diskConfig.projects[0].delivery, nextDelivery);

  // Verify SSE policy_updated arrived
  const ssePolicyChunk = await readSseUntil(sseReader, text => text.includes('"policy_updated"'));
  assert.match(ssePolicyChunk, /"kind":"policy_updated"/);

  // Verify coordinator mailbox received policy update and Feishu group was NOT spammed
  const coordInputs = loop.store.mailbox.inputs(coordId);
  assert.ok(
    coordInputs.some(item => item.provenance.kind === 'agent' && item.provenance.category === 'policy_updated'),
    'Coordinator mailbox should receive policy_updated directive',
  );
  assert.equal(feishu.sent.length, feishuSentBefore);
  assert.deepEqual(loop.store.outbox.outputs(coordId).slice(outboxBefore), []);

  // Also verify channel='system' and channel='policy_reload' on sendActorMessage never enqueue Feishu mirror
  await loop.commandPort().sendActorMessage!({
    taskId: coordId,
    text: 'internal-system-sync',
    channel: 'policy_reload',
    actorIdentity: 'runtime:policy',
  });
  await loop.commandPort().sendActorMessage!({
    taskId: coordId,
    text: 'internal-system-check',
    channel: 'system',
    actorIdentity: 'runtime:system',
  });
  assert.deepEqual(loop.store.outbox.outputs(coordId).slice(outboxBefore), []);

  // 4. POST /api/v1/projects/:projectId/delivery-actions validates auth, payload, 404s, and executes trigger_batch & split_single
  const unauthAction = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'trigger_batch', repository: 'crysound/OpenTest' }),
  });
  assert.equal(unauthAction.status, 403);

  const badActionPayload = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ action: 'trigger_batch', businessTaskIds: [] }),
  });
  assert.equal(badActionPayload.status, 400);

  const unknownProjRes = await fetch(dashboard.url + '/api/v1/projects/missing-proj/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ action: 'trigger_batch' }),
  });
  assert.equal(unknownProjRes.status, 404);

  const unknownBizRes = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({ action: 'split_single', businessTaskId: 'business:nonexistent' }),
  });
  assert.equal(unknownBizRes.status, 404);

  const batchActionRes = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      action: 'trigger_batch',
      repository: 'crysound/OpenTest',
      businessTaskIds: [biz501.id, biz502.id],
      idempotencyKey: 'batch-key-1',
    }),
  });
  assert.equal(batchActionRes.status, 202);
  const batchReceipt = await batchActionRes.json();
  assert.equal(batchReceipt.ok, true);
  assert.equal(batchReceipt.coordinatorTaskId, coordId);
  assert.equal(batchReceipt.accepted, true);

  // Idempotent replay does not enqueue a second copy
  const replayBatchRes = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      action: 'trigger_batch',
      repository: 'crysound/OpenTest',
      businessTaskIds: [biz501.id, biz502.id],
      idempotencyKey: 'batch-key-1',
    }),
  });
  assert.equal(replayBatchRes.status, 202);
  assert.equal((await replayBatchRes.json()).accepted, false);

  // After trigger_batch, dispatched tasks leave the pending queue and reject non-idempotent duplicate dispatch with 409
  const snapAfterBatch = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapAfterBatch.deliveryQueues[0].totalPendingCount, 0);
  const dupBatchRes = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      action: 'trigger_batch',
      repository: 'crysound/OpenTest',
      businessTaskIds: [biz501.id, biz502.id],
      idempotencyKey: 'batch-key-2',
    }),
  });
  assert.equal(dupBatchRes.status, 409);

  const splitActionRes = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      action: 'split_single',
      businessTaskId: biz501.id,
      idempotencyKey: 'split-key-1',
    }),
  });
  assert.equal(splitActionRes.status, 202);
  const splitReceipt = await splitActionRes.json();
  assert.equal(splitReceipt.ok, true);
  assert.equal(splitReceipt.accepted, true);

  // Verify coordinator mailbox & delivery wakeups received explicit directives
  const batchMailboxItem = loop.store.mailbox.input(coordId, batchReceipt.inputId);
  assert.ok(batchMailboxItem);
  assert.match(batchMailboxItem.message.text, /#501/);
  assert.match(batchMailboxItem.message.text, /#502/);
  assert.match(batchMailboxItem.message.text, /crysound\/OpenTest/);
  assert.match(batchMailboxItem.message.text, /remote_only/);

  const splitMailboxItem = loop.store.mailbox.input(coordId, splitReceipt.inputId);
  assert.ok(splitMailboxItem);
  assert.match(splitMailboxItem.message.text, /#501/);
  assert.match(splitMailboxItem.message.text, /单条拆分/);

  // Wait for coordinator wakeup to deliver directives to CodexFake without Feishu group spam
  await waitFor(() =>
    [...codex.starts, ...codex.steers].some(call =>
      call.threadId === loop.store.actors.task(coordId).threadId
      && call.input.some(part => part.kind === 'text' && part.text.includes(biz501.id)),
    ),
  );
  assert.equal(feishu.sent.length, feishuSentBefore);
});

test('stage-only completions, reopened tasks without new fixes, and uncompleted turns never enter deliveryQueues or accept dispatch', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-delivery-guard-')));
  const projectDir = join(root, 'workspace');
  await mkdir(projectDir, { recursive: true });
  const configPath = join(root, 'config.json');

  await writeFile(configPath, JSON.stringify({
    dataDir: './data',
    dashboard: { host: '127.0.0.1', port: 8787 },
    execution: testExecution,
    feishu: { userOpenId: 'ou_owner' },
    projects: [{
      id: 'opentest',
      name: 'OpenTest',
      directory: './workspace',
      repositories: [{ name: 'crysound/OpenTest' }],
    }],
  }, null, 2));

  const config = await loadConfig(configPath);
  const github = new GitHubFake();
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  const dashboard = await startDashboard({
    execution: loop.execution,
    commands: loop.commandPort(),
    getProjectConfigs: () => config.projects,
    dataDir: config.dataDir,
    host: '127.0.0.1',
    port: 0,
  });

  t.after(async () => {
    await dashboard.close();
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.tick();
  const coordId = loop.store.projects.routing('opentest')!.coordinatorTaskId;
  const csrfToken = extractCsrfToken(await (await fetch(dashboard.url + '/')).text());
  loop.store.projects.issue(
    'opentest',
    issue(1046, {
      id: 'issue-1046',
      repository: 'crysound/OpenTest',
      assignees: ['dev'],
      labels: ['bug'],
      nativeType: 'Bug',
      title: 'Sequence runtime limit mismatch',
    }),
  );

  // 1. Reproduce #1046: investigation worker finishes, business task is archived then reopened,
  //    and old worker is completed (memory release, default deliveryReady=false).
  const biz1046 = loop.store.projects.createBusinessTask('opentest', coordId, {
    kind: 'issue',
    issueId: 'issue-1046',
    repository: 'crysound/OpenTest',
    number: 1046,
    url: 'https://github.com/crysound/OpenTest/issues/1046',
    title: 'Sequence runtime limit mismatch',
  }, { trustLevel: 'auto' });

  const oldWorker = loop.store.actors.createWorker({
    id: 'worker-1046-old',
    projectId: 'opentest',
    sourceId: 'dispatch:1046-old',
    prompt: 'Investigate #1046',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'req-1046-old',
    dispatchedByActorId: coordId,
    contextDirectory: join(config.dataDir, 'tasks', 'worker-1046-old'),
    skillPath: null,
    execution: testExecution.worker,
    businessTaskId: biz1046.id,
    issueId: 'issue-1046',
    createdAt: Date.now(),
  });
  loop.store.projects.assignBusinessTask('opentest', biz1046.id, oldWorker.id, coordId);
  loop.store.actors.saveTask({ ...oldWorker, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });

  // First stage-only completion (default deliveryReady=false)
  await loop.projectAction(coordId, {
    action: 'complete_task',
    requestId: 'complete-1046-stage-1',
    taskId: oldWorker.id,
    outcome: 'delivered',
    summary: 'Read-only investigation done; awaiting product confirmation',
    deliveryReferences: ['investigation-report.md'],
  });

  const snapStage = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapStage.deliveryQueues[0].totalPendingCount, 0);
  const cardStage = snapStage.businessTasks.find((b: { id: string }) => b.id === biz1046.id);
  assert.equal(cardStage.rollup.subLabel, '阶段性收口');
  assert.equal(cardStage.deliveryState, 'none');

  // Trying to trigger batch or split_single must fail with 409 Conflict
  const rejectStageBatch = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      action: 'trigger_batch',
      repository: 'crysound/OpenTest',
      businessTaskIds: [biz1046.id],
      idempotencyKey: 'reject-stage-batch',
    }),
  });
  assert.equal(rejectStageBatch.status, 409);

  const rejectStageSplit = await fetch(dashboard.url + '/api/v1/projects/opentest/delivery-actions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agentloop-token': csrfToken },
    body: JSON.stringify({
      action: 'split_single',
      businessTaskId: biz1046.id,
      idempotencyKey: 'reject-stage-split',
    }),
  });
  assert.equal(rejectStageSplit.status, 409);

  // Archive -> Reopen #1046 without dispatching a new worker yet
  const vAfterAssign = loop.store.projects.getBusinessTask('opentest', biz1046.id).version;
  await loop.projectAction(coordId, {
    action: 'set_business_task_lifecycle',
    requestId: 'archive-1046',
    businessTaskId: biz1046.id,
    expectedVersion: vAfterAssign,
    lifecycle: { kind: 'historical', outcome: 'terminated', summary: 'Reassigned temporarily' },
  });
  await loop.projectAction(coordId, {
    action: 'set_business_task_lifecycle',
    requestId: 'reopen-1046',
    businessTaskId: biz1046.id,
    expectedVersion: vAfterAssign + 1,
    lifecycle: { kind: 'active', summary: 'Product confirmed; queued at head awaiting slot' },
  });
  // Old worker receives a handoff note and is closed again to free memory
  await loop.projectAction(coordId, {
    action: 'complete_task',
    requestId: 'complete-1046-handoff',
    taskId: oldWorker.id,
    outcome: 'delivered',
    summary: 'Handoff summary archived; freeing old worker memory',
    deliveryReferences: ['handoff.md'],
  });

  const snapReopened = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapReopened.deliveryQueues[0].totalPendingCount, 0);
  const cardReopened = snapReopened.businessTasks.find((b: { id: string }) => b.id === biz1046.id);
  assert.equal(cardReopened.rollup.subLabel, '待重新派发');

  // terminated + deliveryReady: true must be rejected
  await assert.rejects(
    loop.projectAction(coordId, {
      action: 'complete_task',
      requestId: 'bad-terminated-ready',
      taskId: oldWorker.id,
      outcome: 'terminated',
      deliveryReady: true,
      summary: 'Invalid',
      deliveryReferences: [],
    }),
    /deliveryReady/i,
  );

  // Marking queued via set_business_task_lifecycle without a deliveryReady worker must fail
  const vReopened = loop.store.projects.getBusinessTask('opentest', biz1046.id).version;
  await assert.rejects(
    loop.projectAction(coordId, {
      action: 'set_business_task_lifecycle',
      requestId: 'bad-queue-without-fix',
      businessTaskId: biz1046.id,
      expectedVersion: vReopened,
      lifecycle: { kind: 'active', deliveryState: 'queued', summary: 'Premature queue' },
    }),
    /delivery-ready/i,
  );

  // 2. Dispatch a fresh implementation Worker in the new cycle:
  //    While its turn ended without formal complete_task, it still must NOT enter deliveryQueues.
  const implWorker = loop.store.actors.createWorker({
    id: 'worker-1046-impl',
    projectId: 'opentest',
    sourceId: 'dispatch:1046-impl',
    prompt: 'Implement confirmed fix for #1046',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'req-1046-impl',
    dispatchedByActorId: coordId,
    contextDirectory: join(config.dataDir, 'tasks', 'worker-1046-impl'),
    skillPath: null,
    execution: testExecution.worker,
    businessTaskId: biz1046.id,
    issueId: 'issue-1046',
    createdAt: Date.now(),
  });
  loop.store.projects.assignBusinessTask('opentest', biz1046.id, implWorker.id, coordId);
  loop.store.actors.saveTask({ ...implWorker, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });

  const snapBeforeComplete = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapBeforeComplete.deliveryQueues[0].totalPendingCount, 0);

  // 3. Only when the new implementation Worker is completed with deliveryReady: true does #1046 enter the queue
  await loop.projectAction(coordId, {
    action: 'complete_task',
    requestId: 'complete-1046-impl',
    taskId: implWorker.id,
    outcome: 'delivered',
    deliveryReady: true,
    summary: 'Fix implemented, unit tests & isolated real-device verification passed',
    deliveryReferences: ['OpenTest fix/1046 commit 12345678'],
  });

  const snapReady = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapReady.deliveryQueues[0].totalPendingCount, 1);
  assert.equal(snapReady.deliveryQueues[0].groups[0].items[0].issueNumber, 1046);
  const cardReady = snapReady.businessTasks.find((b: { id: string }) => b.id === biz1046.id);
  assert.equal(cardReady.rollup.subLabel, '待验收归档');
  assert.equal(cardReady.deliveryState, 'queued');

  // 4. Coordinator can explicitly mark dispatched and later re-queue if ejected from a batch
  const vAfterImpl = loop.store.projects.getBusinessTask('opentest', biz1046.id).version;
  await loop.projectAction(coordId, {
    action: 'set_business_task_lifecycle',
    requestId: 'mark-dispatched-1046',
    businessTaskId: biz1046.id,
    expectedVersion: vAfterImpl,
    lifecycle: { kind: 'active', deliveryState: 'dispatched', summary: 'Bundled into Batch PR #3' },
  });
  const snapDispatched = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapDispatched.deliveryQueues[0].totalPendingCount, 0);
  const cardDispatched = snapDispatched.businessTasks.find((b: { id: string }) => b.id === biz1046.id);
  assert.equal(cardDispatched.rollup.subLabel, '合批交付中');

  await loop.projectAction(coordId, {
    action: 'set_business_task_lifecycle',
    requestId: 'requeue-1046',
    businessTaskId: biz1046.id,
    expectedVersion: vAfterImpl + 1,
    lifecycle: { kind: 'active', deliveryState: 'queued', summary: 'Ejected from batch; returned to queue' },
  });
  const snapRequeued = await (await fetch(dashboard.url + '/api/snapshot')).json();
  assert.equal(snapRequeued.deliveryQueues[0].totalPendingCount, 1);
});

test('PR open-quota scope (authors & draft exclusion) validates bounds, resolves repo overrides, and formats explicit guidance', () => {
  const authorPolicy = deliveryPolicySchema.parse({
    pr: {
      openPrScope: 'authors',
      openPrAuthors: ['yangdekun2026'],
      excludeDraftPrs: true,
      repoOpenPrLimits: [
        { repository: 'crysound/OpenTest', maxOpenPrs: 2 },
        { repository: 'crysound/OpenTest-Plugins-Internal', maxOpenPrs: 3, scope: 'all', excludeDraftPrs: false },
      ],
    },
  });

  const mainRule = resolveRepoPrQuotaRule(authorPolicy, 'CRYSOUND/opentest');
  assert.deepEqual(mainRule, {
    repository: 'crysound/OpenTest',
    maxOpenPrs: 2,
    scope: 'authors',
    authors: ['yangdekun2026'],
    excludeDraftPrs: true,
  });

  const pluginRule = resolveRepoPrQuotaRule(authorPolicy, 'crysound/OpenTest-Plugins-Internal');
  assert.deepEqual(pluginRule, {
    repository: 'crysound/OpenTest-Plugins-Internal',
    maxOpenPrs: 3,
    scope: 'all',
    authors: [],
    excludeDraftPrs: false,
  });
  assert.equal(resolveRepoPrQuotaRule(authorPolicy, 'crysound/UnknownRepo'), null);

  // Validation rejects missing authors when scope=authors, duplicate authors, or whitespace handles
  assert.equal(
    deliveryPolicySchema.safeParse({ pr: { openPrScope: 'authors', openPrAuthors: [] } }).success,
    false,
  );
  assert.equal(
    deliveryPolicySchema.safeParse({ pr: { openPrScope: 'authors', openPrAuthors: ['yangdekun2026', 'YANGDEKUN2026'] } }).success,
    false,
  );
  assert.equal(
    deliveryPolicySchema.safeParse({ pr: { openPrScope: 'authors', openPrAuthors: ['bad author'] } }).success,
    false,
  );
  assert.equal(
    deliveryPolicySchema.safeParse({
      pr: {
        openPrScope: 'all',
        repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2, scope: 'authors' }],
      },
    }).success,
    false,
  );

  const guidance = formatDeliveryPolicyGuidance(authorPolicy);
  assert.match(guidance, /authors only \[yangdekun2026\]/);
  assert.match(guidance, /excluding draft PRs/);
  assert.match(guidance, /NEVER count PRs authored by other users or draft PRs/);
  assert.match(guidance, /crysound\/OpenTest:2 \(authors=yangdekun2026, excludeDraft=true\)/);
  assert.match(guidance, /crysound\/OpenTest-Plugins-Internal:3 \(all-authors, includeDraft=true\)/);
  assert.match(guidance, /Different target repositories are independent/);
});

test('buildDeliveryQueues splits by actual modified target repos, flags cross-repo items, and surfaces repo-isolated blockers', () => {
  assert.deepEqual(
    extractTargetRepositoriesFromDeliveryReferences([
      'crysound/OpenTest-Plugins-Internal@origin/fix/1878-filter#47f922a0f1cf',
      'D:\\soft\\workspace\\verify-1878.mjs',
      '/Users/mac-ydk/.agent-loop-remote/tasks/123/plan.md',
      'https://github.com/crysound/OpenTest/issues/1878',
    ]),
    ['crysound/OpenTest-Plugins-Internal'],
  );
  assert.deepEqual(
    extractTargetRepositoriesFromDeliveryReferences([
      'repo:crysound/OpenTest',
      'crysound/OpenTest-Plugins-Internal@origin/fix/1871#5921533d',
      'branch:origin/fix/1871',
    ]),
    ['crysound/OpenTest', 'crysound/OpenTest-Plugins-Internal'],
  );

  const nowMs = 60 * 60_000;
  const projectConfig = projectConfigSchema.parse({
    id: 'opentest',
    name: 'OpenTest',
    directory: '/repo',
    repositories: [{ name: 'crysound/OpenTest', criteria: {} }],
    delivery: {
      verification: { mode: 'batch', batchSize: 2, maxWaitMinutes: 20 },
      pr: {
        mode: 'batch',
        splitCrossRepoIssues: true,
        openPrScope: 'authors',
        openPrAuthors: ['yangdekun2026'],
        excludeDraftPrs: true,
        repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }],
      },
    },
  });
  const projects: ProjectDashboard[] = [{
    id: 'opentest',
    name: 'OpenTest',
    directory: '/repo',
    coordinatorTaskId: 'coord-1',
    members: [],
    tasks: [],
  }];

  // #1870 modifies main repo only; #1878 modifies Plugins-Internal only (though issue is filed under OpenTest);
  // #1871 modifies BOTH main and Plugins-Internal (cross-repo);
  // plus an active in-flight main-repo batch task and a post-merge cleanup Plugins-Internal batch task.
  const cards: BusinessTaskCard[] = [
    makeFakeBusinessCard({
      id: 'business:1870' as BusinessTaskCard['id'],
      projectId: 'opentest',
      repository: 'crysound/OpenTest',
      issueNumber: 1870,
      deliveryStateAt: nowMs - 40 * 60_000,
      workerUpdates: [{
        deliveryReferences: ['crysound/OpenTest@origin/fix/1870#665db79a'],
        updatedAt: nowMs - 40 * 60_000,
      }],
    }),
    makeFakeBusinessCard({
      id: 'business:1871' as BusinessTaskCard['id'],
      projectId: 'opentest',
      repository: 'crysound/OpenTest',
      issueNumber: 1871,
      deliveryStateAt: nowMs - 30 * 60_000,
      workerUpdates: [{
        deliveryReferences: [
          'crysound/OpenTest@origin/fix/1871#554a39c1',
          'crysound/OpenTest-Plugins-Internal@origin/fix/1871#5921533d',
        ],
        updatedAt: nowMs - 30 * 60_000,
      }],
    }),
    makeFakeBusinessCard({
      id: 'business:1878' as BusinessTaskCard['id'],
      projectId: 'opentest',
      repository: 'crysound/OpenTest',
      issueNumber: 1878,
      deliveryStateAt: nowMs - 25 * 60_000,
      workerUpdates: [{
        deliveryReferences: ['crysound/OpenTest-Plugins-Internal@origin/fix/1878#47f922a0'],
        updatedAt: nowMs - 25 * 60_000,
      }],
    }),
    // Active in-flight batch on main repo ONLY (must NOT block Plugins-Internal)
    makeFakeBusinessCard({
      id: 'business:in-flight-main' as BusinessTaskCard['id'],
      projectId: 'opentest',
      title: '【主仓批量真机验收与批量 PR 发车】crysound/OpenTest 批次（#1833 + #1866）',
      source: { kind: 'coordinator-goal', coordinatorTaskId: 'coord-1', version: 1, key: 'g-main', text: '主仓合批', createdAt: nowMs - 60_000 },
      deliveryState: 'none',
      rollup: {
        status: 'running',
        subLabel: '执行中',
        rank: 3,
        counts: { attention: 0, failed: 0, running: 1, idle: 0, completed: 0 },
        note: '运行中',
        actionGuidance: null,
      },
      workerUpdates: [{
        id: 'w-batch-main',
        status: 'running',
        executionStatus: 'running',
        formalCompletion: 'open',
        deliveryReady: false,
        summary: { kind: 'event', source: '进度', text: '正在执行共享机池部署与真机验收', at: nowMs - 60_000 },
        operational: { status: 'running', subLabel: '运行中', rank: 3, guidance: null },
      }],
    }),
    // Plugins-Internal prior batch is already merged and only posting cleanup comments -> MUST NOT block Plugins-Internal
    makeFakeBusinessCard({
      id: 'business:post-merge-plugin' as BusinessTaskCard['id'],
      projectId: 'opentest',
      title: '【内部插件仓批量真机验收与批量 PR 发车】crysound/OpenTest-Plugins-Internal 批次（#1873 + #1875）',
      source: { kind: 'coordinator-goal', coordinatorTaskId: 'coord-1', version: 1, key: 'g-plugin', text: '插件仓合批', createdAt: nowMs - 30_000 },
      deliveryState: 'none',
      rollup: {
        status: 'running',
        subLabel: '执行中',
        rank: 3,
        counts: { attention: 0, failed: 0, running: 1, idle: 0, completed: 0 },
        note: '运行中',
        actionGuidance: null,
      },
      workerUpdates: [{
        id: 'w-batch-plugin',
        status: 'running',
        executionStatus: 'running',
        formalCompletion: 'open',
        deliveryReady: false,
        summary: { kind: 'event', source: '进度', text: 'PR #269 已合入 main，仅剩评论回执与清场收尾', at: nowMs - 30_000 },
        operational: { status: 'running', subLabel: '运行中', rank: 3, guidance: null },
      }],
    }),
  ];

  const snapshots = buildDeliveryQueues({
    projects,
    businessTasks: cards,
    projectConfigs: [projectConfig],
    workerSlots: [{
      routeKey: 'agy@local',
      limit: 2,
      runningTaskIds: ['w-batch-main', 'w-other'],
      reservedTaskIds: [],
      queued: [{
        taskId: 'w-queued-1',
        routeKey: 'agy@local',
        priority: 'normal',
        queuedAt: nowMs - 10_000,
        activeCount: 2,
        limit: 2,
      }],
    }],
    nowMs,
  });

  assert.equal(snapshots.length, 1);
  const queue = snapshots[0]!;
  // Unique business task count is 3 (#1870, #1871, #1878) — cross-repo #1871 is NOT double-counted
  assert.equal(queue.totalPendingCount, 3);
  assert.equal(queue.readyGroupCount, 2);
  assert.equal(queue.groups.length, 2);

  const mainGroup = queue.groups.find(g => g.repository === 'crysound/OpenTest')!;
  const pluginGroup = queue.groups.find(g => g.repository === 'crysound/OpenTest-Plugins-Internal')!;
  assert.ok(mainGroup && pluginGroup);

  assert.deepEqual(mainGroup.items.map(i => i.issueNumber), [1870, 1871]);
  assert.deepEqual(pluginGroup.items.map(i => i.issueNumber), [1871, 1878]);
  assert.equal(mainGroup.quotaRule?.scope, 'authors');
  assert.deepEqual(mainGroup.quotaRule?.authors, ['yangdekun2026']);
  assert.equal(pluginGroup.quotaRule, null);

  // Cross-repo tagging
  const crossInPlugin = pluginGroup.items.find(i => i.issueNumber === 1871)!;
  assert.equal(crossInPlugin.isCrossRepo, true);
  assert.deepEqual(crossInPlugin.companionRepositories, ['crysound/OpenTest']);
  const pluginOnly = pluginGroup.items.find(i => i.issueNumber === 1878)!;
  assert.equal(pluginOnly.isCrossRepo, false);
  assert.equal(pluginOnly.issueRepository, 'crysound/OpenTest');

  // Main group has in_flight_batch blocker + slots_saturated; plugin group has NO in_flight_batch blocker (isolated + post_merge_cleanup)
  assert.ok(mainGroup.dispatchBlockers.some(b => b.kind === 'in_flight_batch'));
  assert.ok(mainGroup.dispatchBlockers.some(b => b.kind === 'slots_saturated'));
  assert.equal(pluginGroup.dispatchBlockers.some(b => b.kind === 'in_flight_batch'), false);
  assert.equal(pluginGroup.inFlightBatches[0]?.phase, 'post_merge_cleanup');
});

test('target-repo batch dispatch & post-completion immediate wakeup work across plugin repos filed under main repo', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agent-loop-target-repo-'));
  const configPath = join(root, 'config.json');
  const rawConfig = {
    execution: testExecution,
    dataDir: join(root, 'data'),
    feishu: { userOpenId: 'owner' },
    projects: [{
      id: 'opentest',
      name: 'OpenTest',
      directory: root,
      repositories: [{ name: 'crysound/OpenTest', criteria: {} }],
      delivery: {
        verification: { mode: 'batch', batchSize: 2, maxWaitMinutes: 20 },
        pr: {
          mode: 'batch',
          splitCrossRepoIssues: true,
          openPrScope: 'authors',
          openPrAuthors: ['yangdekun2026'],
          excludeDraftPrs: true,
          repoOpenPrLimits: [{ repository: 'crysound/OpenTest', maxOpenPrs: 2 }],
        },
      },
    }],
  };
  await writeFile(configPath, JSON.stringify(rawConfig, null, 2), 'utf8');

  const config = await loadConfig(configPath);
  const github = new GitHubFake();
  github.sources = [
    issue(1878, { repository: 'crysound/OpenTest', title: 'Plugin bug 1', labels: ['ready-for-agent'] }),
    issue(1872, { repository: 'crysound/OpenTest', title: 'Plugin bug 2', labels: ['ready-for-agent'] }),
  ];
  const feishu = new FeishuFake();
  const codex = new CodexFake();
  const loop = new ControlPlaneRuntime(config, { github, feishu, codex });
  t.after(async () => {
    await loop.close();
    await rm(root, { recursive: true, force: true });
  });

  await loop.projects.ensure();
  await loop.collect();
  await loop.tick();
  const coordId = loop.store.projects.routing('opentest')!.coordinatorTaskId;
  const coordTask = loop.store.actors.task(coordId);
  assert.ok(coordTask.threadId);
  codex.complete(coordTask.threadId, 'Coordinator initialized.');
  await loop.tick();

  // Create an active prior plugin-repo batch worker so we can verify completion immediately wakes the next ready batch
  const priorBatchBiz = loop.store.projects.createBusinessTask(
    'opentest',
    coordId,
    {
      kind: 'coordinator-goal',
      coordinatorTaskId: coordId,
      version: 1,
      key: 'prior-plugin-batch',
      text: '【内部插件仓批量真机验收与批量 PR 发车】crysound/OpenTest-Plugins-Internal（#1873+#1875）',
      createdAt: Date.now(),
    },
    { trustLevel: 'auto' },
  );
  const priorBatchWorker = loop.store.actors.createWorker({
    id: 'worker-prior-plugin-batch',
    projectId: 'opentest',
    sourceId: 'dispatch:prior-plugin-batch',
    prompt: 'Execute plugin batch #1873+#1875',
    displayTitle: '内部插件仓合批(#1873+#1875)',
    dispatchedAt: Date.now(),
    dispatchRequestId: 'req-prior-plugin-batch',
    dispatchedByActorId: coordId,
    contextDirectory: join(config.dataDir, 'tasks', 'worker-prior-plugin-batch'),
    skillPath: null,
    execution: testExecution.worker,
    businessTaskId: priorBatchBiz.id,
    issueId: null,
    createdAt: Date.now(),
  });
  loop.store.projects.assignBusinessTask('opentest', priorBatchBiz.id, priorBatchWorker.id, coordId);
  loop.store.actors.saveTask({ ...priorBatchWorker, status: 'running', executionStatus: 'running', updatedAt: Date.now() });

  // Complete two OpenTest issues whose actual fixes touch crysound/OpenTest-Plugins-Internal
  const completePluginFix = async (num: number, sha: string) => {
    const biz = loop.store.projects.createBusinessTask(
      'opentest',
      coordId,
      {
        kind: 'issue',
        issueId: `issue-${num}`,
        repository: 'crysound/OpenTest',
        number: num,
        url: `https://github.com/crysound/OpenTest/issues/${num}`,
        title: `Plugin bug #${num}`,
      },
      { trustLevel: 'auto' },
    );
    const w = loop.store.actors.createWorker({
      id: `worker-${num}`,
      projectId: 'opentest',
      sourceId: `dispatch:${num}`,
      prompt: `Fix #${num}`,
      dispatchedAt: Date.now(),
      dispatchRequestId: `req-${num}`,
      dispatchedByActorId: coordId,
      contextDirectory: join(config.dataDir, 'tasks', `worker-${num}`),
      skillPath: null,
      execution: testExecution.worker,
      businessTaskId: biz.id,
      issueId: `issue-${num}`,
      createdAt: Date.now(),
    });
    loop.store.projects.assignBusinessTask('opentest', biz.id, w.id, coordId);
    loop.store.actors.saveTask({ ...w, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });
    return await loop.projectAction(coordId, {
      action: 'complete_task',
      requestId: `complete-${num}`,
      taskId: w.id,
      outcome: 'delivered',
      deliveryReady: true,
      summary: `Fixed #${num} in Plugins-Internal`,
      deliveryReferences: [`crysound/OpenTest-Plugins-Internal@origin/fix/${num}#${sha}`],
    }) as { batchDelivery?: { status: string; repository: string; pendingCount: number } };
  };

  const c1 = await completePluginFix(1878, '47f922a0f1cf');
  assert.equal(c1.batchDelivery?.repository, 'crysound/OpenTest-Plugins-Internal');
  assert.equal(c1.batchDelivery?.status, 'accumulating');
  assert.equal(c1.batchDelivery?.pendingCount, 1);

  const c2 = await completePluginFix(1872, 'ac81b40ab123');
  assert.equal(c2.batchDelivery?.repository, 'crysound/OpenTest-Plugins-Internal');
  assert.equal(c2.batchDelivery?.status, 'ready_by_count');
  assert.equal(c2.batchDelivery?.pendingCount, 2);

  // Now complete the prior in-flight plugin batch worker -> completion receipt must immediately return readyBatchQueues!
  loop.store.actors.saveTask({ ...priorBatchWorker, status: 'idle', executionStatus: 'completed', updatedAt: Date.now() });
  const priorDone = await loop.projectAction(coordId, {
    action: 'complete_task',
    requestId: 'complete-prior-plugin-batch',
    taskId: priorBatchWorker.id,
    outcome: 'delivered',
    deliveryReady: false,
    summary: 'Prior plugin batch PR #269 merged & receipts posted',
    deliveryReferences: ['https://github.com/crysound/OpenTest-Plugins-Internal/pull/269'],
  }) as { readyBatchQueues?: Array<{ repository: string; pendingCount: number; status: string }> };

  assert.ok(Array.isArray(priorDone.readyBatchQueues));
  assert.equal(priorDone.readyBatchQueues.length, 1);
  assert.equal(priorDone.readyBatchQueues[0]?.repository, 'crysound/OpenTest-Plugins-Internal');
  assert.equal(priorDone.readyBatchQueues[0]?.pendingCount, 2);
  assert.equal(priorDone.readyBatchQueues[0]?.status, 'ready_by_count');

  // Triggering batch delivery for target repo crysound/OpenTest-Plugins-Internal matches #1878 & #1872 cleanly!
  const receipt = await loop.commandPort().triggerDeliveryAction!({
    projectId: 'opentest',
    kind: 'trigger_batch',
    repository: 'crysound/OpenTest-Plugins-Internal',
    channel: 'local_web',
    actorIdentity: 'local:owner',
  });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.accepted, true);
  assert.match(receipt.summary, /crysound\/OpenTest-Plugins-Internal · 2 项/);
});
